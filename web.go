package main

import (
	"bytes"
	"fmt"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/extension"
	"html/template"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

var markdown = goldmark.New(goldmark.WithExtensions(extension.GFM))
var refs = regexp.MustCompile(`&gt;&gt;([0-9]+)`)

func render(s string) template.HTML {
	var b bytes.Buffer
	markdown.Convert([]byte(s), &b)
	return template.HTML(refs.ReplaceAllString(b.String(), `<a href="/posts/$1">&gt;&gt;$1</a>`))
}

var page = template.Must(template.New("page").Funcs(template.FuncMap{"md": render}).Parse(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Adunanza</title><link rel="stylesheet" href="/static/style.css"><link rel="manifest" href="/static/manifest.json"><script defer src="/static/live.js"></script></head><body><header><strong><a href="/">Adunanza</a></strong>{{if .User.ID}}<span>{{.User.Name}}</span><form action="/logout" method="post"><button>Sign out</button></form><form action="/search"><input name="q" placeholder="Search posts" required><button>Search</button></form>{{end}}</header>{{if not .User.ID}}<h1>Sign in</h1><form action="/login" method="post"><label>Name <input name="name" required></label><label>Password <input type="password" name="password" required></label><button>Sign in</button></form>{{else}}<nav>{{range .Boards}}<a href="/{{.slug}}/">/{{.slug}}/</a>{{end}}</nav>{{if .Board}}<h1>/{{.Board}}/</h1><form method="post" action="/{{.Board}}/"><input name="title" placeholder="Thread title" required><textarea name="body" placeholder="Markdown" required></textarea><input name="artifacts" placeholder="Artifact IDs (optional)"><button>Create thread</button></form>{{end}}{{range .Threads}}<article><a href="/threads/{{.id}}">{{.title}}</a> <small>{{.updated}}</small></article>{{end}}{{if .Thread}}<h1>{{.Thread.title}}</h1><div id="conversation" data-thread="{{.Thread.id}}">{{end}}{{range .Posts}}<article id="p{{.id}}"><small><a href="/posts/{{.id}}">#{{.id}}</a> · {{.name}} · {{.created}} UTC</small>{{md .body}}{{range .artifacts}}<div><a href="/api/v1/artifacts/{{.id}}/download">{{.filename}}</a>{{if .preview}}<br><img loading="lazy" src="/api/v1/artifacts/{{.id}}/download" alt="{{.filename}}">{{end}}</div>{{end}}</article>{{end}}{{if .Thread}}</div><form method="post" action="/threads/{{.Thread.id}}"><textarea name="body" placeholder="Reply in Markdown" required></textarea><input name="artifacts" placeholder="Artifact IDs (optional)"><button>Reply</button></form><form id="upload" enctype="multipart/form-data" method="post" action="/api/v1/artifacts"><input type="file" name="file" required><button>Upload artifact</button><output></output></form>{{end}}{{end}}</body></html>`))

type webData struct {
	User                   identity
	Boards, Threads, Posts []map[string]any
	Board                  string
	Thread                 map[string]any
}

func (a *app) web(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/static/") {
		http.FileServer(http.FS(assets)).ServeHTTP(w, r)
		return
	}
	i := a.who(r)
	d := webData{User: i}
	if i.ID == 0 {
		page.Execute(w, d)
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
	if p[0] == "threads" && len(p) == 2 {
		t := number(p[1])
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
		d.Posts, _ = a.rows(postQuery+" JOIN post_search s ON s.rowid=p.id WHERE post_search MATCH ? ORDER BY p.id DESC LIMIT 100", r.URL.Query().Get("q"))
	} else if p[0] == "" {
		d.Threads, _ = a.rows("SELECT * FROM threads ORDER BY updated DESC,id DESC LIMIT 100")
	} else if len(p) == 1 && slugPattern.MatchString(p[0]) {
		d.Board = p[0]
		if r.Method == "POST" {
			a.webPublish(w, r, i, d.Board, 0)
			return
		}
		d.Threads, _ = a.rows("SELECT * FROM threads WHERE board=? ORDER BY updated DESC,id DESC LIMIT 100", d.Board)
	} else {
		http.NotFound(w, r)
		return
	}
	for _, post := range d.Posts {
		arts, _ := a.rows("SELECT a.* FROM artifacts a JOIN post_artifacts pa ON pa.artifact=a.id WHERE pa.post=?", post["id"])
		for _, art := range arts {
			switch art["mime"] {
			case "image/png", "image/jpeg", "image/gif", "image/webp":
				art["preview"] = true
			}
		}
		post["artifacts"] = arts
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if e := page.Execute(w, d); e != nil {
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
