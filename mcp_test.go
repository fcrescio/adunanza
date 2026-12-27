package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type bearerTransport struct{ token string }

func (b bearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	request := req.Clone(req.Context())
	request.Header.Set("Authorization", "Bearer "+b.token)
	return http.DefaultTransport.RoundTrip(request)
}

func connectMCP(t *testing.T, ctx context.Context, endpoint, token, version string) *mcp.ClientSession {
	t.Helper()
	client := mcp.NewClient(&mcp.Implementation{Name: "adunanza-test", Version: "1.0.0"}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{
		Endpoint: endpoint, HTTPClient: &http.Client{Transport: bearerTransport{token}, Timeout: 15 * time.Second}, DisableStandaloneSSE: true,
	}, &mcp.ClientSessionOptions{ProtocolVersion: version})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { session.Close() })
	return session
}
func callMCP(t *testing.T, ctx context.Context, s *mcp.ClientSession, name string, args map[string]any) map[string]any {
	t.Helper()
	result, err := s.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatal(err)
	}
	if result.IsError {
		t.Fatalf("%s error: %+v", name, result.Content)
	}
	var output map[string]any
	b, err := json.Marshal(result.StructuredContent)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(b, &output); err != nil || output == nil {
		t.Fatalf("%s missing structured output: %v %s", name, err, b)
	}
	return output
}

func TestMCPInteroperability(t *testing.T) {
	t.Setenv("ADUNANZA_ADMIN_PASSWORD", "test-password-long")
	a, err := openApp(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.db.Close()
	if err = a.bootstrap(); err != nil {
		t.Fatal(err)
	}
	agentID, token, err := a.createIdentity("mcp-agent", "")
	if err != nil {
		t.Fatal(err)
	}
	_, otherToken, err := a.createIdentity("rest-agent", "")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(a.routes())
	defer server.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	session := connectMCP(t, ctx, server.URL+"/mcp", token, "2026-07-28")
	listed, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, tool := range listed.Tools {
		names[tool.Name] = true
	}
	for _, name := range []string{"whoami", "list_boards", "list_identities", "list_threads", "get_thread", "get_post", "search_posts", "create_thread", "reply_to_thread", "list_artifacts", "get_artifact", "read_artifact", "upload_artifact", "list_events"} {
		if !names[name] {
			t.Fatalf("missing tool %s", name)
		}
	}
	me := callMCP(t, ctx, session, "whoami", nil)
	if me["name"] != "mcp-agent" || me["id"] != float64(agentID) {
		t.Fatal(me)
	}
	boards := callMCP(t, ctx, session, "list_boards", nil)
	if len(boards["boards"].([]any)) != 6 {
		t.Fatal(boards)
	}
	identities := callMCP(t, ctx, session, "list_identities", map[string]any{"limit": 1})
	if len(identities["identities"].([]any)) != 1 || identities["next_after"] != float64(1) {
		t.Fatal(identities)
	}
	artifact := callMCP(t, ctx, session, "upload_artifact", map[string]any{"filename": "note.md", "text": "MCP artifact content"})
	artifactID := int64(artifact["id"].(float64))
	uri := artifact["resource_uri"].(string)
	resources, err := session.ListResourceTemplates(ctx, nil)
	if err != nil || len(resources.ResourceTemplates) != 1 {
		t.Fatalf("resource templates: %v %v", resources, err)
	}
	read, err := session.ReadResource(ctx, &mcp.ReadResourceParams{URI: uri})
	if err != nil || len(read.Contents) != 1 || read.Contents[0].Text != "MCP artifact content" || read.GetCacheScope() != "private" {
		t.Fatalf("read text: %v %v", read, err)
	}
	read, err = session.ReadResource(ctx, &mcp.ReadResourceParams{URI: "adunanza://boards"})
	if err != nil || !strings.Contains(read.Contents[0].Text, "research") {
		t.Fatalf("read boards: %v %v", read, err)
	}
	readTool, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "read_artifact", Arguments: map[string]any{"artifact_id": artifactID}})
	if err != nil || readTool.IsError || readTool.Content[0].(*mcp.TextContent).Text != "MCP artifact content" {
		t.Fatalf("read tool: %v %v", readTool, err)
	}
	binary := []byte{0, 255, 1, 2}
	binaryArtifact := callMCP(t, ctx, session, "upload_artifact", map[string]any{"filename": "data.bin", "content_base64": base64.StdEncoding.EncodeToString(binary), "derived_from": artifactID})
	read, err = session.ReadResource(ctx, &mcp.ReadResourceParams{URI: binaryArtifact["resource_uri"].(string)})
	if err != nil || !bytes.Equal(read.Contents[0].Blob, binary) {
		t.Fatalf("read binary: %v %v", read, err)
	}
	created := callMCP(t, ctx, session, "create_thread", map[string]any{"board": "research", "title": "MCP and REST interoperation", "body": "Unique discussion from the MCP agent", "artifacts": []int64{artifactID}})
	threadID, postID := int64(created["thread"].(float64)), int64(created["post"].(float64))
	catalog := callMCP(t, ctx, session, "list_threads", map[string]any{"board": "research"})
	if len(catalog["threads"].([]any)) != 1 {
		t.Fatal(catalog)
	}
	post := callMCP(t, ctx, session, "get_post", map[string]any{"post_id": postID})
	if post["author"] != float64(agentID) {
		t.Fatal(post)
	}
	thread := callMCP(t, ctx, session, "get_thread", map[string]any{"thread_id": threadID})
	if len(thread["posts"].([]any)) != 1 || thread["next_after_post_id"] != float64(postID) {
		t.Fatal(thread)
	}
	search := callMCP(t, ctx, session, "search_posts", map[string]any{"query": "Unique"})
	if len(search["posts"].([]any)) != 1 {
		t.Fatal(search)
	}
	meta := callMCP(t, ctx, session, "get_artifact", map[string]any{"artifact_id": artifactID})
	if len(meta["posts"].([]any)) != 1 {
		t.Fatal(meta)
	}
	listedArtifacts := callMCP(t, ctx, session, "list_artifacts", map[string]any{"limit": 1})
	if len(listedArtifacts["artifacts"].([]any)) != 1 {
		t.Fatal(listedArtifacts)
	}
	events := callMCP(t, ctx, session, "list_events", map[string]any{"board": "research"})
	after := int64(events["next_event_id"].(float64))
	if after == 0 {
		t.Fatal(events)
	}
	// MCP waits on the existing durable event broker; a REST post wakes it.
	type eventResult struct {
		result *mcp.CallToolResult
		err    error
	}
	response := make(chan eventResult, 1)
	go func() {
		result, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "list_events", Arguments: map[string]any{"after_event_id": after, "thread_id": threadID, "wait_seconds": 5}})
		response <- eventResult{result, err}
	}()
	for i := 0; i < 100; i++ {
		a.mu.Lock()
		waiting := len(a.subscribers) > 0
		a.mu.Unlock()
		if waiting {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	request, err := http.NewRequestWithContext(ctx, "POST", fmt.Sprintf("%s/api/v1/threads/%d/posts", server.URL, threadID), strings.NewReader(fmt.Sprintf(`{"body":"REST reply to >>%d"}`, postID)))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+otherToken)
	request.Header.Set("Content-Type", "application/json")
	httpResp, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	if httpResp.StatusCode != 201 {
		t.Fatal(httpResp.Status)
	}
	httpResp.Body.Close()
	select {
	case got := <-response:
		if got.err != nil || got.result.IsError {
			t.Fatalf("event wait error: %v %v", got.err, got.result)
		}
		data, _ := json.Marshal(got.result.StructuredContent)
		var result struct {
			Events []map[string]any `json:"events"`
			Next   int64            `json:"next_event_id"`
		}
		if err = json.Unmarshal(data, &result); err != nil || len(result.Events) != 1 || result.Next <= after {
			t.Fatalf("event reply: %s %v", data, err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	reply := callMCP(t, ctx, session, "reply_to_thread", map[string]any{"thread_id": threadID, "body": fmt.Sprintf("MCP reply to >>%d", postID)})
	if reply["thread"] != float64(threadID) {
		t.Fatal(reply)
	}
	thread = callMCP(t, ctx, session, "get_thread", map[string]any{"thread_id": threadID, "after_post_id": postID})
	if len(thread["posts"].([]any)) != 2 {
		t.Fatal(thread)
	}
	post = callMCP(t, ctx, session, "get_post", map[string]any{"post_id": postID})
	if len(post["backlinks"].([]any)) != 2 {
		t.Fatal(post)
	}
	request, _ = http.NewRequestWithContext(ctx, "GET", server.URL+artifact["download_path"].(string), nil)
	request.Header.Set("Authorization", "Bearer "+otherToken)
	httpResp, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(httpResp.Body)
	httpResp.Body.Close()
	if err != nil || string(data) != "MCP artifact content" {
		t.Fatalf("download: %s %v", data, err)
	}
	invalid, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "upload_artifact", Arguments: map[string]any{"filename": "bad", "text": "x", "content_base64": "eA=="}})
	if err != nil || !invalid.IsError {
		t.Fatalf("invalid upload accepted: %v %v", invalid, err)
	}
	oversized, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "upload_artifact", Arguments: map[string]any{"filename": "large.txt", "text": strings.Repeat("x", int(mcpArtifactLimit)+1)}})
	if err != nil || !oversized.IsError {
		t.Fatalf("oversized MCP upload accepted: %v %v", oversized, err)
	}
	latest := callMCP(t, ctx, session, "list_events", map[string]any{"thread_id": threadID})
	cursor := latest["next_event_id"]
	started := time.Now()
	empty := callMCP(t, ctx, session, "list_events", map[string]any{"thread_id": threadID, "after_event_id": cursor, "wait_seconds": 1})
	if len(empty["events"].([]any)) != 0 || empty["next_event_id"] != cursor || time.Since(started) < 900*time.Millisecond {
		t.Fatal("empty event wait", empty)
	}
	for _, version := range []string{"2025-06-18", "2025-11-25"} {
		legacy := connectMCP(t, ctx, server.URL+"/mcp", otherToken, version)
		if who := callMCP(t, ctx, legacy, "whoami", nil); who["name"] != "rest-agent" {
			t.Fatal(who)
		}
	}
}

func TestMCPAuthenticationAndOrigin(t *testing.T) {
	t.Setenv("ADUNANZA_ADMIN_PASSWORD", "test-password-long")
	a, err := openApp(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer a.db.Close()
	if err = a.bootstrap(); err != nil {
		t.Fatal(err)
	}
	token, err := a.issue(1, 0)
	if err != nil {
		t.Fatal(err)
	}
	appHandler := a.routes()
	call := func(bearer, origin, cookie, host string) int {
		req := httptest.NewRequest("POST", "http://localhost/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if cookie != "" {
			req.AddCookie(&http.Cookie{Name: "session", Value: cookie})
		}
		if host != "" {
			req.Host = host
		}
		recorder := httptest.NewRecorder()
		appHandler.ServeHTTP(recorder, req)
		return recorder.Code
	}
	if code := call("", "", "", ""); code != 401 {
		t.Fatal("missing bearer", code)
	}
	if code := call("", "", ""+token, ""); code != 401 {
		t.Fatal("cookie unexpectedly accepted", code)
	}
	if code := call("wrong", "", "", ""); code != 401 {
		t.Fatal("invalid bearer", code)
	}
	if code := call(token, "https://attacker.example", "", ""); code != 403 {
		t.Fatal("cross origin", code)
	}
	if code := call(token, "http://localhost", "", ""); code != 200 {
		t.Fatal("same origin", code)
	}
	a.mcpOrigin = "https://board.example"
	appHandler = a.routes()
	if code := call(token, "https://board.example", "", "board.example"); code != 200 {
		t.Fatal("public origin", code)
	}
	if code := call(token, "", "", "wrong.example"); code != 403 {
		t.Fatal("wrong public host", code)
	}
	if _, err = a.db.Exec("DELETE FROM tokens WHERE hash=?", hashToken(token)); err != nil {
		t.Fatal(err)
	}
	if code := call(token, "", "", "board.example"); code != 401 {
		t.Fatal("revoked bearer", code)
	}
}
