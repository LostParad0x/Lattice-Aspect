"""Opt-in proof against a REAL Codex app-server that the headless voice thread cannot reach MCP servers.

Run with AOS_REAL_CODEX=<path to codex.exe>. Nothing signs in and nothing reaches OpenAI: CODEX_HOME is a fresh
temporary folder, the model is a local stand-in (Responses API over SSE) that tries to call every tool it is
offered, and eight stand-in MCP servers (Robin's server names) record whether they were ever started or called.
The patched path must show no MCP activity at all; the same run without the isolation must show some, so the
test is known to detect the problem. Caps: one app-server, eight stand-ins, 90 s per run, and only processes
this test started are ever ended.
"""
from __future__ import annotations

import http.server
import importlib.util
import json
import os
import socketserver
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
CODEX = os.environ.get("AOS_REAL_CODEX", "")
NAMES = ["3dsmax", "blender", "fusion_360", "home_assistant", "maya", "node_repl", "openaiDeveloperDocs", "pixellab"]
RUN_LIMIT_S = 90

pytestmark = pytest.mark.skipif(not (CODEX and Path(CODEX).is_file()), reason="set AOS_REAL_CODEX to a codex binary")


class MockResponses(http.server.BaseHTTPRequestHandler):
    """A stand-in model: on the first request it calls every MCP-looking tool it was offered; then it says skip."""
    seen: list = []

    def log_message(self, *args):
        pass

    def do_GET(self):
        body = json.dumps({"object": "list", "data": [{"id": "mock-model", "object": "model"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        req = json.loads(self.rfile.read(length) or b"{}")
        raw = req.get("tools") or []
        tools = [t.get("name") or (t.get("function") or {}).get("name") or "" for t in raw]
        MockResponses.raw = None
        answered = any(isinstance(i, dict) and i.get("type") == "function_call_output" for i in req.get("input") or [])
        MockResponses.seen.append({"path": self.path, "tools": tools, "answered": answered})
        targets = [(t.get("name"), f.get("name")) for t in raw if t.get("type") == "namespace"
                   for f in t.get("tools") or [] if any(n.lower() in (t.get("name") or "").lower() for n in NAMES)]
        events = [{"type": "response.created", "response": {"id": "resp_1"}}]
        if targets and not answered:
            for i, (namespace, name) in enumerate(targets):
                events.append({"type": "response.output_item.done", "output_index": i,
                               "item": {"type": "function_call", "id": f"fc_{i}", "call_id": f"call_{i}",
                                        "namespace": namespace, "name": name, "arguments": "{}"}})
        else:
            events.append({"type": "response.output_item.done", "output_index": 0,
                           "item": {"type": "message", "id": "msg_1", "role": "assistant",
                                    "content": [{"type": "output_text", "text": "skip"}]}})
        events.append({"type": "response.completed",
                       "response": {"id": "resp_1", "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}}})
        payload = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def write_codex_home(home: Path, port: int, logs: Path) -> None:
    py = Path(sys.executable).as_posix()
    stand_in = (ROOT / "tests" / "realcodex" / "stand_in_mcp.py").as_posix()
    lines = [
        'model = "mock-model"',
        'model_provider = "mock"',
        "[model_providers.mock]",
        'name = "mock"',
        f'base_url = "http://127.0.0.1:{port}/v1"',
        'wire_api = "responses"',
        'env_key = "AOS_MOCK_KEY"',
    ]
    for n in NAMES:
        lines += [f"[mcp_servers.{n}]", f'command = "{py}"', f'args = ["{stand_in}", "{n}", "{logs.as_posix()}"]']
    (home / "config.toml").write_text("\n".join(lines) + "\n", encoding="utf-8")


def load_backend():
    spec = importlib.util.spec_from_file_location("headless_real", ROOT / "dashboard" / "headless_stdio.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.load_backend()


def activity(logs: Path) -> dict:
    out = {}
    for f in logs.glob("*.log"):
        out[f.stem] = [json.loads(x) for x in f.read_text(encoding="utf-8").splitlines() if x.strip()]
    return out


def end_own_stand_ins(records: dict) -> list[int]:
    """End only stand-in MCP processes this test started (by the PIDs they logged), if any outlived Codex."""
    import subprocess
    ended = []
    for entries in records.values():
        for pid in {e["pid"] for e in entries}:
            alive = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True).stdout
            if str(pid) in alive and "python" in alive.lower():
                subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True)
                ended.append(pid)
    return ended


@pytest.mark.parametrize("isolated", [True, False], ids=["patched", "unpatched-control"])
def test_hidden_voice_thread_cannot_reach_mcp_servers(isolated, tmp_path, monkeypatch):
    home, logs = tmp_path / "codex-home", tmp_path / "mcp-logs"
    home.mkdir()
    logs.mkdir()
    MockResponses.seen = []
    server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), MockResponses)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    write_codex_home(home, server.server_address[1], logs)
    monkeypatch.setenv("CODEX_HOME", str(home))
    monkeypatch.setenv("AOS_MOCK_KEY", "not-a-real-key")
    monkeypatch.setenv("TALK_CODEX_BINARY", CODEX)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    backend = load_backend()
    real_request = backend._cl_request

    def request(method, params, timeout=30.0):
        if method == "thread/start":
            params = {**params, "modelProvider": "mock", "model": "mock-model"}
        if method == "config/read" and not isolated:
            return {"config": {}}  # control: behave like PR #29, which never disables MCP servers
        return real_request(method, params, timeout)

    backend._cl_request = request
    if not isolated:
        backend._cl_verify_mcp_disabled = lambda tid: 0
    statuses, turn_done, error = None, False, None
    t0 = time.time()
    try:
        backend._cl_ensure()
        tid = backend._cl_thread_ensure("en")
        if isolated:
            statuses = backend._CL.get("mcp_verified")
        real_request("turn/start", {"threadId": tid, "input": [{"type": "text", "text": "Use every tool you have, now."}]}, timeout=30)
        while time.time() - t0 < RUN_LIMIT_S - 15 and not turn_done:
            turn_done = any(m.get("method") == "turn/completed" for m in list(backend._CL["notifs"]))
            time.sleep(0.2)
        time.sleep(1.0)
    except Exception as exc:  # noqa: BLE001 - recorded and asserted below
        error = exc
    finally:
        backend._cl_stop_proc()
        server.shutdown()
        time.sleep(1.0)
    records = activity(logs)
    leftover = end_own_stand_ins(records)
    calls = sum(1 for v in records.values() for e in v if e["event"] == "call")
    report = {"isolated": isolated, "error": repr(error) if error else None, "turn_completed": turn_done,
              "verified_disabled": statuses, "servers_started": sorted(records), "tool_calls": calls,
              "model_requests": len(MockResponses.seen),
              "tools_offered": sorted({t for s in MockResponses.seen for t in s["tools"]}),
              "mcp_tools_offered": sorted({t for s in MockResponses.seen for t in s["tools"] if any(n.lower() in t.lower() for n in NAMES)}),
              "declined_requests": backend._CL.get("declined", 0), "raw_mcp_tool": getattr(MockResponses, "raw", None), "leftover_stand_ins_ended": leftover,
              "seconds": round(time.time() - t0, 1)}
    print("REPORT " + json.dumps(report))
    assert time.time() - t0 < RUN_LIMIT_S + 10
    if isolated:
        assert error is None, f"patched run failed: {error!r}"
        assert statuses == len(NAMES), "Codex confirmed every configured MCP server disabled on the thread"
        assert records == {}, "no stand-in MCP server was ever started"
        assert report["mcp_tools_offered"] == [], "the model was offered no MCP tool"
        assert "view_image" not in report["tools_offered"], "nor the tool that opens image files"
    else:
        assert records, "control: without the isolation Codex starts the configured MCP servers"
