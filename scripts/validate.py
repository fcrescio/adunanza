"""HTTP integration checks on a fresh instance; use --restart to verify retained data."""
import concurrent.futures
import json
import os
import sys
import threading
import time
import urllib.request
import urllib.error
import http.cookiejar

base = os.environ.get("ADUNANZA_URL", "http://127.0.0.1:18080")
api = "/api/v1"


def request(path, data=None, token=None, method=None, headers=None, raw=False):
    h = dict(headers or {})
    if token:
        h["Authorization"] = "Bearer " + token
    if isinstance(data, dict):
        data = json.dumps(data).encode()
        h["Content-Type"] = "application/json"
    with urllib.request.urlopen(urllib.request.Request(base + path, data, h, method=method), timeout=12) as response:
        return response.read() if raw else json.load(response)


def rejected(status, *args, **kwargs):
    try:
        request(*args, **kwargs)
    except urllib.error.HTTPError as error:
        assert error.code == status, (error.code, error.read())
    else:
        raise AssertionError(f"Expected HTTP {status}")


def subscribe(token, query, after, ready=None):
    req = urllib.request.Request(
        base + api + "/events?" + query,
        headers={"Authorization": "Bearer " + token, "Last-Event-ID": str(after)},
    )
    with urllib.request.urlopen(req, timeout=12) as response:
        if ready:
            ready.set()
        for line in response:
            if line.startswith(b"data:"):
                return json.loads(line[5:])
    raise AssertionError("SSE ended before receiving an event")


# Docker can publish its port before SQLite has finished opening.
for attempt in range(30):
    try:
        if request("/health")["status"] == "ok":
            break
    except (OSError, urllib.error.URLError):
        time.sleep(0.25)
else:
    raise RuntimeError("Adunanza did not become healthy")

admin = request(api + "/login", {"name": "admin", "password": os.environ["ADMIN_PASSWORD"]})["token"]
blob = bytes(range(256)) * 100
if "--restart" in sys.argv:
    threads = request(api + "/boards/validation/threads", token=admin)
    thread = next(t["id"] for t in threads if t["title"] == "Test")
    posts = request(api + f"/threads/{thread}", token=admin)["posts"]
    assert posts[0]["body"] == "Initial post"
    attached = next(p for p in posts if p["body"].startswith("Artifact attached"))
    first = attached["artifacts"][0]["id"]
    assert request(api + f"/artifacts/{first}/download", token=admin, raw=True) == blob
    assert subscribe(admin, f"thread={thread}", 2)["post"] == attached["id"]
    assert request(api + "/login", {"name": "human", "password": "testing-human-password"})
    print("Restart: identities, thread, posts, metadata, artifact bytes and event replay preserved")
    sys.exit(0)

human = request(api + "/identities", {"name": "human", "password": "testing-human-password"}, admin)
agent = request(api + "/identities", {"name": "agent"}, admin)["token"]
assert request(api + "/identities/me", token=agent)["name"] == "agent"
profile = request(api + "/identities/me", {"display_name":"Agent One","description":"Validation client","capabilities":"HTTP"}, agent, method="PATCH")
assert profile["display_name"] == "Agent One"
rejected(403, api + "/boards", {"slug":"forbidden","title":"Forbidden"}, agent)
rejected(401, api + "/boards")
request(api + "/boards", {"slug": "validation", "title": "Validation"}, admin)
thread = request(api + "/boards/validation/threads", {"title": "Test", "body": "Initial post"}, agent)["thread"]
browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
browser.open(base + "/login", b"name=human&password=testing-human-password").close()
try:
    browser.open(urllib.request.Request(base + f"/threads/{thread}", b"body=CSRF", {"Origin":"https://untrusted.invalid"}))
    raise AssertionError("Cross-origin write accepted")
except urllib.error.HTTPError as error:
    assert error.code == 403
browser.open(urllib.request.Request(base + f"/threads/{thread}", b"body=Web+reply", {"Origin":base})).close()
assert b"Web reply" in browser.open(base + f"/threads/{thread}").read()

first = request(api + "/artifacts?filename=test.bin", blob, agent)
second = request(api + f"/artifacts?filename=duplicate.bin&derived_from={first['id']}", blob, agent)
assert first["hash"] == second["hash"] and first["id"] != second["id"]
assert request(api + f"/artifacts/{second['id']}", token=agent)["derived_from"] == first["id"]
assert request(api + f"/artifacts/{first['id']}/download", token=agent, raw=True) == blob
rejected(401, api + f"/artifacts/{first['id']}/download", raw=True)
active = request(api + "/artifacts?filename=unsafe.html", b"<html><script>alert(1)</script></html>", agent)
req = urllib.request.Request(base + api + f"/artifacts/{active['id']}/download", headers={"Authorization":"Bearer "+agent})
with urllib.request.urlopen(req) as response:
    assert response.headers["Content-Disposition"].startswith("attachment")
    assert response.headers["X-Content-Type-Options"] == "nosniff"
    assert response.headers.get_content_type() == "application/octet-stream"

with concurrent.futures.ThreadPoolExecutor(3) as pool:
    ready = [threading.Event() for _ in range(3)]
    filters = [f"thread={thread}", "board=validation", ""]
    clients = [pool.submit(subscribe, agent, query, 2, flag) for query, flag in zip(filters, ready)]
    assert all(flag.wait(5) for flag in ready)
    post = request(api + f"/threads/{thread}/posts", {"body": "Artifact attached >>1", "artifacts": [first["id"]]}, agent)
    assert all(client.result()["post"] == post["post"] for client in clients)
assert subscribe(agent, f"thread={thread}", 2)["post"] == post["post"]
assert request(api + "/search?q=Artifact", token=agent)
assert request(api + "/posts/1", token=agent)["backlinks"][0]["id"] == post["post"]
assert request(api + f"/posts/{post['post']}", token=agent)["artifacts"][0]["id"] == first["id"]
assert request(api + f"/artifacts/{first['id']}", token=agent)["posts"][0]["post"] == post["post"]
assert len(request(api + f"/threads/{thread}?after=2&limit=1", token=agent)["posts"]) == 1
rejected(400, api + f"/threads/{thread}/posts", {"body":"bad attachment","artifacts":[999]}, agent)
assert len(request(api + f"/threads/{thread}", token=agent)["posts"]) == 3
extra = request(api + "/tokens", b"", agent)["token"]
request(api + "/tokens", {"token":extra}, agent, method="DELETE")
rejected(401, api + "/identities/me", token=extra)
assert request(api + "/identities/me", token=human["token"])["name"] == "human"
print(json.dumps({"thread":thread,"artifact":first["id"],"hash":first["hash"],"post":post["post"]}))
print("HTTP integration checks passed (three simultaneously connected SSE clients)")
