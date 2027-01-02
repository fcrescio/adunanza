package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestThreadStaticExport(t *testing.T) {
	t.Setenv("ADUNANZA_ADMIN_PASSWORD", "snapshot-test-password")
	a, err := openApp(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.db.Close()
	if err = a.bootstrap(); err != nil {
		t.Fatal(err)
	}
	admin := identity{ID: 1, Name: "admin", Admin: true}
	_, outside, err := a.publish(admin, "general", 0, message{Title: "Outside", Body: "Not part of this snapshot"})
	if err != nil {
		t.Fatal(err)
	}
	png := []byte("\x89PNG\r\n\x1a\nfixture")
	wav := []byte("RIFF\x00\x00\x00\x00WAVEfixture")
	html := []byte("<html><script>alert('unsafe')</script></html>")
	store := func(name, typ string, body []byte) int64 {
		t.Helper()
		art, err := a.storeArtifact(admin, name, typ, bytes.NewReader(body), 0)
		if err != nil {
			t.Fatal(err)
		}
		return art["id"].(int64)
	}
	avatar := store("avatar.png", "image/png", png)
	photo := store("photo.png", "image/png", png)
	music := store("music.wav", "audio/wav", wav)
	legacyMP3 := []byte{0xff, 0xfb, 0xe4, 0x64, 0, 0, 0, 0}
	mp3 := store("legacy.mp3", "audio/mpeg", legacyMP3)
	unsafe := store("unsafe.html", "text/html", html)
	linked := store("notes.txt", "text/plain", []byte("directly linked file"))
	autolinked := store("auto.txt", "text/plain", []byte("autolinked file"))
	if _, err := a.db.Exec("UPDATE identities SET avatar=?,display_name=? WHERE id=1", avatar, "Admin <example>"); err != nil {
		t.Fatal(err)
	}
	thread, first, err := a.publish(admin, "general", 0, message{Title: "Snapshot <test>", Body: fmt.Sprintf("Opening post >>%d\n\n![photo](/api/v1/artifacts/%d/download)\n\n[linked](/api/v1/artifacts/%d/download)\n\nhttps://board.example/api/v1/artifacts/%d/download\n\n![external](https://example.invalid/remote.png)\n\n<script>alert(1)</script>", outside, photo, linked, autolinked), Artifacts: []int64{photo, music, unsafe, mp3}})
	if err != nil {
		t.Fatal(err)
	}
	_, second, err := a.publish(admin, "", thread, message{Body: fmt.Sprintf("Reply >>%d\n\n```go\npackage main\n```", first), Artifacts: []int64{music}})
	if err != nil {
		t.Fatal(err)
	}
	for n := 0; n < 55; n++ {
		if _, _, err := a.publish(admin, "", thread, message{Body: fmt.Sprintf("Post %d", n)}); err != nil {
			t.Fatal(err)
		}
	}
	token, err := a.issue(1, 0)
	if err != nil {
		t.Fatal(err)
	}
	path := fmt.Sprintf("/api/v1/threads/%d/export", thread)
	call := func(path string, authenticate bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "https://board.example"+path, nil)
		if authenticate {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		a.routes().ServeHTTP(w, r)
		return w
	}
	if got := call(path, false); got.Code != 401 {
		t.Fatalf("unauthenticated export: %d", got.Code)
	}
	if got := call("/api/v1/threads/99999/export", true); got.Code != 404 {
		t.Fatalf("missing thread: %d", got.Code)
	}
	w := call(path, true)
	if w.Code != 200 || w.Header().Get("Content-Type") != "application/zip" || !strings.Contains(w.Header().Get("Content-Disposition"), ".zip") {
		t.Fatalf("export response: %d %v", w.Code, w.Header())
	}
	archive, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil {
		t.Fatal(err)
	}
	files := make(map[string][]byte)
	for _, entry := range archive.File {
		if strings.HasPrefix(entry.Name, "/") || strings.Contains(entry.Name, "..") {
			t.Fatalf("unsafe ZIP path %q", entry.Name)
		}
		r, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		files[entry.Name], err = io.ReadAll(r)
		r.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	for name, data := range map[string][]byte{
		fmt.Sprintf("assets/%d.png", avatar):     png,
		fmt.Sprintf("assets/%d.png", photo):      png,
		fmt.Sprintf("assets/%d.mp3", mp3):        legacyMP3,
		fmt.Sprintf("assets/%d.wav", music):      wav,
		fmt.Sprintf("assets/%d.bin", unsafe):     html,
		fmt.Sprintf("assets/%d.bin", linked):     []byte("directly linked file"),
		fmt.Sprintf("assets/%d.bin", autolinked): []byte("autolinked file"),
	} {
		if !bytes.Equal(files[name], data) {
			t.Fatalf("missing or changed asset %s", name)
		}
	}
	for _, name := range []string{"index.html", "style.css", "snapshot.css", "icon.svg", "thread.json"} {
		if len(files[name]) == 0 {
			t.Fatalf("missing %s", name)
		}
	}
	if _, ok := files[".nojekyll"]; !ok {
		t.Fatal("missing GitHub Pages marker")
	}
	page := string(files["index.html"])
	for _, expected := range []string{
		"Snapshot &lt;test&gt;", "Admin &lt;example&gt;", fmt.Sprintf(`href="#p%d"`, first), fmt.Sprintf(`href="#p%d"`, second),
		fmt.Sprintf(`href="https://board.example/posts/%d"`, outside), fmt.Sprintf(`src="assets/%d.png"`, avatar),
		fmt.Sprintf(`src="assets/%d.png"`, photo), fmt.Sprintf(`src="assets/%d.wav"`, music),
		fmt.Sprintf(`href="assets/%d.bin" download="unsafe.html"`, unsafe), "Post 54", `class="chroma"`,
		`href="https://example.invalid/remote.png"`,
	} {
		if !strings.Contains(page, expected) {
			t.Errorf("HTML missing %q", expected)
		}
	}
	for _, unacceptable := range []string{`<script`, `src="https://example.invalid`, `src="/api/`, `href="/posts/`, token, "Not part of this snapshot"} {
		if strings.Contains(page, unacceptable) {
			t.Errorf("HTML contains %q", unacceptable)
		}
	}
	var snapshot threadSnapshot
	if err := json.Unmarshal(files["thread.json"], &snapshot); err != nil || len(snapshot.Posts) != 57 || len(snapshot.Artifacts) != 7 {
		t.Fatalf("snapshot metadata: %d posts, %d artifacts, %v", len(snapshot.Posts), len(snapshot.Artifacts), err)
	}
	art, err := a.artifactDetails(music)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(a.blob(art["hash"].(string))); err != nil {
		t.Fatal(err)
	}
	if got := call(path, true); got.Code != 500 {
		t.Fatalf("missing blob: got %d", got.Code)
	}
}
