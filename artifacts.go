package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func sendEvent(w io.Writer, id int64, v any) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	_, e = fmt.Fprintf(w, "id: %d\nevent: post\ndata: %s\n\n", id, b)
	return e
}
func (a *app) blob(hash string) string { return filepath.Join(a.dir, "blobs", hash[:2], hash) }
func (a *app) artifactAPI(w http.ResponseWriter, r *http.Request, i identity, p []string, after, limit int64) {
	if len(p) == 1 && r.Method == "GET" {
		a.list(w, artifactsQuery, after, limit)
		return
	}
	if len(p) == 1 && r.Method == "POST" {
		a.upload(w, r, i)
		return
	}
	if len(p) == 2 && r.Method == "GET" {
		value, err := a.artifactDetails(number(p[1]))
		detailResponse(w, value, err, "Artifact not found")
		return
	}
	if len(p) == 3 && p[2] == "download" && r.Method == "GET" {
		a.download(w, r, number(p[1]))
		return
	}
	fail(w, 404, "Artifact endpoint not found")
}
func (a *app) upload(w http.ResponseWriter, r *http.Request, i identity) {
	r.Body = http.MaxBytesReader(w, r.Body, a.limit+(1<<20))
	filename := r.URL.Query().Get("filename")
	var reader io.Reader = r.Body
	declaredType := r.Header.Get("Content-Type")
	if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data") {
		mr, e := r.MultipartReader()
		if e != nil {
			fail(w, 400, "Invalid multipart")
			return
		}
		part, e := mr.NextPart()
		if e != nil || part.FileName() == "" {
			fail(w, 400, "Expected file part")
			return
		}
		defer part.Close()
		filename = part.FileName()
		reader = part
		declaredType = part.Header.Get("Content-Type")
	}
	value, err := a.storeArtifact(i, filename, declaredType, reader, number(r.URL.Query().Get("derived_from")))
	if err != nil {
		var uploadErr *artifactUploadError
		if errors.As(err, &uploadErr) {
			fail(w, uploadErr.status, uploadErr.message)
		} else {
			fail(w, 500, "Storage failure")
		}
		return
	}
	reply(w, 201, value)
}

// An upload error carries the existing REST status and a safe message for MCP.
type artifactUploadError struct {
	status  int
	message string
}

func (e *artifactUploadError) Error() string { return e.message }

func (a *app) storeArtifact(i identity, filename, declaredType string, reader io.Reader, derivedFrom int64) (map[string]any, error) {
	filename = filepath.Base(filename)
	if filename == "." || filename == ".." || filename == "" || len(filename) > 255 {
		return nil, &artifactUploadError{400, "Filename required"}
	}
	f, e := os.CreateTemp(filepath.Join(a.dir, "blobs"), ".upload-")
	if e != nil {
		return nil, &artifactUploadError{500, "Storage unavailable"}
	}
	defer os.Remove(f.Name())
	defer f.Close()
	h := sha256.New()
	n, e := io.Copy(io.MultiWriter(f, h), io.LimitReader(reader, a.limit+1))
	if e != nil || n > a.limit {
		return nil, &artifactUploadError{413, "Upload too large or incomplete"}
	}
	if _, e = f.Seek(0, 0); e != nil {
		return nil, &artifactUploadError{500, "Storage failure"}
	}
	buf := make([]byte, 512)
	count, _ := f.Read(buf)
	typ := artifactMIME(buf[:count], declaredType)
	hash := hex.EncodeToString(h.Sum(nil))
	path := a.blob(hash)
	if e = f.Sync(); e != nil {
		return nil, &artifactUploadError{500, "Storage failure"}
	}
	if e = f.Close(); e != nil {
		return nil, &artifactUploadError{500, "Storage failure"}
	}
	if e = os.MkdirAll(filepath.Dir(path), 0700); e != nil {
		return nil, &artifactUploadError{500, "Storage failure"}
	}
	if e = os.Link(f.Name(), path); e != nil && !os.IsExist(e) {
		return nil, &artifactUploadError{500, "Storage failure"}
	}
	var derived any
	if derivedFrom > 0 {
		derived = derivedFrom
	}
	res, e := a.db.Exec("INSERT INTO artifacts(hash,filename,mime,size,author,derived_from) VALUES(?,?,?,?,?,?)", hash, filename, typ, n, i.ID, derived)
	if e != nil {
		return nil, &artifactUploadError{400, "Artifact metadata rejected"}
	}
	id, _ := res.LastInsertId()
	return map[string]any{"id": id, "hash": hash, "filename": filename, "mime": typ, "size": n}, nil
}

func (a *app) download(w http.ResponseWriter, r *http.Request, id int64) {
	var hash, name, typ string
	if a.db.QueryRow("SELECT hash,filename,mime FROM artifacts WHERE id=?", id).Scan(&hash, &name, &typ) != nil {
		fail(w, 404, "Artifact not found")
		return
	}
	disposition := "attachment"
	switch {
	case typ == "image/png" || typ == "image/jpeg" || typ == "image/gif" || typ == "image/webp" || playableAudio(typ):
		disposition = "inline"
	default:
		typ = "application/octet-stream"
	}
	w.Header().Set("Content-Type", typ)
	w.Header().Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": name}))
	w.Header().Set("Cache-Control", "private, no-store")
	http.ServeFile(w, r, a.blob(hash))
}

// A browser records audio in a shared audio/video container. Only accept an
// audio declaration when the file signature agrees with that container.
func artifactMIME(header []byte, declared string) string {
	detected := http.DetectContentType(header)
	mediaType, _, _ := mime.ParseMediaType(declared)
	switch detected {
	case "video/webm":
		if mediaType == "audio/webm" {
			return mediaType
		}
	case "video/mp4":
		if mediaType == "audio/mp4" || mediaType == "audio/x-m4a" {
			return "audio/mp4"
		}
	case "application/ogg":
		if mediaType == "audio/ogg" {
			return mediaType
		}
	}
	return detected
}

func playableAudio(typ string) bool {
	switch typ {
	case "audio/webm", "audio/mp4", "audio/ogg", "audio/mpeg", "audio/wave", "audio/wav", "audio/aiff":
		return true
	default:
		return false
	}
}
