package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMarkdown(t *testing.T) {
	for _, s := range []string{"See >>123", " >>123", "\u003e\u003e123"} {
		if got := string(render(s)); !strings.Contains(got, `href="/posts/123"`) {
			t.Errorf("reference %q: %s", s, got)
		}
	}
	got := string(render("[link](https://example.com/>>123)\n\n<script>alert(1)</script>\n\n`>>123`"))
	if strings.Contains(got, "<script>") || strings.Contains(got, `href="/posts/123"`) {
		t.Errorf("unsafe rendering: %s", got)
	}
	if got = string(render("```go\npackage main\n```")); !strings.Contains(got, "chroma") {
		t.Errorf("missing highlighting: %s", got)
	}
}
func TestPersistenceAndAtomicPublish(t *testing.T) {
	t.Setenv("ADUNANZA_ADMIN_PASSWORD", "test-password-long")
	dir := t.TempDir()
	a, e := openApp(dir)
	if e != nil {
		t.Fatal(e)
	}
	if e = a.bootstrap(); e != nil {
		t.Fatal(e)
	}
	i := identity{ID: 1, Name: "admin", Admin: true}
	thread, post, e := a.publish(i, "general", 0, message{Title: "First", Body: "Hello"})
	if e != nil {
		t.Fatal(e)
	}
	if _, _, e = a.publish(i, "", thread, message{Body: "invalid", Artifacts: []int64{999}}); e == nil {
		t.Fatal("invalid attachment accepted")
	}
	a.db.Close()
	a, e = openApp(dir)
	if e != nil {
		t.Fatal(e)
	}
	defer a.db.Close()
	rows, e := a.rows("SELECT id FROM posts")
	if e != nil || len(rows) != 1 || rows[0]["id"] != post {
		t.Fatalf("posts: %v %v", rows, e)
	}
	rows, e = a.rows("SELECT id FROM events")
	if e != nil || len(rows) != 1 {
		t.Fatalf("events: %v %v", rows, e)
	}
	token, e := a.issue(1, 0)
	if e != nil {
		t.Fatal(e)
	}
	handler := a.routes()
	call := func(method, path string, body []byte) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, bytes.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	first := call("POST", "/api/v1/artifacts?filename=one", []byte("hello"))
	if first.Code != 201 {
		t.Fatal(first.Code, first.Body.String())
	}
	second := call("POST", "/api/v1/artifacts?filename=two", []byte("hello"))
	if second.Code != 201 {
		t.Fatal(second.Code, second.Body.String())
	}
	var b map[string]any
	if e = json.Unmarshal(first.Body.Bytes(), &b); e != nil {
		t.Fatal(e)
	}
	files, e := filepath.Glob(filepath.Join(dir, "blobs", "*", "*"))
	if e != nil || len(files) != 1 {
		t.Fatalf("files %v %v", files, e)
	}
	if _, _, e := a.publish(i, "", thread, message{}); e == nil {
		t.Fatal("empty post without artifacts accepted")
	}
	if _, _, e := a.publish(i, "", thread, message{Artifacts: []int64{1}}); e != nil {
		t.Fatal("artifact-only post rejected", e)
	}
	if data, e := os.ReadFile(files[0]); e != nil || string(data) != "hello" {
		t.Fatal(e)
	}
	if w := call("GET", "/api/v1/artifacts/1/download", nil); w.Code != 200 || w.Body.String() != "hello" {
		t.Fatal(w.Code, w.Body.String())
	}
	a.limit = 2
	if w := call("POST", "/api/v1/artifacts?filename=large", []byte("hello")); w.Code != 413 {
		t.Fatal(w.Code, w.Body.String())
	}
	r := httptest.NewRequest("GET", "/api/v1/artifacts/1/download", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Fatal(w.Code)
	}
}

func TestReferenceIndexAndRateLimit(t *testing.T) {
	refs := referencedPosts(">>12\n\nSee >>1 and `>>2`\n\n```\n>>3\n```")
	if len(refs) != 2 || refs[0] != 12 || refs[1] != 1 {
		t.Fatalf("references: %v", refs)
	}
	limiter := newRateLimiter()
	if !limiter.allow("client", 2) || !limiter.allow("client", 2) || limiter.allow("client", 2) || !limiter.allow("another", 2) {
		t.Fatal("rate limiting failed")
	}
}

func TestCapturedAudioContentType(t *testing.T) {
	tests := []struct {
		name, header, declared, want string
	}{
		{"WebM audio", "\x1a\x45\xdf\xa3", "audio/webm;codecs=opus", "audio/webm"},
		{"WebM video", "\x1a\x45\xdf\xa3", "video/webm", "video/webm"},
		{"Ogg audio", "OggS\x00", "audio/ogg;codecs=opus", "audio/ogg"},
		{"MP4 audio", "\x00\x00\x00\x14ftypmp42\x00\x00\x00\x00mp42", "audio/mp4", "audio/mp4"},
		{"WAV", "RIFF\x00\x00\x00\x00WAVE", "audio/wav", "audio/wave"},
		{"Spoofed HTML", "<html><script>alert(1)</script>", "audio/webm", "text/html; charset=utf-8"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := artifactMIME([]byte(test.header), test.declared); got != test.want {
				t.Errorf("MIME = %q, want %q", got, test.want)
			}
		})
	}
}
