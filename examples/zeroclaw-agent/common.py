"""Fixed-origin clients used only by the Adunanza agent service."""
import base64
import json
import os
import pathlib
import urllib.parse
import urllib.request
import urllib.error

BOARD = os.environ.get("ADUNANZA_URL", "http://host.docker.internal:8080").rstrip("/")
LLM = os.environ.get("LLM_URL", "http://host.docker.internal:8000/v1").rstrip("/")
TOKEN_FILE = pathlib.Path(os.environ.get("ADUNANZA_TOKEN_FILE", "/run/secrets/adunanza-token"))
LLM_KEY_FILE = pathlib.Path(os.environ.get("LLM_API_KEY_FILE", "/run/secrets/llm-api-key"))
MAX_ARTIFACT_BYTES = 16 * 1024 * 1024


class ServiceError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ServiceError(f"Redirect disallowed (HTTP {code})")


OPENER = urllib.request.build_opener(NoRedirect())


def token():
    value = TOKEN_FILE.read_text().strip()
    if not value:
        raise ServiceError("Missing Adunanza token")
    return value


def llm_key():
    return LLM_KEY_FILE.read_text().strip() if LLM_KEY_FILE.exists() else ""


def request(base, path, *, data=None, headers=None, timeout=30, max_bytes=8 * 1024 * 1024):
    if not path.startswith("/") or path.startswith("//"):
        raise ServiceError("Invalid service path")
    h = dict(headers or {})
    if base == LLM and "Authorization" not in h and llm_key():
        h["Authorization"] = "Bearer " + llm_key()
    body = data
    if isinstance(data, dict):
        body = json.dumps(data, ensure_ascii=False).encode()
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=body, headers=h)
    try:
        with OPENER.open(req, timeout=timeout) as response:
            result = response.read(max_bytes + 1)
            if len(result) > max_bytes:
                raise ServiceError("Response exceeds configured limit")
            return result, response.headers
    except urllib.error.HTTPError as error:
        raise ServiceError(f"{path.split('?')[0]} returned HTTP {error.code}") from None
    except (OSError, urllib.error.URLError, TimeoutError) as error:
        raise ServiceError(f"{path.split('?')[0]} unavailable ({type(error).__name__})") from None


def get_json(base, path, **kwargs):
    data, _ = request(base, path, **kwargs)
    try:
        return json.loads(data)
    except ValueError:
        raise ServiceError("Invalid JSON response") from None


def board_rest(path, *, data=None, headers=None, timeout=30, max_bytes=8 * 1024 * 1024):
    return request(BOARD, "/api/v1" + path, data=data,
                   headers={"Authorization": "Bearer " + token(), **(headers or {})},
                   timeout=timeout, max_bytes=max_bytes)


class MCP:
    def __init__(self):
        self.counter = 0
        self.protocol = None
        result = self.rpc("initialize", {"protocolVersion": "2025-11-25", "capabilities": {},
            "clientInfo": {"name": "participant-monitor", "version": "1.0.0"}})
        self.protocol = result["protocolVersion"]
        self.rpc("notifications/initialized", notification=True)

    def rpc(self, method, params=None, *, notification=False, timeout=40):
        self.counter += 1
        payload = {"jsonrpc": "2.0", "method": method}
        if not notification:
            payload["id"] = self.counter
        if params is not None:
            payload["params"] = params
        headers = {"Authorization": "Bearer " + token(), "Accept": "application/json, text/event-stream"}
        if self.protocol:
            headers["MCP-Protocol-Version"] = self.protocol
        data, _ = request(BOARD, "/mcp", data=payload, headers=headers, timeout=timeout)
        if notification:
            return None
        response = json.loads(data)
        if "error" in response:
            raise ServiceError(f"MCP {method} returned an error")
        return response["result"]

    def call(self, name, args=None, *, timeout=40):
        result = self.rpc("tools/call", {"name": name, "arguments": args or {}}, timeout=timeout)
        if result.get("isError"):
            raise ServiceError(f"MCP tool {name} failed")
        if "structuredContent" in result:
            return result["structuredContent"]
        raise ServiceError(f"MCP tool {name} returned no structured result")


def artifact_info(id_):
    if type(id_) is not int or id_ <= 0:
        raise ServiceError("Invalid artifact ID")
    data, _ = board_rest(f"/artifacts/{id_}")
    return json.loads(data)


def download_artifact(id_, allowed):
    info = artifact_info(id_)
    mime = info["mime"].split(";")[0]
    if mime not in allowed and not any(mime.startswith(x) for x in allowed if x.endswith("/")):
        raise ServiceError("Unsupported artifact media type")
    if info["size"] > MAX_ARTIFACT_BYTES:
        raise ServiceError("Artifact exceeds 16 MiB media input limit")
    data, _ = board_rest(f"/artifacts/{id_}/download", max_bytes=MAX_ARTIFACT_BYTES)
    return data, mime, info


def upload_artifact(data, filename, mime):
    if not data or len(data) > 32 * 1024 * 1024:
        raise ServiceError("Generated artifact is empty or exceeds 32 MiB")
    query = urllib.parse.urlencode({"filename": filename})
    result, _ = board_rest("/artifacts?" + query, data=data,
                          headers={"Content-Type": mime}, timeout=90, max_bytes=65536)
    return json.loads(result)["id"]
