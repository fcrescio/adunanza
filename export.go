package main

import (
	"archive/zip"
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
)

var snapshotPage = template.Must(template.New("snapshot").Funcs(template.FuncMap{"initial": initial, "size": readableSize, "isoTime": isoTime}).ParseFS(assets, "static/snapshot.html"))

type threadSnapshot struct {
	Thread     map[string]any   `json:"thread"`
	Posts      []map[string]any `json:"posts"`
	Artifacts  []map[string]any `json:"artifacts"`
	ExportedAt string           `json:"exported_at"`
	Origin     string           `json:"source_origin"`
}

// Only file types suitable for inline display receive a browser-recognized
// extension. Everything else is downloadable with its original filename.
func snapshotExtension(typ string) string {
	switch typ {
	case "image/png":
		return ".png"
	case "image/jpeg":
		return ".jpg"
	case "image/gif":
		return ".gif"
	case "image/webp":
		return ".webp"
	case "audio/mpeg":
		return ".mp3"
	case "audio/wave", "audio/wav":
		return ".wav"
	case "audio/webm", "video/webm":
		return ".webm"
	case "audio/mp4":
		return ".m4a"
	case "video/mp4":
		return ".mp4"
	case "audio/ogg", "application/ogg":
		return ".ogg"
	case "audio/aiff":
		return ".aiff"
	case "audio/flac":
		return ".flac"
	default:
		return ".bin"
	}
}

func validSnapshotHash(hash string) bool {
	return len(hash) == 64 && strings.IndexFunc(hash, func(r rune) bool { return !strings.ContainsRune("0123456789abcdef", r) }) < 0
}

// Older uploads of raw MPEG audio frames were stored as generic binary.
// Recognize their MP3 signature for portable playback without altering bytes.
func (a *app) snapshotMIME(art map[string]any) string {
	typ := art["mime"].(string)
	hash := art["hash"].(string)
	if typ != "application/octet-stream" || !strings.HasSuffix(strings.ToLower(art["filename"].(string)), ".mp3") || !validSnapshotHash(hash) {
		return typ
	}
	file, err := os.Open(a.blob(hash))
	if err != nil {
		return typ
	}
	defer file.Close()
	var header [4]byte
	if _, err := io.ReadFull(file, header[:]); err != nil {
		return typ
	}
	if bytes.Equal(header[:3], []byte("ID3")) || (header[0] == 0xff && header[1]&0xe0 == 0xe0 && header[1]&0x18 != 0x08 && header[1]&0x06 != 0 && header[2]&0xf0 != 0 && header[2]&0xf0 != 0xf0 && header[2]&0x0c != 0x0c) {
		return "audio/mpeg"
	}
	return typ
}

func snapshotOrigin(a *app, r *http.Request) string {
	if a.mcpOrigin != "" {
		return a.mcpOrigin
	}
	scheme := "http"
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" {
		scheme = "https"
	}
	return (&url.URL{Scheme: scheme, Host: r.Host}).String()
}

// Recognize only URLs belonging to this Adunanza instance; never fetch
// external resources as part of an export.
func snapshotLocalURL(raw, origin string) *url.URL {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil {
		return nil
	}
	if u.Host != "" || u.Scheme != "" {
		base, _ := url.Parse(origin)
		if base == nil || !strings.EqualFold(u.Host, base.Host) || (u.Scheme != "" && u.Scheme != "http" && u.Scheme != "https") {
			return nil
		}
	}
	return u
}

func snapshotArtifactID(raw, origin string) int64 {
	u := snapshotLocalURL(raw, origin)
	if u == nil {
		return 0
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) == 5 && parts[0] == "api" && parts[1] == "v1" && parts[2] == "artifacts" && parts[4] == "download" {
		return number(parts[3])
	}
	return 0
}

func snapshotPostURL(raw, origin string, ids map[int64]bool) string {
	u := snapshotLocalURL(raw, origin)
	if u == nil || u.Path == "" {
		return raw
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) == 2 && parts[0] == "posts" && ids[number(parts[1])] {
		return fmt.Sprintf("#p%d", number(parts[1]))
	}
	if len(parts) == 2 && parts[0] == "threads" && strings.HasPrefix(u.Fragment, "p") && ids[number(strings.TrimPrefix(u.Fragment, "p"))] {
		return "#" + u.Fragment
	}
	if u.Host == "" && u.Scheme == "" {
		base, err := url.Parse(origin + "/")
		if err == nil {
			return base.ResolveReference(u).String()
		}
	}
	return raw
}

func snapshotMarkdown(body string, origin string, posts map[int64]bool, artifacts map[int64]map[string]any) (template.HTML, error) {
	source := []byte(body)
	doc := markdown.Parser().Parse(text.NewReader(source))
	var images []*ast.Image
	var autoLinks []*ast.AutoLink
	ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		switch node := n.(type) {
		case *ast.Link:
			raw := string(node.Destination)
			if art := artifacts[snapshotArtifactID(raw, origin)]; art != nil {
				node.Destination = []byte(art["path"].(string))
			} else {
				node.Destination = []byte(snapshotPostURL(raw, origin, posts))
			}
		case *ast.AutoLink:
			if raw := string(node.URL(source)); artifacts[snapshotArtifactID(raw, origin)] != nil || snapshotPostURL(raw, origin, posts) != raw {
				autoLinks = append(autoLinks, node)
			}
		case *ast.Image:
			if raw := strings.ToLower(string(node.Destination)); strings.HasPrefix(raw, "data:image/png;base64,") || strings.HasPrefix(raw, "data:image/jpeg;base64,") || strings.HasPrefix(raw, "data:image/gif;base64,") || strings.HasPrefix(raw, "data:image/webp;base64,") {
				return ast.WalkContinue, nil
			}
			art := artifacts[snapshotArtifactID(string(node.Destination), origin)]
			if art != nil && art["preview"] == true {
				node.Destination = []byte(art["path"].(string))
			} else {
				// Preserve a link to remote or non-image content without
				// causing network requests on opening the static snapshot.
				if art != nil {
					node.Destination = []byte(art["path"].(string))
				} else {
					node.Destination = []byte(snapshotPostURL(string(node.Destination), origin, posts))
				}
				images = append(images, node)
			}
		}
		return ast.WalkContinue, nil
	})
	for _, node := range autoLinks {
		raw := string(node.URL(source))
		dest := snapshotPostURL(raw, origin, posts)
		if art := artifacts[snapshotArtifactID(raw, origin)]; art != nil {
			dest = art["path"].(string)
		}
		link := ast.NewLink()
		link.Destination = []byte(dest)
		link.AppendChild(link, ast.NewString(node.Label(source)))
		node.Parent().ReplaceChild(node.Parent(), node, link)
	}
	for _, image := range images {
		link := ast.NewLink()
		link.Destination, link.Title = image.Destination, image.Title
		for child := image.FirstChild(); child != nil; child = image.FirstChild() {
			image.RemoveChild(image, child)
			link.AppendChild(link, child)
		}
		image.Parent().ReplaceChild(image.Parent(), image, link)
	}
	var rendered bytes.Buffer
	if err := markdown.Renderer().Render(&rendered, source, doc); err != nil {
		return "", err
	}
	return template.HTML(rendered.String()), nil
}

func (a *app) readThreadSnapshot(id int64, origin string) (*threadSnapshot, error) {
	tx, err := a.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	threads, err := queryRows(tx, "SELECT t.*, b.title AS board_title FROM threads t JOIN boards b ON b.slug=t.board WHERE t.id=?", id)
	if err != nil {
		return nil, err
	}
	if len(threads) == 0 {
		return nil, sql.ErrNoRows
	}
	posts, err := queryRows(tx, postQuery+" WHERE thread=? ORDER BY p.id", id)
	if err != nil {
		return nil, err
	}
	if err := enrichPosts(tx, posts); err != nil {
		return nil, err
	}
	byID := make(map[int64]map[string]any)
	postIDs := make(map[int64]bool)
	referenced := make(map[int64]bool)
	for _, post := range posts {
		postIDs[post["id"].(int64)] = true
		for _, art := range post["artifacts"].([]map[string]any) {
			byID[art["id"].(int64)] = art
		}
		if avatar, ok := post["avatar"].(int64); ok {
			referenced[avatar] = true
		}
		source := []byte(post["body"].(string))
		doc := markdown.Parser().Parse(text.NewReader(source))
		ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
			if entering {
				var dest []byte
				switch node := n.(type) {
				case *ast.Link:
					dest = node.Destination
				case *ast.Image:
					dest = node.Destination
				case *ast.AutoLink:
					dest = node.URL(source)
				}
				if art := snapshotArtifactID(string(dest), origin); art > 0 {
					referenced[art] = true
				}
			}
			return ast.WalkContinue, nil
		})
	}
	for id := range referenced {
		if byID[id] != nil {
			continue
		}
		rows, err := queryRows(tx, "SELECT * FROM artifacts WHERE id=?", id)
		if err != nil {
			return nil, err
		}
		if len(rows) != 0 {
			byID[id] = rows[0]
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	artifacts := make([]map[string]any, 0, len(byID))
	for _, art := range byID {
		typ := a.snapshotMIME(art)
		art["export_mime"] = typ
		art["path"] = fmt.Sprintf("assets/%d%s", art["id"], snapshotExtension(typ))
		switch typ {
		case "image/png", "image/jpeg", "image/gif", "image/webp":
			art["preview"] = true
		case "video/mp4", "video/webm":
			art["video_preview"] = true
		default:
			if playableAudio(typ) || typ == "audio/flac" {
				art["audio_preview"] = true
			}
		}
		artifacts = append(artifacts, art)
	}
	sort.Slice(artifacts, func(i, j int) bool { return artifacts[i]["id"].(int64) < artifacts[j]["id"].(int64) })
	for _, post := range posts {
		// Every attachment occurrence uses the same canonical archive path.
		attached := post["artifacts"].([]map[string]any)
		for i, art := range attached {
			attached[i] = byID[art["id"].(int64)]
		}
		if avatar, ok := post["avatar"].(int64); ok && byID[avatar] != nil && byID[avatar]["preview"] == true {
			post["avatar_path"] = byID[avatar]["path"]
		}
		for _, link := range post["backlinks"].([]map[string]any) {
			link["url"] = snapshotPostURL(fmt.Sprintf("/posts/%d", link["id"]), origin, postIDs)
		}
		rendered, err := snapshotMarkdown(post["body"].(string), origin, postIDs, byID)
		if err != nil {
			return nil, err
		}
		post["rendered"] = rendered
	}
	return &threadSnapshot{Thread: threads[0], Posts: posts, Artifacts: artifacts, ExportedAt: time.Now().UTC().Format(time.RFC3339), Origin: origin}, nil
}

func (a *app) exportThread(w http.ResponseWriter, r *http.Request, id int64) {
	snapshot, err := a.readThreadSnapshot(id, snapshotOrigin(a, r))
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "Thread not found")
		return
	}
	if err != nil {
		fail(w, 500, "Could not read thread snapshot")
		return
	}
	// Verify every immutable blob before committing to a ZIP response.
	for _, art := range snapshot.Artifacts {
		hash := art["hash"].(string)
		if !validSnapshotHash(hash) {
			fail(w, 500, "Invalid artifact storage metadata")
			return
		}
		info, err := os.Stat(a.blob(hash))
		if err != nil || !info.Mode().IsRegular() || info.Size() != art["size"].(int64) {
			fail(w, 500, "An artifact is unavailable; snapshot not exported")
			return
		}
	}
	var html bytes.Buffer
	if err := snapshotPage.ExecuteTemplate(&html, "snapshot.html", snapshot); err != nil {
		fail(w, 500, "Could not render thread snapshot")
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="adunanza-thread-%d.zip"`, id))
	w.Header().Set("Cache-Control", "private, no-store")
	if err := a.writeSnapshotZip(w, snapshot, html.Bytes()); err != nil {
		log.Printf("thread %d snapshot: %v", id, err)
		panic(http.ErrAbortHandler)
	}
}

func (a *app) writeSnapshotZip(w io.Writer, snapshot *threadSnapshot, html []byte) error {
	archive := zip.NewWriter(w)
	write := func(name string, data []byte) error {
		entry, err := archive.Create(name)
		if err != nil {
			return err
		}
		_, err = entry.Write(data)
		return err
	}
	if err := write("index.html", html); err != nil {
		return err
	}
	if err := write(".nojekyll", nil); err != nil {
		return err
	}
	for _, name := range []string{"style.css", "snapshot.css", "icon.svg"} {
		data, err := assets.ReadFile("static/" + name)
		if err != nil {
			return err
		}
		if err := write(name, data); err != nil {
			return err
		}
	}
	entry, err := archive.Create("thread.json")
	if err != nil {
		return err
	}
	encoder := json.NewEncoder(entry)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(snapshot); err != nil {
		return err
	}
	for _, art := range snapshot.Artifacts {
		entry, err := archive.CreateHeader(&zip.FileHeader{Name: art["path"].(string), Method: zip.Store})
		if err != nil {
			return err
		}
		file, err := os.Open(a.blob(art["hash"].(string)))
		if err != nil {
			return err
		}
		_, err = io.Copy(entry, file)
		file.Close()
		if err != nil {
			return err
		}
	}
	return archive.Close()
}
