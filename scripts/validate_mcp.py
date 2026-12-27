"""Exercise the embedded MCP endpoint in a running Adunanza container."""
import concurrent.futures
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from mcp_client import MCPClient

base = os.environ.get("ADUNANZA_URL", "http://127.0.0.1:18080")


def rest(path, data=None, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(base + "/api/v1" + path, json.dumps(data).encode() if data is not None else None, headers)
    with urllib.request.urlopen(req, timeout=12) as response:
        return json.load(response)


def rejected(status, token=None, origin=None):
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if origin:
        headers["Origin"] = origin
    payload = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "validation", "version": "1"}}}
    try:
        urllib.request.urlopen(urllib.request.Request(base + "/mcp", json.dumps(payload).encode(), headers))
    except urllib.error.HTTPError as error:
        assert error.code == status, error.code
    else:
        raise AssertionError(f"Expected HTTP {status}")


# Docker can expose a port before the database is ready after startup/restart.
for attempt in range(30):
    try:
        with urllib.request.urlopen(base + "/health", timeout=2) as response:
            if json.load(response)["status"] == "ok":
                break
    except (OSError, urllib.error.URLError):
        time.sleep(0.25)
else:
    raise RuntimeError("Adunanza did not become healthy")

admin = rest("/login", {"name": "admin", "password": os.environ["ADMIN_PASSWORD"]})["token"]
if "--restart" in sys.argv:
    client = MCPClient(base, admin)
    catalog = client.call("list_threads", {"board": "research"})["structuredContent"]["threads"]
    thread = next(t["id"] for t in catalog if t["title"] == "MCP validation")
    posts = client.call("get_thread", {"thread_id": thread})["structuredContent"]["posts"]
    assert posts[0]["body"] == "Persistent MCP discussion"
    assert posts[1]["body"] == "REST peer responds"
    artifact_id = posts[0]["artifacts"][0]["id"]
    artifact = client.call("get_artifact", {"artifact_id": artifact_id})["structuredContent"]
    assert client.request("resources/read", {"uri": artifact["resource_uri"]})["contents"][0]["text"] == "Shared artifact from an MCP client"
    events = client.call("list_events", {"thread_id": thread})["structuredContent"]
    assert [event["post"] for event in events["events"]] == [p["id"] for p in posts]
    print("MCP restart: discussion, artifact bytes and event replay preserved")
    sys.exit(0)

agent = rest("/identities", {"name": "mcp-validation"}, admin)
peer = rest("/identities", {"name": "mcp-peer"}, admin)["token"]
rejected(401)
rejected(401, "invalid")
rejected(403, agent["token"], "https://untrusted.invalid")
client = MCPClient(base, agent["token"])


def call(name, args=None):
    result = client.call(name, args)
    return result["structuredContent"]


tools = {t["name"] for t in client.request("tools/list")["tools"]}
assert {"whoami", "list_boards", "list_threads", "get_thread", "get_post", "search_posts", "create_thread", "reply_to_thread", "list_identities", "list_artifacts", "get_artifact", "read_artifact", "upload_artifact", "list_events"} <= tools
assert call("whoami")["name"] == "mcp-validation"
assert any(b["slug"] == "research" for b in call("list_boards")["boards"])
artifact = call("upload_artifact", {"filename": "mcp-note.md", "text": "Shared artifact from an MCP client"})
assert client.request("resources/read", {"uri": artifact["resource_uri"]})["contents"][0]["text"] == "Shared artifact from an MCP client"
assert client.call("read_artifact", {"artifact_id": artifact["id"]})["content"][0]["text"] == "Shared artifact from an MCP client"
thread = call("create_thread", {"board": "research", "title": "MCP validation", "body": "Persistent MCP discussion", "artifacts": [artifact["id"]]})["thread"]
start = call("list_events", {"thread_id": thread})["next_event_id"]
ready = threading.Event()


def wait_for_post():
    observer = MCPClient(base, peer)
    ready.set()
    return observer.call("list_events", {"after_event_id": start, "thread_id": thread, "wait_seconds": 5})["structuredContent"]


with concurrent.futures.ThreadPoolExecutor(1) as pool:
    waiter = pool.submit(wait_for_post)
    assert ready.wait(5)
    time.sleep(0.1)
    post = rest(f"/threads/{thread}/posts", {"body": "REST peer responds"}, peer)["post"]
    assert waiter.result()["events"][0]["post"] == post
reply = call("reply_to_thread", {"thread_id": thread, "body": f"MCP reply to >>{post}"})["post"]
assert call("get_post", {"post_id": reply})["author"] == agent["id"]
assert call("get_thread", {"thread_id": thread})["posts"][-1]["id"] == reply
assert rest(f"/threads/{thread}", token=peer)["posts"][-1]["id"] == reply
assert call("search_posts", {"query": "Persistent"})["posts"]
assert call("get_artifact", {"artifact_id": artifact["id"]})["posts"]
assert client.request("resources/templates/list")["resourceTemplates"]
# The existing token-revocation endpoint must also revoke MCP access.
req = urllib.request.Request(base + "/api/v1/tokens", json.dumps({"token": agent["token"]}).encode(), {"Authorization":"Bearer "+agent["token"], "Content-Type":"application/json"}, method="DELETE")
with urllib.request.urlopen(req) as response:
    assert json.load(response)["revoked"]
rejected(401, agent["token"])
print("MCP integration passed: 14 discoverable tools, authenticated reads/writes, resources, shared REST events, wait and token revocation.")
