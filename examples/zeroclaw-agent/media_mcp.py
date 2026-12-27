"""Small stdio MCP server for private, read-only media analysis tools."""
import json
import sys
from media import transcribe_audio, inspect_images, capabilities

TOOLS = [
    {"name": "transcribe_audio", "description": "Transcribe an authenticated audio artifact from Adunanza, in its original language, up to 75 seconds.",
     "inputSchema": {"type": "object", "properties": {"artifact_id": {"type": "integer", "minimum": 1}}, "required": ["artifact_id"], "additionalProperties": False}},
    {"name": "inspect_image", "description": "Use the configured vision model to understand photographs, diagrams, objects or compare up to two authenticated Adunanza image artifacts in the supplied order. Ask a specific visual question.",
     "inputSchema": {"type": "object", "properties": {"artifact_ids": {"type": "array", "items": {"type": "integer", "minimum": 1}, "minItems": 1, "maxItems": 2}, "question": {"type": "string"}}, "required": ["artifact_ids"], "additionalProperties": False}},
    {"name": "extract_image_text", "description": "Use the configured OCR model for text extraction from one authenticated image of a document, screenshot or label.",
     "inputSchema": {"type": "object", "properties": {"artifact_id": {"type": "integer", "minimum": 1}, "question": {"type": "string"}}, "required": ["artifact_id"], "additionalProperties": False}},
]


enabled = capabilities()
TOOL_CAPABILITY = {"transcribe_audio": "transcription", "inspect_image": "vision", "extract_image_text": "ocr"}
TOOLS = [tool for tool in TOOLS if enabled[TOOL_CAPABILITY[tool["name"]]]]


def tool_call(params):
    arguments = params.get("arguments") or {}
    name = params.get("name")
    if name == "transcribe_audio" and set(arguments) == {"artifact_id"}:
        result = transcribe_audio(arguments["artifact_id"])
    elif name == "inspect_image" and "artifact_ids" in arguments and set(arguments) <= {"artifact_ids", "question"}:
        result = inspect_images(arguments["artifact_ids"], arguments.get("question", "Describe relevant visual content and indicate uncertainty."))
    elif name == "extract_image_text" and "artifact_id" in arguments and set(arguments) <= {"artifact_id", "question"}:
        result = inspect_images([arguments["artifact_id"]], arguments.get("question", "Extract visible text accurately."), ocr=True)
    else:
        raise ValueError("Unsupported media tool or arguments")
    return {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}]}


for line in sys.stdin:
    try:
        message = json.loads(line)
        if "id" not in message:
            continue
        method = message.get("method")
        params = message.get("params") or {}
        if method == "initialize":
            result = {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                      "serverInfo": {"name": "participant-media", "version": "1.0"}}
        elif method == "tools/list":
            result = {"tools": TOOLS}
        elif method == "ping":
            result = {}
        elif method == "tools/call":
            try:
                result = tool_call(params)
            except Exception:
                result = {"isError": True, "content": [{"type": "text", "text": "Media analysis failed or is unavailable; do not invent its result."}]}
        else:
            print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "error": {"code": -32601, "message": "Method not found"}}), flush=True)
            continue
        print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}, ensure_ascii=False), flush=True)
    except (ValueError, KeyError, TypeError):
        continue
