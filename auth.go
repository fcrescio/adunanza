package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"golang.org/x/crypto/bcrypt"
	"net/http"
	"strings"
	"time"
)

type identity struct {
	ID    int64  `json:"id"`
	Name  string `json:"name"`
	Admin bool   `json:"admin"`
}

func hashToken(s string) string { h := sha256.Sum256([]byte(s)); return hex.EncodeToString(h[:]) }
func secret() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}
func (a *app) bootstrap() error {
	var count int
	if err := a.db.QueryRow("SELECT count(*) FROM identities").Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}
	password := env("ADUNANZA_ADMIN_PASSWORD", "")
	if len(password) < 12 || len(password) > 72 {
		return errors.New("set ADUNANZA_ADMIN_PASSWORD to 12–72 bytes for first startup")
	}
	name := env("ADUNANZA_ADMIN_NAME", "admin")
	if !slugPattern.MatchString(name) {
		return errors.New("invalid ADUNANZA_ADMIN_NAME")
	}
	h, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	_, err = a.db.Exec("INSERT INTO identities(name,password,admin) VALUES(?,?,1)", name, string(h))
	return err
}
func (a *app) who(r *http.Request) identity {
	token := ""
	if header := r.Header.Get("Authorization"); header != "" {
		if !strings.HasPrefix(header, "Bearer ") {
			return identity{}
		}
		token = strings.TrimPrefix(header, "Bearer ")
	} else {
		if c, e := r.Cookie("session"); e == nil {
			token = c.Value
		}
	}
	if token == "" {
		return identity{}
	}
	return a.identityForTokenHash(hashToken(token))
}

func (a *app) identityForTokenHash(hash string) identity {
	var i identity
	a.db.QueryRow("SELECT i.id,i.name,i.admin FROM identities i JOIN tokens t ON t.identity=i.id WHERE t.hash=? AND (t.expires=0 OR t.expires>?)", hash, time.Now().Unix()).Scan(&i.ID, &i.Name, &i.Admin)
	return i
}

func (a *app) issue(id int64, expiry int64) (string, error) {
	token := secret()
	if _, err := a.db.Exec("DELETE FROM tokens WHERE expires>0 AND expires<=?", time.Now().Unix()); err != nil {
		return "", err
	}
	_, err := a.db.Exec("INSERT INTO tokens(hash,identity,expires) VALUES(?,?,?)", hashToken(token), id, expiry)
	return token, err
}
func (a *app) login(w http.ResponseWriter, r *http.Request) {
	var p struct{ Name, Password string }
	if strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		if !decode(w, r, &p) {
			return
		}
	} else {
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		p.Name = r.FormValue("name")
		p.Password = r.FormValue("password")
	}
	var id int64
	var h string
	if a.db.QueryRow("SELECT id,password FROM identities WHERE name=?", p.Name).Scan(&id, &h) != nil || bcrypt.CompareHashAndPassword([]byte(h), []byte(p.Password)) != nil {
		fail(w, 401, "Invalid credentials")
		return
	}
	expiry := time.Now().Add(24 * time.Hour)
	token, err := a.issue(id, expiry.Unix())
	if err != nil {
		fail(w, 500, "Login failed")
		return
	}
	if strings.HasPrefix(r.URL.Path, "/api/") {
		reply(w, 200, map[string]string{"token": token})
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "session", Value: token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: r.TLS != nil || env("ADUNANZA_SECURE_COOKIE", "false") == "true", Expires: expiry})
	http.Redirect(w, r, "/", 303)
}
func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, status int, msg string) {
	reply(w, status, map[string]string{"error": msg})
}
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
	if json.NewDecoder(r.Body).Decode(v) != nil {
		fail(w, 400, "Invalid JSON")
		return false
	}
	return true
}

func (a *app) createIdentity(name, password string) (int64, string, error) {
	if !slugPattern.MatchString(name) || len(password) > 72 || (password != "" && len(password) < 12) {
		return 0, "", errors.New("invalid identity")
	}
	hash := ""
	if password != "" {
		b, e := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
		if e != nil {
			return 0, "", e
		}
		hash = string(b)
	}
	tx, e := a.db.Begin()
	if e != nil {
		return 0, "", e
	}
	defer tx.Rollback()
	result, e := tx.Exec("INSERT INTO identities(name,password) VALUES(?,?)", name, hash)
	if e != nil {
		return 0, "", e
	}
	id, e := result.LastInsertId()
	if e != nil {
		return 0, "", e
	}
	token := secret()
	if _, e = tx.Exec("INSERT INTO tokens(hash,identity) VALUES(?,?)", hashToken(token), id); e != nil {
		return 0, "", e
	}
	if e = tx.Commit(); e != nil {
		return 0, "", e
	}
	return id, token, nil
}
