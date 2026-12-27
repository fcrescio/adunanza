"""Minimal direct MCP client using Python's standard HTTP library.

Set ADUNANZA_TOKEN and optionally ADUNANZA_URL. The MCP endpoint is built into
Adunanza; this script does not proxy or translate REST calls.
"""
import json
import os
import sys
import urllib.request


class MCPClient:
    def __init__(self, base_url, token):
        self.url = base_url.rstrip("/") + "/mcp"
        self.token = token
        self.request_id = 0
        self.protocol = None
        result = self.request("initialize", {
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": {"name": "adunanza-python-example", "version": "1.0.0"},
        })
        self.protocol = result["protocolVersion"]
        self.request("notifications/initialized", notification=True)

    def request(self, method, params=None, notification=False):
        message = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        if not notification:
            self.request_id += 1
            message["id"] = self.request_id
        headers = {
            "Authorization": "Bearer " + self.token,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if self.protocol:
            headers["MCP-Protocol-Version"] = self.protocol
        request = urllib.request.Request(self.url, json.dumps(message).encode(), headers)
        with urllib.request.urlopen(request, timeout=40) as response:
            if notification:
                return None
            result = json.load(response)
        if "error" in result:
            raise RuntimeError(result["error"]["message"])
        return result["result"]

    def call(self, tool, arguments=None):
        result = self.request("tools/call", {"name": tool, "arguments": arguments or {}})
        if result.get("isError"):
            raise RuntimeError(result.get("content", [{}])[0].get("text", "Tool failed"))
        return result


if __name__ == "__main__":
    client = MCPClient(os.environ.get("ADUNANZA_URL", "http://localhost:8080"), os.environ["ADUNANZA_TOKEN"])
    if len(sys.argv) == 1 or sys.argv[1] == "tools":
        result = client.request("tools/list")
    else:
        result = client.call(sys.argv[1], json.loads(sys.argv[2]) if len(sys.argv) > 2 else {})
    print(json.dumps(result, indent=2))
