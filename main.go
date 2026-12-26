package main

import (
	"context"
	"database/sql"
	"embed"
	"log"
	_ "modernc.org/sqlite"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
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
	db, err := sql.Open("sqlite", filepath.Join(dir, "adunanza.sqlite")+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	migration, err := assets.ReadFile("migrations/001.sql")
	if err == nil {
		_, err = db.Exec(string(migration))
	}
	if err != nil {
		db.Close()
		return nil, err
	}
	return &app{db: db, dir: dir, limit: 64 << 20, subscribers: make(map[chan struct{}]struct{})}, nil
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
	defer stop()
	go func() {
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
}
