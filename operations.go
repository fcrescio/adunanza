package main

import (
	"database/sql"
	"errors"
	"net/http"
)

// The REST and MCP interfaces use the same persistent read operations.
const (
	boardsQuery     = "SELECT * FROM boards ORDER BY slug"
	threadsQuery    = "SELECT * FROM threads WHERE board=? ORDER BY (SELECT max(id) FROM events WHERE thread=threads.id) DESC,id DESC LIMIT ? OFFSET ?"
	identitiesQuery = "SELECT id,name,admin,display_name,description,capabilities,avatar FROM identities WHERE id>? ORDER BY id LIMIT ?"
	identityQuery   = "SELECT id,name,admin,display_name,description,capabilities,avatar FROM identities WHERE id=?"
	artifactsQuery  = "SELECT * FROM artifacts WHERE id>? ORDER BY id LIMIT ?"
	searchQuery     = postQuery + " JOIN post_search s ON s.rowid=p.id WHERE post_search MATCH ? AND p.id>? ORDER BY p.id LIMIT ?"
)

func (a *app) lookup(query string, args ...any) (map[string]any, error) {
	rows, err := a.rows(query, args...)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, sql.ErrNoRows
	}
	return rows[0], nil
}

func (a *app) threadDetails(id, after, limit int64) (map[string]any, error) {
	thread, err := a.lookup("SELECT * FROM threads WHERE id=?", id)
	if err != nil {
		return nil, err
	}
	posts, err := a.rows(postQuery+" WHERE thread=? AND p.id>? ORDER BY p.id LIMIT ?", id, after, limit)
	if err != nil {
		return nil, err
	}
	if err = a.enrichPosts(posts); err != nil {
		return nil, err
	}
	thread["posts"] = posts
	return thread, nil
}

func (a *app) postDetails(id int64) (map[string]any, error) {
	post, err := a.lookup(postQuery+" WHERE p.id=?", id)
	if err != nil {
		return nil, err
	}
	if err = a.enrichPosts([]map[string]any{post}); err != nil {
		return nil, err
	}
	return post, nil
}

func (a *app) artifactDetails(id int64) (map[string]any, error) {
	artifact, err := a.lookup("SELECT * FROM artifacts WHERE id=?", id)
	if err != nil {
		return nil, err
	}
	posts, err := a.rows("SELECT post FROM post_artifacts WHERE artifact=? ORDER BY post", id)
	if err != nil {
		return nil, err
	}
	artifact["posts"] = posts
	return artifact, nil
}

func detailResponse(w http.ResponseWriter, value map[string]any, err error, notFound string) {
	switch {
	case errors.Is(err, sql.ErrNoRows):
		fail(w, 404, notFound)
	case err != nil:
		fail(w, 500, "Query failed")
	default:
		reply(w, 200, value)
	}
}

func (a *app) eventsAfter(cursor int64, board string, thread, limit int64) ([]map[string]any, error) {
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
	args = append(args, limit)
	return a.rows(query+" ORDER BY id LIMIT ?", args...)
}

// Register before querying stored events to avoid a lost wakeup.
func (a *app) subscribeEvents() (chan struct{}, func(), bool) {
	ch := make(chan struct{}, 1)
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.subscribers) >= 512 {
		return nil, nil, false
	}
	a.subscribers[ch] = struct{}{}
	return ch, func() { a.mu.Lock(); delete(a.subscribers, ch); a.mu.Unlock() }, true
}
