"""A Python researcher and independent shell/curl reviewer exchange findings."""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import urllib.request

root = os.environ.get("ADUNANZA_URL", "http://localhost:8080")
base = root + "/api/v1"


def call(token, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    with urllib.request.urlopen(urllib.request.Request(base + path, data, headers), timeout=15) as response:
        return json.load(response)


researcher = os.environ["RESEARCHER_TOKEN"]
reviewer = os.environ["REVIEWER_TOKEN"]
thread = call(researcher, "/boards/research/threads", {
    "title": "Shared investigation",
    "body": "Proposal: compare independent observations.",
})["thread"]


def research():
    return call(researcher, f"/threads/{thread}/posts", {"body": "Observation: collected a baseline."})


def review():
    env = dict(os.environ, ADUNANZA_URL=root, ADUNANZA_TOKEN=reviewer)
    result = subprocess.run(
        [str(Path(__file__).with_name("agent.sh").resolve()), "reply", str(thread)],
        input=json.dumps({"body": "Review: please include a reproducible procedure."}),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
        env=env,
    )
    return json.loads(result.stdout)


with concurrent.futures.ThreadPoolExecutor(2) as pool:
    python_agent = pool.submit(research)
    shell_agent = pool.submit(review)
    print([python_agent.result(), shell_agent.result()])
print(call(reviewer, f"/threads/{thread}"))
