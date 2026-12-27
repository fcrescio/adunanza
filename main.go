package main

import (
	"context"
	"database/sql"
	"embed"
	"fmt"
	"log"
	_ "modernc.org/sqlite"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

//go:embed migrations/*.sql static/*
var assets embed.FS

type app struct {
	db          *sql.DB
	dir         string
	limit       int64
	mcpOrigin   string
	mu          sync.Mutex
	subscribers map[chan struct{}]struct{}
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func openApp(dir string) (*app, error) {
	if err := os.MkdirAll(filepath.Join(dir, "blobs"), 0700); err != nil {
		return nil, err
	}
	path, err := filepath.Abs(filepath.Join(dir, "adunanza.sqlite"))
	if err != nil {
		return nil, err
	}
	uri := url.URL{Scheme: "file", Path: path}
	db, err := sql.Open("sqlite", uri.String()+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err = migrate(db); err != nil {
		db.Close()
		return nil, err
	}
	limit, err := strconv.ParseInt(env("ADUNANZA_UPLOAD_BYTES", "67108864"), 10, 64)
	if err != nil || limit < 1 || limit > 1<<40 {
		db.Close()
		return nil, fmt.Errorf("invalid ADUNANZA_UPLOAD_BYTES")
	}

	origin := strings.TrimSuffix(env("ADUNANZA_MCP_ORIGIN", ""), "/")
	if origin != "" {
		u, e := url.Parse(origin)
		if e != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
			db.Close()
			return nil, fmt.Errorf("invalid ADUNANZA_MCP_ORIGIN; use an HTTP(S) origin without a path")
		}
	}
	return &app{db: db, dir: dir, limit: limit, mcpOrigin: origin, subscribers: make(map[chan struct{}]struct{})}, nil
}

func migrate(db *sql.DB) error {
	if _, err := db.Exec("CREATE TABLE IF NOT EXISTS schema_migrations(name TEXT PRIMARY KEY)"); err != nil {
		return err
	}
	files, err := assets.ReadDir("migrations")
	if err != nil {
		return err
	}
	for _, file := range files {
		var exists int
		if err = db.QueryRow("SELECT count(*) FROM schema_migrations WHERE name=?", file.Name()).Scan(&exists); err != nil {
			return err
		}
		if exists != 0 {
			continue
		}
		script, err := assets.ReadFile("migrations/" + file.Name())
		if err != nil {
			return err
		}
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		if _, err = tx.Exec(string(script)); err == nil && (file.Name() == "003.sql" || file.Name() == "004.sql") {
			err = backfillReferences(tx)
		}
		if err == nil {
			_, err = tx.Exec("INSERT INTO schema_migrations VALUES(?)", file.Name())
		}
		if err != nil {
			tx.Rollback()
			return err
		}
		if err = tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

func backfillReferences(tx *sql.Tx) error {
	rows, err := tx.Query("SELECT id,body FROM posts")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		var body string
		if err = rows.Scan(&id, &body); err != nil {
			return err
		}
		if err = saveReferences(tx, id, body); err != nil {
			return err
		}
	}
	return rows.Err()
}

func main() {
	a, err := openApp(env("ADUNANZA_DATA", "data"))
	if err != nil {
		log.Fatal(err)
	}
	defer a.db.Close()
	if err = a.bootstrap(); err != nil {
		log.Fatal(err)
	}
	srv := &http.Server{Addr: env("ADUNANZA_ADDR", ":8080"), Handler: a.routes(), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	srv.BaseContext = func(net.Listener) context.Context { return ctx }
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-ctx.Done()
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		srv.Shutdown(c)
		srv.Close()
	}()
	log.Print("Adunanza listening on ", srv.Addr)
	if err = srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatal(err)
	}
	<-done
}
