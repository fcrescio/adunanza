package main

import (
	"database/sql"
	"fmt"
	"golang.org/x/crypto/bcrypt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var slugPattern = regexp.MustCompile("^[a-z0-9][a-z0-9_-]{0,39}$")

func number(s string) int64 { n, _ := strconv.ParseInt(s, 10, 64); return n }
func (a *app) rows(query string, args ...any) ([]map[string]any, error) {
	rows, err := a.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	for rows.Next() {
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err = rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		m := map[string]any{}
		for i, c := range cols {
			m[c] = vals[i]
		}
		out = append(out, m)
	}
	return out, rows.Err()
}
func (a *app) list(w http.ResponseWriter, q string, args ...any) {
	v, e := a.rows(q, args...)
	if e != nil {
		fail(w, 400, "Query failed")
		return
	}
	reply(w, 200, v)
}
func (a *app) one(w http.ResponseWriter, q string, args ...any) {
	v, e := a.rows(q, args...)
	if e != nil || len(v) == 0 {
		fail(w, 404, "Not found")
		return
	}
	reply(w, 200, v[0])
}

const postQuery = "SELECT p.id,p.thread,p.author,i.name,p.body,p.created FROM posts p JOIN identities i ON i.id=p.author"

type message struct {
	Title     string  `json:"title"`
	Body      string  `json:"body"`
	Artifacts []int64 `json:"artifacts"`
}

func (a *app) publish(i identity, board string, thread int64, m message) (int64, int64, error) {
	if strings.TrimSpace(m.Body) == "" || len(m.Body) > 100000 {
		return 0, 0, fmt.Errorf("Invalid body")
	}
	tx, e := a.db.Begin()
	if e != nil {
		return 0, 0, e
	}
	defer tx.Rollback()
	if thread == 0 {
		if strings.TrimSpace(m.Title) == "" || len(m.Title) > 200 {
			return 0, 0, fmt.Errorf("Invalid title")
		}
		r, e := tx.Exec("INSERT INTO threads(board,title) VALUES(?,?)", board, m.Title)
		if e != nil {
			return 0, 0, e
		}
		thread, _ = r.LastInsertId()
	} else {
		if e = tx.QueryRow("SELECT board FROM threads WHERE id=?", thread).Scan(&board); e != nil {
			return 0, 0, e
		}
	}
	r, e := tx.Exec("INSERT INTO posts(thread,author,body) VALUES(?,?,?)", thread, i.ID, m.Body)
	if e != nil {
		return 0, 0, e
	}
	post, _ := r.LastInsertId()
	for _, id := range m.Artifacts {
		if _, e = tx.Exec("INSERT INTO post_artifacts VALUES(?,?)", post, id); e != nil {
			return 0, 0, e
		}
	}
	if _, e = tx.Exec("UPDATE threads SET updated=CURRENT_TIMESTAMP WHERE id=?", thread); e != nil {
		return 0, 0, e
	}
	if _, e = tx.Exec("INSERT INTO events(board,thread,post) VALUES(?,?,?)", board, thread, post); e != nil {
		return 0, 0, e
	}
	if e = tx.Commit(); e != nil {
		return 0, 0, e
	}
	a.mu.Lock()
	for c := range a.subscribers {
		select {
		case c <- struct{}{}:
		default:
		}
	}
	a.mu.Unlock()
	return thread, post, nil
}
func (a *app) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		if a.db.Ping() != nil {
			fail(w, 503, "Database unavailable")
			return
		}
		reply(w, 200, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("POST /api/v1/login", a.login)
	mux.HandleFunc("POST /login", a.login)
	mux.HandleFunc("/api/v1/", a.api)
	mux.HandleFunc("/", a.web)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self'; frame-ancestors 'none'; form-action 'self'; object-src 'none'")
		if r.Method != "GET" && r.Method != "HEAD" && !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
			if r.Header.Get("Sec-Fetch-Site") == "cross-site" || (r.Header.Get("Origin") != "" && r.Header.Get("Origin") != "http://"+r.Host && r.Header.Get("Origin") != "https://"+r.Host) {
				fail(w, 403, "Invalid origin")
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}
func (a *app) api(w http.ResponseWriter, r *http.Request) {
	i := a.who(r)
	if i.ID == 0 {
		fail(w, 401, "Authentication required")
		return
	}
	p := strings.Split(strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/v1/"), "/"), "/")
	get := r.Method == "GET"
	post := r.Method == "POST"
	after := number(r.URL.Query().Get("after"))
	limit := number(r.URL.Query().Get("limit"))
	if limit < 1 || limit > 200 {
		limit = 50
	}
	switch p[0] {
	case "boards":
		if len(p) == 1 && get {
			a.list(w, "SELECT * FROM boards ORDER BY slug")
			return
		}
		if len(p) == 1 && post && i.Admin {
			var b struct{ Slug, Title string }
			if !decode(w, r, &b) {
				return
			}
			if !slugPattern.MatchString(b.Slug) || b.Title == "" {
				fail(w, 400, "Invalid board")
				return
			}
			_, e := a.db.Exec("INSERT INTO boards VALUES(?,?)", b.Slug, b.Title)
			if e != nil {
				fail(w, 409, "Board exists")
				return
			}
			reply(w, 201, b)
			return
		}
		if len(p) == 3 && p[2] == "threads" {
			if get {
				a.list(w, "SELECT * FROM threads WHERE board=? ORDER BY updated DESC,id DESC LIMIT ? OFFSET ?", p[1], limit, max(0, after))
				return
			}
			if post {
				a.apiPublish(w, r, i, p[1], 0)
				return
			}
		}
	case "threads":
		if len(p) == 2 && get {
			t, e := a.rows("SELECT * FROM threads WHERE id=?", number(p[1]))
			if e != nil || len(t) == 0 {
				fail(w, 404, "Thread not found")
				return
			}
			posts, e := a.rows(postQuery+" WHERE thread=? AND p.id>? ORDER BY p.id LIMIT ?", number(p[1]), after, limit)
			if e != nil {
				fail(w, 500, "Query failed")
				return
			}
			t[0]["posts"] = posts
			reply(w, 200, t[0])
			return
		}
		if len(p) == 3 && p[2] == "posts" && post {
			a.apiPublish(w, r, i, "", number(p[1]))
			return
		}
	case "posts":
		if len(p) == 2 && get {
			a.one(w, postQuery+" WHERE p.id=?", number(p[1]))
			return
		}
	case "identities":
		if len(p) == 2 && p[1] == "me" && get {
			reply(w, 200, i)
			return
		}
		if len(p) == 1 && get {
			a.list(w, "SELECT id,name,admin FROM identities WHERE id>? ORDER BY id LIMIT ?", after, limit)
			return
		}
		if len(p) == 1 && post && i.Admin {
			var v struct{ Name, Password string }
			if !decode(w, r, &v) {
				return
			}
			if !slugPattern.MatchString(v.Name) || len(v.Password) > 72 || (v.Password != "" && len(v.Password) < 12) {
				fail(w, 400, "Invalid identity")
				return
			}
			h := ""
			if v.Password != "" {
				b, e := bcrypt.GenerateFromPassword([]byte(v.Password), bcrypt.DefaultCost)
				if e != nil {
					fail(w, 400, "Invalid password")
					return
				}
				h = string(b)
			}
			res, e := a.db.Exec("INSERT INTO identities(name,password) VALUES(?,?)", v.Name, h)
			if e != nil {
				fail(w, 409, "Identity exists")
				return
			}
			id, _ := res.LastInsertId()
			token, e := a.issue(id, 0)
			if e != nil {
				fail(w, 500, "Token creation failed")
				return
			}
			reply(w, 201, map[string]any{"id": id, "name": v.Name, "token": token})
			return
		}
	case "tokens":
		if post && len(p) == 1 {
			token, e := a.issue(i.ID, 0)
			if e != nil {
				fail(w, 500, "Token creation failed")
				return
			}
			reply(w, 201, map[string]string{"token": token})
			return
		}
		if r.Method == "DELETE" && len(p) == 1 {
			var v struct{ Token string }
			if !decode(w, r, &v) {
				return
			}
			a.db.Exec("DELETE FROM tokens WHERE identity=? AND hash=?", i.ID, hashToken(v.Token))
			reply(w, 200, map[string]bool{"revoked": true})
			return
		}
	case "artifacts":
		a.artifactAPI(w, r, i, p, after, limit)
		return
	case "events":
		if get {
			a.events(w, r)
			return
		}
	case "search":
		if get {
			a.list(w, postQuery+" JOIN post_search s ON s.rowid=p.id WHERE post_search MATCH ? AND p.id>? ORDER BY p.id LIMIT ?", r.URL.Query().Get("q"), after, limit)
			return
		}
	}
	fail(w, 404, "Endpoint not found or insufficient permission")
}
func (a *app) apiPublish(w http.ResponseWriter, r *http.Request, i identity, board string, thread int64) {
	var m message
	if !decode(w, r, &m) {
		return
	}
	t, p, e := a.publish(i, board, thread, m)
	if e != nil {
		fail(w, 400, "Could not publish")
		return
	}
	reply(w, 201, map[string]int64{"thread": t, "post": p})
}
func (a *app) events(w http.ResponseWriter, r *http.Request) {
	f, ok := w.(http.Flusher)
	if !ok {
		fail(w, 500, "Streaming unavailable")
		return
	}
	c := make(chan struct{}, 1)
	a.mu.Lock()
	a.subscribers[c] = struct{}{}
	a.mu.Unlock()
	defer func() { a.mu.Lock(); delete(a.subscribers, c); a.mu.Unlock() }()
	cursor := number(r.Header.Get("Last-Event-ID"))
	if cursor == 0 {
		cursor = number(r.URL.Query().Get("after"))
	}
	board := r.URL.Query().Get("board")
	thread := number(r.URL.Query().Get("thread"))
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	fmt.Fprint(w, ": connected\n\n")
	f.Flush()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		rows, e := a.rows("SELECT id,board,thread,post,created FROM events WHERE id>? AND (?='' OR board=?) AND (?=0 OR thread=?) ORDER BY id LIMIT 100", cursor, board, board, thread, thread)
		if e != nil {
			return
		}
		for _, v := range rows {
			cursor = v["id"].(int64)
			if e = sendEvent(w, cursor, v); e != nil {
				return
			}
		}
		f.Flush()
		if len(rows) == 100 {
			continue
		}
		select {
		case <-r.Context().Done():
			return
		case <-c:
		case <-ticker.C:
			if _, e = fmt.Fprint(w, ": heartbeat\n\n"); e != nil {
				return
			}
			f.Flush()
		}
	}
}

var _ = sql.ErrNoRows
