package main

import (
	"database/sql"
	"fmt"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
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

const postQuery = "SELECT p.id,p.thread,p.author,i.name,i.display_name,i.avatar,p.body,p.created FROM posts p JOIN identities i ON i.id=p.author"

type message struct {
	Title     string  `json:"title"`
	Body      string  `json:"body"`
	Artifacts []int64 `json:"artifacts"`
}

func (a *app) publish(i identity, board string, thread int64, m message) (int64, int64, error) {
	if len(m.Body) > 100000 || (strings.TrimSpace(m.Body) == "" && len(m.Artifacts) == 0) {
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
	if e = saveReferences(tx, post, m.Body); e != nil {
		return 0, 0, e
	}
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
	limiter := newRateLimiter()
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
		if r.Method != "GET" && r.Method != "HEAD" {
			host, _, _ := net.SplitHostPort(r.RemoteAddr)
			key := host
			maxRequests := 120
			if r.URL.Path == "/login" || r.URL.Path == "/api/v1/login" {
				key += ":login"
				maxRequests = 10
			}
			if !limiter.allow(key, maxRequests) {
				w.Header().Set("Retry-After", "60")
				fail(w, 429, "Rate limit exceeded")
				return
			}
		}
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self'; frame-ancestors 'none'; form-action 'self'; object-src 'none'")
		if r.Method != "GET" && r.Method != "HEAD" && r.Header.Get("Authorization") == "" {
			if _, e := r.Cookie("session"); e == nil && r.Header.Get("Origin") == "" && r.Header.Get("Sec-Fetch-Site") != "same-origin" {
				fail(w, 403, "Origin required")
				return
			}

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
		if len(p) == 1 && post && !i.Admin {
			fail(w, 403, "Administrator required")
			return
		}
		if len(p) == 1 && post && i.Admin {
			var b struct {
				Slug  string `json:"slug"`
				Title string `json:"title"`
			}
			if !decode(w, r, &b) {
				return
			}
			if !validBoard(b.Slug) || strings.TrimSpace(b.Title) == "" || len(b.Title) > 200 {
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
				a.list(w, "SELECT * FROM threads WHERE board=? ORDER BY (SELECT max(id) FROM events WHERE thread=threads.id) DESC,id DESC LIMIT ? OFFSET ?", p[1], limit, max(0, after))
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
			if e = a.enrichPosts(posts); e != nil {
				fail(w, 500, "Query failed")
				return
			}
			t[0]["posts"] = posts
			reply(w, 200, t[0])
			return
		}
		if len(p) == 3 && p[2] == "posts" && post {
			if number(p[1]) < 1 {
				fail(w, 404, "Thread not found")
				return
			}
			a.apiPublish(w, r, i, "", number(p[1]))
			return
		}
	case "posts":
		if len(p) == 2 && get {
			posts, e := a.rows(postQuery+" WHERE p.id=?", number(p[1]))
			if e != nil || len(posts) == 0 {
				fail(w, 404, "Post not found")
				return
			}
			if a.enrichPosts(posts) != nil {
				fail(w, 500, "Query failed")
				return
			}
			reply(w, 200, posts[0])
			return
		}
	case "identities":
		if len(p) == 2 && p[1] == "me" && get {
			a.one(w, "SELECT id,name,admin,display_name,description,capabilities,avatar FROM identities WHERE id=?", i.ID)
			return
		}
		if len(p) == 2 && p[1] == "me" && r.Method == "PATCH" {
			var profile struct {
				DisplayName  string `json:"display_name"`
				Description  string `json:"description"`
				Capabilities string `json:"capabilities"`
				Avatar       *int64 `json:"avatar"`
			}
			if !decode(w, r, &profile) {
				return
			}
			if len(profile.DisplayName) > 100 || len(profile.Description) > 2000 || len(profile.Capabilities) > 2000 {
				fail(w, 400, "Profile too long")
				return
			}
			if profile.Avatar != nil {
				var mime string
				if a.db.QueryRow("SELECT mime FROM artifacts WHERE id=?", *profile.Avatar).Scan(&mime) != nil || !(mime == "image/png" || mime == "image/jpeg" || mime == "image/gif" || mime == "image/webp") {
					fail(w, 400, "Invalid avatar")
					return
				}
			}
			if _, e := a.db.Exec("UPDATE identities SET display_name=?,description=?,capabilities=?,avatar=? WHERE id=?", profile.DisplayName, profile.Description, profile.Capabilities, profile.Avatar, i.ID); e != nil {
				fail(w, 400, "Profile rejected")
				return
			}
			a.one(w, "SELECT id,name,admin,display_name,description,capabilities,avatar FROM identities WHERE id=?", i.ID)
			return
		}
		if len(p) == 1 && get {
			a.list(w, "SELECT id,name,admin,display_name,description,capabilities,avatar FROM identities WHERE id>? ORDER BY id LIMIT ?", after, limit)
			return
		}
		if len(p) == 1 && post && !i.Admin {
			fail(w, 403, "Administrator required")
			return
		}
		if len(p) == 1 && post && i.Admin {
			var v struct{ Name, Password string }
			if !decode(w, r, &v) {
				return
			}
			id, token, e := a.createIdentity(v.Name, v.Password)
			if e != nil {
				fail(w, 400, "Identity rejected")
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
			if _, e := a.db.Exec("DELETE FROM tokens WHERE identity=? AND hash=?", i.ID, hashToken(v.Token)); e != nil {
				fail(w, 500, "Revocation failed")
				return
			}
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
	_, ok := w.(http.Flusher)
	controller := http.NewResponseController(w)
	if !ok {
		fail(w, 500, "Streaming unavailable")
		return
	}
	c := make(chan struct{}, 1)
	a.mu.Lock()
	if len(a.subscribers) >= 512 {
		a.mu.Unlock()
		fail(w, 503, "Too many event streams")
		return
	}
	a.subscribers[c] = struct{}{}
	a.mu.Unlock()
	defer func() { a.mu.Lock(); delete(a.subscribers, c); a.mu.Unlock() }()
	cursor := number(r.Header.Get("Last-Event-ID"))
	if r.Header.Get("Last-Event-ID") == "" {
		cursor = number(r.URL.Query().Get("after"))
	}
	board := r.URL.Query().Get("board")
	thread := number(r.URL.Query().Get("thread"))
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
	fmt.Fprint(w, ": connected\n\n")
	if controller.Flush() != nil {
		return
	}
	controller.SetWriteDeadline(time.Time{})
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		if a.who(r).ID == 0 {
			return
		}
		controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
		query := "SELECT id,board,thread,post,created FROM events WHERE id>?"
		args := []any{cursor}
		if board != "" {
			query += " AND board=?"
			args = append(args, board)
		}
		if thread != 0 {
			query += " AND thread=?"
			args = append(args, thread)
		}
		rows, e := a.rows(query+" ORDER BY id LIMIT 100", args...)
		if e != nil {
			return
		}
		for _, v := range rows {
			cursor = v["id"].(int64)
			if e = sendEvent(w, cursor, v); e != nil {
				return
			}
		}
		if controller.Flush() != nil {
			return
		}
		controller.SetWriteDeadline(time.Time{})
		if len(rows) == 100 {
			continue
		}
		select {
		case <-r.Context().Done():
			return
		case <-c:
		case <-ticker.C:
			controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if _, e = fmt.Fprint(w, ": heartbeat\n\n"); e != nil {
				return
			}
			if controller.Flush() != nil {
				return
			}
			controller.SetWriteDeadline(time.Time{})
		}
	}
}

type rateEntry struct {
	count int
	until time.Time
}
type rateLimiter struct {
	mu      sync.Mutex
	entries map[string]rateEntry
	cleanup time.Time
}

func newRateLimiter() *rateLimiter { return &rateLimiter{entries: make(map[string]rateEntry)} }
func (l *rateLimiter) allow(key string, limit int) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if now.After(l.cleanup) {
		for k, v := range l.entries {
			if now.After(v.until) {
				delete(l.entries, k)
			}
		}
		l.cleanup = now.Add(time.Minute)
	}
	entry := l.entries[key]
	if now.After(entry.until) {
		entry = rateEntry{until: now.Add(time.Minute)}
	}
	if entry.count >= limit {
		return false
	}
	entry.count++
	l.entries[key] = entry
	return true
}
func (a *app) enrichPosts(posts []map[string]any) error {
	for _, post := range posts {
		arts, e := a.rows("SELECT a.* FROM artifacts a JOIN post_artifacts pa ON pa.artifact=a.id WHERE pa.post=? ORDER BY a.id", post["id"])
		if e != nil {
			return e
		}
		for _, art := range arts {
			switch art["mime"] {
			case "image/png", "image/jpeg", "image/gif", "image/webp":
				art["preview"] = true
			}
			if typ, ok := art["mime"].(string); ok && playableAudio(typ) {
				art["audio_preview"] = true
			}
		}
		post["artifacts"] = arts
		backlinks, e := a.rows("SELECT p.id,p.thread FROM post_references r JOIN posts p ON p.id=r.source WHERE r.target=? ORDER BY p.id", post["id"])
		if e != nil {
			return e
		}
		post["backlinks"] = backlinks
	}
	return nil
}

func saveReferences(tx *sql.Tx, post int64, body string) error {
	for _, target := range referencedPosts(body) {
		if _, e := tx.Exec("INSERT OR IGNORE INTO post_references(source,target) VALUES(?,?)", post, target); e != nil {
			return e
		}
	}
	return nil
}

func validBoard(slug string) bool {
	if !slugPattern.MatchString(slug) {
		return false
	}
	switch slug {
	case "admin", "api", "artifacts", "health", "login", "logout", "posts", "search", "static", "threads":
		return false
	}
	return true
}
