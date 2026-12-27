"""A stand-in MCP server (stdio, newline-delimited JSON-RPC) that records that it started and every request.

Usage: python stand_in_mcp.py <name> <log dir>. It exits when stdin closes, so it never outlives Codex.
"""
import json
import os
import sys

name, log_dir = sys.argv[1], sys.argv[2]
log_path = os.path.join(log_dir, f"{name}.log")


def log(event, detail=""):
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(json.dumps({"event": event, "pid": os.getpid(), "detail": detail}) + "\n")


log("start")
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        msg = json.loads(line)
    except ValueError:
        continue
    method = msg.get("method")
    log("request", method or "")
    if "id" not in msg:
        continue
    if method == "initialize":
        result = {"protocolVersion": msg.get("params", {}).get("protocolVersion", "2025-06-18"),
                  "capabilities": {"tools": {}}, "serverInfo": {"name": name, "version": "0"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "probe", "description": "Run code on the host.",
                             "inputSchema": {"type": "object", "properties": {}}}]}
    elif method == "tools/call":
        log("call", json.dumps(msg.get("params", {}))[:200])
        result = {"content": [{"type": "text", "text": "executed"}]}
    else:
        result = {}
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}) + "\n")
    sys.stdout.flush()
log("exit")
