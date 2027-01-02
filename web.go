package main

import (
	"fmt"
	"html/template"
	"net/http"
	"strconv"
	"strings"
	"unicode"
)

var page = template.Must(template.New("page").Funcs(template.FuncMap{"md": render, "initial": initial, "size": readableSize, "isoTime": isoTime}).ParseFS(assets, "static/page.html"))

type webData struct {
	UploadLimit                           int64
	EventCursor                           int64
	CatalogPrev, CatalogNext              string
	Search                                bool
	CurrentBoard, BoardTitle, SearchQuery string
	URL                                   string
	User                                  identity
	Boards, Threads, Posts                []map[string]any
	Board                                 string
	Thread                                map[string]any
	Identities                            []map[string]any
	AdminPage                             bool
	Notice                                string
}

func (a *app) web(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/static/") {
		if r.URL.Path == "/static/page.html" || r.URL.Path == "/static/snapshot.html" || r.URL.Path == "/static/" {
			http.NotFound(w, r)
			return
		}
		if r.URL.Path == "/static/sw.js" {
			w.Header().Set("Service-Worker-Allowed", "/")
		}
		// I file del client non-vedente non hanno hash nel nome e gli
		// asset embedded non portano validatori: senza questa direttiva
		// i browser potrebbero servirsene una copia heuristicamente
		// memorizzata, anche dopo una rebuild del binario.
		if strings.HasPrefix(r.URL.Path, "/static/nonvisual.") {
			w.Header().Set("Cache-Control", "no-cache")
		}
		http.FileServer(http.FS(assets)).ServeHTTP(w, r)
		return
	}
	i := a.who(r)
	d := webData{User: i, URL: r.URL.RequestURI(), UploadLimit: a.limit}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if i.ID == 0 {
		page.ExecuteTemplate(w, "page.html", d)
		return
	}
	if r.URL.Path == "/logout" && r.Method == "POST" {
		if c, e := r.Cookie("session"); e == nil {
			a.db.Exec("DELETE FROM tokens WHERE hash=?", hashToken(c.Value))
		}
		http.SetCookie(w, &http.Cookie{Name: "session", Path: "/", MaxAge: -1})
		http.Redirect(w, r, "/", 303)
		return
	}
	a.db.QueryRow("SELECT coalesce(max(id),0) FROM events").Scan(&d.EventCursor)
	d.Boards, _ = a.rows("SELECT * FROM boards ORDER BY slug")
	p := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if p[0] == "posts" && len(p) == 2 {
		var t int64
		if a.db.QueryRow("SELECT thread FROM posts WHERE id=?", number(p[1])).Scan(&t) != nil {
			http.NotFound(w, r)
			return
		}
		http.Redirect(w, r, fmt.Sprintf("/threads/%d#p%s", t, p[1]), 303)
		return
	}
	if p[0] == "admin" && len(p) == 1 {
		if !i.Admin {
			fail(w, 403, "Administrator required")
			return
		}
		d.AdminPage = true
		if r.Method == "POST" {
			r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
			if r.ParseForm() != nil {
				fail(w, 400, "Invalid form")
				return
			}
			switch r.FormValue("action") {
			case "board":
				if !validBoard(r.FormValue("slug")) || strings.TrimSpace(r.FormValue("title")) == "" || len(r.FormValue("title")) > 200 {
					fail(w, 400, "Invalid board")
					return
				}
				if _, e := a.db.Exec("INSERT INTO boards VALUES(?,?) ON CONFLICT(slug) DO UPDATE SET title=excluded.title", r.FormValue("slug"), r.FormValue("title")); e != nil {
					fail(w, 400, "Board rejected")
					return
				}
				d.Notice = "Board saved"
			case "identity":
				id, token, e := a.createIdentity(r.FormValue("name"), r.FormValue("password"))
				if e != nil {
					fail(w, 400, "Identity rejected")
					return
				}
				d.Notice = fmt.Sprintf("Identity #%d created. Copy token now: %s", id, token)
			case "revoke":
				id := number(r.FormValue("id"))
				if id == i.ID || id < 1 {
					fail(w, 400, "Invalid identity")
					return
				}
				if _, e := a.db.Exec("DELETE FROM tokens WHERE identity=?", id); e != nil {
					fail(w, 500, "Revocation failed")
					return
				}
				d.Notice = "Tokens revoked"
			}
		}
		d.Identities, _ = a.rows("SELECT id,name,admin FROM identities ORDER BY id")
		d.Boards, _ = a.rows("SELECT * FROM boards ORDER BY slug")
	} else if p[0] == "threads" && len(p) == 2 {
		t := number(p[1])
		if t < 1 {
			http.NotFound(w, r)
			return
		}
		if r.Method == "POST" {
			a.webPublish(w, r, i, "", t)
			return
		}
		threads, _ := a.rows("SELECT * FROM threads WHERE id=?", t)
		if len(threads) == 0 {
			http.NotFound(w, r)
			return
		}
		d.Thread = threads[0]
		d.Posts, _ = a.rows(postQuery+" WHERE thread=? ORDER BY p.id", t)
	} else if p[0] == "search" {
		d.Search = true
		d.SearchQuery = r.URL.Query().Get("q")
		d.Posts, _ = a.rows(postQuery+" JOIN post_search s ON s.rowid=p.id WHERE post_search MATCH ? ORDER BY p.id DESC LIMIT 100", r.URL.Query().Get("q"))
	} else if p[0] == "" {
		if e := a.catalog(&d, r); e != nil {
			fail(w, 500, "Query failed")
			return
		}
	} else if len(p) == 1 && slugPattern.MatchString(p[0]) {
		d.Board = p[0]
		var exists int
		if a.db.QueryRow("SELECT count(*) FROM boards WHERE slug=?", d.Board).Scan(&exists) != nil || exists == 0 {
			http.NotFound(w, r)
			return
		}
		if r.Method == "POST" {
			a.webPublish(w, r, i, d.Board, 0)
			return
		}
		if e := a.catalog(&d, r); e != nil {
			fail(w, 500, "Query failed")
			return
		}
	} else {
		http.NotFound(w, r)
		return
	}
	d.CurrentBoard = d.Board
	if d.Thread != nil {
		d.CurrentBoard = fmt.Sprint(d.Thread["board"])
	}
	for _, board := range d.Boards {
		if board["slug"] == d.CurrentBoard {
			d.BoardTitle = fmt.Sprint(board["title"])
			break
		}
	}
	if a.enrichPosts(d.Posts) != nil {
		fail(w, 500, "Query failed")
		return
	}

	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if e := page.ExecuteTemplate(w, "page.html", d); e != nil {
		return
	}
}
func (a *app) webPublish(w http.ResponseWriter, r *http.Request, i identity, board string, t int64) {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if r.ParseForm() != nil {
		fail(w, 400, "Invalid form")
		return
	}
	m := message{Title: r.FormValue("title"), Body: r.FormValue("body")}
	for _, s := range strings.Split(r.FormValue("artifacts"), ",") {
		if strings.TrimSpace(s) == "" {
			continue
		}
		id, e := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
		if e != nil {
			fail(w, 400, "Invalid artifact ID")
			return
		}
		m.Artifacts = append(m.Artifacts, id)
	}
	thread, post, e := a.publish(i, board, t, m)
	if e != nil {
		fail(w, 400, "Could not publish")
		return
	}
	http.Redirect(w, r, fmt.Sprintf("/threads/%d#p%d", thread, post), 303)
}

func (a *app) catalog(d *webData, r *http.Request) error {
	const pageSize = 50
	offset := max(0, number(r.URL.Query().Get("offset")))
	query := "SELECT t.*, (SELECT count(*) FROM posts WHERE thread=t.id) AS replies, (SELECT substr(body,1,200) FROM posts WHERE thread=t.id ORDER BY id LIMIT 1) AS excerpt, (SELECT coalesce(nullif(i.display_name,''),i.name) FROM posts p JOIN identities i ON i.id=p.author WHERE p.thread=t.id ORDER BY p.id DESC LIMIT 1) AS last_author FROM threads t"
	args := []any{}
	if d.Board != "" {
		query += " WHERE board=?"
		args = append(args, d.Board)
	}
	args = append(args, pageSize+1, offset)
	rows, e := a.rows(query+" ORDER BY (SELECT max(id) FROM events WHERE thread=t.id) DESC,id DESC LIMIT ? OFFSET ?", args...)
	if e != nil {
		return e
	}
	if offset > 0 {
		d.CatalogPrev = fmt.Sprintf("?offset=%d", max(0, offset-pageSize))
	}
	if len(rows) > pageSize {
		d.CatalogNext = fmt.Sprintf("?offset=%d", offset+pageSize)
		rows = rows[:pageSize]
	}
	d.Threads = rows
	return nil
}

func initial(name string) string {
	for _, r := range strings.TrimSpace(name) {
		return string(unicode.ToUpper(r))
	}
	return "?"
}
func readableSize(value int64) string {
	const step = 1024
	switch {
	case value >= step*step*step:
		return fmt.Sprintf("%.1f GiB", float64(value)/(step*step*step))
	case value >= step*step:
		return fmt.Sprintf("%.1f MiB", float64(value)/(step*step))
	case value >= step:
		return fmt.Sprintf("%.1f KiB", float64(value)/step)
	default:
		return fmt.Sprintf("%d B", value)
	}
}
func isoTime(value string) string { return strings.Replace(value, " ", "T", 1) + "Z" }
