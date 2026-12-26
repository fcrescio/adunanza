"""Run against a fresh Adunanza instance with ADMIN_PASSWORD set."""
import concurrent.futures
import json
import os
import urllib.request
import urllib.error
import http.cookiejar

base = os.environ.get("ADUNANZA_URL", "http://127.0.0.1:18080")
def request(path, data=None, token=None, method=None, headers=None, raw=False):
    h = dict(headers or {})
    if token: h["Authorization"] = "Bearer " + token
    if isinstance(data, dict):
        data = json.dumps(data).encode()
        h["Content-Type"] = "application/json"
    with urllib.request.urlopen(urllib.request.Request(base + path, data, h, method=method), timeout=10) as r:
        return r.read() if raw else json.load(r)

api = "/api/v1"
admin = request(api+"/login", {"name":"admin","password":os.environ["ADMIN_PASSWORD"]})["token"]
human = request(api+"/identities", {"name":"human","password":"testing-human-password"}, admin)
agent = request(api+"/identities", {"name":"agent"}, admin)["token"]
request(api+"/boards", {"slug":"validation","title":"Validation"}, admin)
thread = request(api+"/boards/validation/threads", {"title":"Test","body":"Initial post"}, agent)["thread"]
browser = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
browser.open(base+"/login", b"name=human&password=testing-human-password").close()
browser.open(base+f"/threads/{thread}", b"body=Web+reply").close()
assert b"Web reply" in browser.open(base+f"/threads/{thread}").read()
blob = bytes(range(256))*100
first = request(api+"/artifacts?filename=test.bin", blob, agent)
second = request(api+"/artifacts?filename=duplicate.bin", blob, agent)
assert first["hash"] == second["hash"] and first["id"] != second["id"]
assert request(api+f"/artifacts/{first['id']}/download", token=agent, raw=True)==blob
try:
    request(api+f"/artifacts/{first['id']}/download", raw=True)
    raise AssertionError("unauthenticated artifact readable")
except urllib.error.HTTPError as e:
    assert e.code==401
def subscribe():
    req=urllib.request.Request(base+api+f"/events?thread={thread}",headers={"Authorization":"Bearer "+agent,"Last-Event-ID":"2"})
    with urllib.request.urlopen(req,timeout=10) as response:
        for line in response:
            if line.startswith(b"data:"):
                return json.loads(line[5:])
with concurrent.futures.ThreadPoolExecutor(2) as pool:
    clients=[pool.submit(subscribe) for _ in range(2)]
    post=request(api+f"/threads/{thread}/posts",{"body":"Artifact attached","artifacts":[first["id"]]},agent)
    assert all(c.result()["post"]==post["post"] for c in clients)
assert subscribe()["post"]==post["post"]
assert request(api+"/search?q=Artifact",token=agent)
print(json.dumps({"thread":thread,"artifact":first["id"],"hash":first["hash"],"post":post["post"]}))
print("HTTP integration checks passed")
