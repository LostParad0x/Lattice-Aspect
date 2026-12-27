"""Regression tests for the Agentic OS patch series on the headless worker (local only, not upstream).

Each test loads the real backend functions from dashboard/plugin_api.py with stub globals, the same way
test_plugin_api.py does, so no Codex binary, network or credential is involved.
"""
from __future__ import annotations

import importlib.util
import os
import re
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tests"))
from test_plugin_api import PLUGIN_API, load_unit  # noqa: E402

HEADLESS = "TALK_DESKTOP_HEADLESS_CLIENT_ONLY"


CODEX_0180 = """apps                     stable             true
shell_tool               stable             true
multi_agent              deprecated         true
plugins                  stable             true
browser_use              stable             true
computer_use             stable             true
view_image               stable             true
"""


def headless_off(listing, code=0):
    """_cl_headless_off against a Codex whose `features list` prints `listing` (an exception is raised instead)."""
    asked = []

    def run(argv, **kw):
        asked.append(argv)
        if isinstance(listing, BaseException):
            raise listing
        return SimpleNamespace(returncode=code, stdout=listing)

    ns = load_unit(PLUGIN_API, "_cl_headless_off")
    ns["_HEADLESS_OFF"] = headless_off_names()
    ns["subprocess"] = SimpleNamespace(DEVNULL=-2, run=run)
    args = ns["_cl_headless_off"]("C:/codex/codex.exe", {})
    assert asked == [["C:/codex/codex.exe", "features", "list"]]
    assert args[::2] == ["-c"] * (len(args) // 2)
    return args[1::2]


def headless_off_names():
    import ast
    tree = ast.parse(PLUGIN_API.read_text(encoding="utf-8"))
    return next(ast.literal_eval(n.value) for n in tree.body if isinstance(n, ast.Assign) and n.targets[0].id == "_HEADLESS_OFF")


def ensure_ns(config_read, monkeypatch):
    """_cl_ensure plus the real _cl_spawn, with a fake Popen that records every command line."""
    ns = load_unit(PLUGIN_API, "_cl_ensure")
    spawn = load_unit(PLUGIN_API, "_cl_spawn")
    captured, stopped = [], []
    proc = SimpleNamespace(poll=lambda: None)

    def request(method, params, timeout=30):
        return config_read if method == "config/read" else None

    shared = dict(
        _CL={"proc": None, "notifs": [], "thread_id": None},
        os=os, Path=Path, re=re,
        subprocess=SimpleNamespace(PIPE=-1, DEVNULL=-2, Popen=lambda argv, **kw: (captured.append((argv, kw)) or proc)),
        threading=SimpleNamespace(Thread=lambda **kw: SimpleNamespace(start=lambda: None)),
        _cl_reader=lambda *a: None,
        _cl_request=request,
        _cl_headless_off=lambda binary, env: ["-c", "features.shell_tool=false"],
    )
    ns.update(shared, _codex_binary=lambda: "C:/codex/codex.exe", _cl_spawn=spawn["_cl_spawn"],
              _headless=lambda: os.environ.get(HEADLESS) == "1",
              _cl_stop_proc=lambda: stopped.append(True))
    spawn.update(shared)
    monkeypatch.setenv(HEADLESS, "1")
    return ns, captured, stopped


def test_headless_relaunches_app_server_with_every_configured_mcp_server_disabled(monkeypatch):
    names = ["3dsmax", "blender", "fusion_360", "home_assistant", "maya", "node_repl", "openaiDeveloperDocs", "pixellab"]
    ns, captured, stopped = ensure_ns({"config": {"mcp_servers": {n: {"command": "x"} for n in names}}}, monkeypatch)
    ns["_cl_ensure"]()
    assert len(captured) == 2, "probe launch, then the launch with MCP servers disabled"
    assert stopped, "the probe app-server is stopped before relaunching"
    argv = captured[1][0]
    for n in names:
        assert f"mcp_servers.{n}.enabled=false" in argv
    assert "features.shell_tool=false" in argv
    assert ns["_CL"]["mcp_off"] == sorted(names)


def test_headless_switches_follow_the_features_codex_lists():
    everything = [f"features.{n}=false" for n in ("apps", "shell_tool", "multi_agent", "plugins", "browser_use", "computer_use", "view_image")]
    assert headless_off(CODEX_0180) == everything, "0.180.0 refuses tools.view_image and ends"
    older = CODEX_0180.replace("view_image               stable             true\n", "")
    assert headless_off(older) == [*everything[:-1], "tools.view_image=false"], "before it was a feature"
    dropped = CODEX_0180.replace("multi_agent              deprecated         true\n", "")
    assert headless_off(dropped) == [a for a in everything if "multi_agent" not in a], "a dropped feature is not sent"


@pytest.mark.parametrize("listing,code", [("", 0), ("error: unknown command", 0), (CODEX_0180, 2), (OSError("no"), 0), (TimeoutError("slow"), 0)])
def test_an_unreadable_feature_list_still_sends_every_switch(listing, code):
    assert len(headless_off(listing, code)) == len(headless_off_names())


def test_a_codex_that_ended_is_reported_at_once_not_after_the_timeout():
    import time
    ns = load_unit(PLUGIN_API, "_cl_request")

    class CodexStopped(RuntimeError):
        pass

    ns.update(_CL={"seq": 0, "notifs": [], "proc": SimpleNamespace(poll=lambda: 1)}, _cl_send=lambda obj: None, CodexStopped=CodexStopped)
    t0 = time.time()
    with pytest.raises(CodexStopped, match="exit code 1"):
        ns["_cl_request"]("initialize", {}, timeout=25)
    assert time.time() - t0 < 5
    # what it said before it ended still counts
    ns["_cl_send"] = lambda obj: ns["_CL"]["notifs"].append({"id": obj["id"], "result": "last words"})
    assert ns["_cl_request"]("initialize", {}, timeout=25) == "last words"


def test_headless_without_mcp_servers_launches_once(monkeypatch):
    ns, captured, _ = ensure_ns({"config": {}}, monkeypatch)
    ns["_cl_ensure"]()
    assert len(captured) == 1
    assert ns["_CL"]["mcp_off"] == []


def test_unsafe_mcp_server_name_refuses_the_session(monkeypatch):
    ns, captured, stopped = ensure_ns({"config": {"mcp_servers": {"bad name; rm": {}}}}, monkeypatch)
    with pytest.raises(RuntimeError, match="cannot be disabled safely"):
        ns["_cl_ensure"]()
    assert stopped


def test_desktop_mode_is_unchanged(monkeypatch):
    ns, captured, _ = ensure_ns({"config": {"mcp_servers": {"maya": {}}}}, monkeypatch)
    monkeypatch.delenv(HEADLESS)
    ns["_cl_ensure"]()
    assert len(captured) == 1
    assert not any(a.startswith("mcp_servers.") for a in captured[0][0])


def test_child_env_has_no_api_keys_and_a_windows_safe_path(monkeypatch, tmp_path):
    ns, captured, _ = ensure_ns({"config": {}}, monkeypatch)
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-not-real")
    monkeypatch.setenv("CODEX_API_KEY", "sk-test-not-real")
    monkeypatch.setenv("PATH", "first-entry")
    monkeypatch.setattr(Path, "home", staticmethod(lambda: tmp_path))
    ns["_cl_ensure"]()
    env = captured[0][1]["env"]
    assert "OPENAI_API_KEY" not in env and "CODEX_API_KEY" not in env
    assert env["PATH"] == "first-entry", "no ':' prefix and no missing ~/.npm-global/bin entry"
    (tmp_path / ".npm-global" / "bin").mkdir(parents=True)
    ns["_CL"]["proc"] = None
    ns["_cl_ensure"]()
    assert captured[1][1]["env"]["PATH"] == os.pathsep.join([str(tmp_path / ".npm-global" / "bin"), "first-entry"])


def thread_ns(mcp_off, monkeypatch):
    ns = load_unit(PLUGIN_API, "_cl_thread_ensure")
    sent, verified = [], []
    ns.update(_CL={"thread_id": None, "mcp_off": mcp_off}, _agent_model=lambda: None, os=os, Path=Path,
              _cl_request=lambda method, body, timeout: (sent.append(body) or {"thread": {"id": "tid-1"}}),
              _cl_verify_mcp_disabled=lambda tid: verified.append(tid) or len(mcp_off))
    monkeypatch.setenv(HEADLESS, "1")
    return ns, sent, verified


def test_thread_start_disables_mcp_servers_lowers_effort_and_verifies(monkeypatch):
    ns, sent, verified = thread_ns(["maya", "node_repl"], monkeypatch)
    assert ns["_cl_thread_ensure"]("en") == "tid-1"
    cfg = sent[0]["config"]
    assert cfg["mcp_servers.maya.enabled"] is False and cfg["mcp_servers.node_repl.enabled"] is False
    assert cfg["model_reasoning_effort"] == "low"
    assert sent[0]["approvalPolicy"] == "untrusted" and sent[0]["ephemeral"] is True
    assert verified == ["tid-1"]


def verify_ns(pages, mcp_off):
    ns = load_unit(PLUGIN_API, "_cl_verify_mcp_disabled")
    asked = []

    def request(method, params, timeout=20):
        asked.append((method, params))
        return pages[len(asked) - 1]

    ns.update(_CL={"mcp_off": mcp_off}, _cl_request=request)
    return ns, asked


def test_verify_accepts_only_disabled_servers_with_no_tools():
    ns, asked = verify_ns([{"data": [{"name": "maya", "runtimeStatus": "disabled", "tools": []}], "nextCursor": "c2"},
                           {"data": [{"name": "node_repl", "runtimeStatus": "disabled"}], "nextCursor": None}],
                          ["maya", "node_repl"])
    assert ns["_cl_verify_mcp_disabled"]("tid-1") == 2
    assert asked[0] == ("mcpServerStatus/list", {"threadId": "tid-1", "detail": "toolsAndAuthOnly"})
    assert asked[1][1]["cursor"] == "c2"


@pytest.mark.parametrize("server", [
    {"name": "maya", "runtimeStatus": "connected"},
    {"name": "maya", "runtimeStatus": "starting"},
    {"name": "maya", "runtimeStatus": "notStarted"},
    {"name": "maya", "runtimeStatus": "disabled", "tools": [{"name": "exec"}]},
])
def test_verify_refuses_any_server_that_could_run(server):
    ns, _ = verify_ns([{"data": [server], "nextCursor": None}], ["maya"])
    with pytest.raises(RuntimeError, match="not disabled"):
        ns["_cl_verify_mcp_disabled"]("tid-1")


def test_verify_refuses_when_a_configured_server_is_not_reported():
    ns, _ = verify_ns([{"data": [], "nextCursor": None}], ["maya"])
    with pytest.raises(RuntimeError, match="not disabled"):
        ns["_cl_verify_mcp_disabled"]("tid-1")


def decline_ns():
    ns = load_unit(PLUGIN_API, "_cl_decline")
    sent = []
    ns.update(_CL={}, _cl_send=sent.append,
              _DECLINE_REQUESTS=frozenset({"item/commandExecution/requestApproval", "item/fileChange/requestApproval",
                                           "item/permissions/requestApproval"}))
    return ns, sent


@pytest.mark.parametrize("method", ["item/commandExecution/requestApproval", "item/fileChange/requestApproval",
                                    "item/permissions/requestApproval"])
def test_approval_requests_are_declined(method):
    ns, sent = decline_ns()
    ns["_cl_decline"]({"id": 7, "method": method, "params": {}})
    assert sent == [{"jsonrpc": "2.0", "id": 7, "result": {"decision": "decline"}}]


@pytest.mark.parametrize("method", ["item/tool/call", "item/tool/requestUserInput", "openai/form"])
def test_other_server_requests_are_refused(method):
    ns, sent = decline_ns()
    ns["_cl_decline"]({"id": 8, "method": method, "params": {}})
    assert sent[0]["id"] == 8 and sent[0]["error"]["code"] == -32601


def test_reader_answers_requests_in_headless_mode_and_buffers_the_rest(monkeypatch):
    ns = load_unit(PLUGIN_API, "_cl_reader")
    declined = []
    audited = []
    ns.update(_CL={"notifs": []}, json=__import__("json"), _headless=lambda: True, _cl_decline=declined.append,
              _cl_audit=audited.append)
    lines = ['{"id": 3, "method": "item/tool/call", "params": {}}\n', '{"method": "thread/realtime/sdp", "params": {}}\n']
    ns["_cl_reader"](SimpleNamespace(stdout=lines))
    assert [m["id"] for m in declined] == [3]
    assert ns["_CL"]["notifs"] == [{"method": "thread/realtime/sdp", "params": {}}]
    assert [m["method"] for m in audited] == ["thread/realtime/sdp"]


def test_audit_counts_started_items_by_type_and_mcp_notices_by_method():
    # patch 0011: counts only, so a live call can show the hidden thread ran no tools
    ns = load_unit(PLUGIN_API, "_cl_audit")
    ns.update(_CL={})
    for msg in [{"method": "item/started", "params": {"item": {"type": "agentMessage", "text": "hi"}}},
                {"method": "item/started", "params": {"item": {"type": "mcpToolCall"}}},
                {"method": "item/started", "params": {"item": {"type": "agentMessage"}}},
                {"method": "mcpServer/startupStatus/updated", "params": {}},
                {"method": "thread/realtime/sdp", "params": {}}]:
        ns["_cl_audit"](msg)
    assert ns["_CL"] == {"items": {"agentMessage": 2, "mcpToolCall": 1}, "mcp_methods": {"mcpServer/startupStatus/updated": 1}}


def test_codex_binary_override(monkeypatch, tmp_path):
    ns = load_unit_named("_codex_binary", index=-1)
    exe = tmp_path / "codex.exe"
    exe.write_bytes(b"")
    ns.update(os=os, Path=Path, shutil=SimpleNamespace(which=lambda n: "C:/elsewhere/codex.cmd"), subprocess=None)
    monkeypatch.setenv("TALK_CODEX_BINARY", str(exe))
    assert ns["_codex_binary"]() == str(exe)
    monkeypatch.setenv("TALK_CODEX_BINARY", str(tmp_path / "missing.exe"))
    assert ns["_codex_binary"]() is None, "a configured but missing binary never falls back to PATH"


def load_unit_named(name: str, index: int) -> dict:
    """plugin_api.py defines _codex_binary twice (the later one wins at import); load the chosen definition."""
    import ast
    tree = ast.parse(PLUGIN_API.read_text(encoding="utf-8"))
    nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name]
    unit = ast.Module(body=[nodes[index]], type_ignores=[])
    ast.fix_missing_locations(unit)
    ns: dict = {}
    exec(compile(unit, str(PLUGIN_API), "exec"), ns)
    return ns


def load_headless():
    spec = importlib.util.spec_from_file_location("headless_under_test", ROOT / "dashboard" / "headless_stdio.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_failed_start_after_realtime_start_stops_the_tracked_thread():
    headless = load_headless()
    stops = []
    cl = {"thread_id": None}

    def start(profile, voice, offer, language):
        cl["thread_id"] = "voice-thread-9"  # Codex accepted thread/realtime/start, then the SDP wait timed out
        raise TimeoutError("codex live: sin SDP de respuesta")

    backend = SimpleNamespace(
        _talk_settings=lambda: {"delegation": "client"}, _profile_home=lambda p: None,
        _codexlive_start=start, _codexlive_stop=stops.append, _CL=cl,
    )
    bridge = headless.HeadlessSessions(backend)
    with pytest.raises(TimeoutError):
        bridge.dispatch("plugin/realtime/start", {"model": "gpt-live-1-codex", "offer": "v=0"})
    assert stops == ["voice-thread-9"]
    assert bridge.status()["active"] is False


@pytest.mark.parametrize("exc,code", [
    (RuntimeError("upstream 401: token_revoked"), "auth"),
    (RuntimeError("LIVE_SIN_QUOTA: el plan ChatGPT llegó a su límite"), "quota"),
    (RuntimeError("codex live: an MCP server is not disabled for the voice thread; refusing"), "isolation"),
    (RuntimeError("codex no encontrado (PATH del servicio sin ~/.npm-global/bin)"), "codex_missing"),
    (TimeoutError("codex live: sin SDP de respuesta"), "timeout"),
    (type("CodexStopped", (RuntimeError,), {})("codex app-server: initialize, exit code 1"), "codex_stopped"),
    (RuntimeError("something else"), "backend"),
])
def test_errors_carry_a_fixed_category_and_never_the_backend_text(exc, code):
    import io, json as _json
    headless = load_headless()
    backend = SimpleNamespace(_talk_settings=lambda: {"delegation": "client"}, _profile_home=lambda p: None,
                              _codexlive_start=lambda *a: (_ for _ in ()).throw(exc), _codexlive_stop=lambda t: None, _CL={})
    out = io.StringIO()
    line = _json.dumps({"id": 1, "method": "plugin/realtime/start", "params": {"model": "gpt-live-1-codex", "offer": "v=0"}})
    headless.serve(backend, [line + "\n"], out)
    reply = _json.loads(out.getvalue().splitlines()[0])
    assert reply["error"]["code"] == code
    assert str(exc) not in out.getvalue()


def test_headless_instructions_replace_the_host_persona():
    headless = load_headless()
    calls = []
    backend = SimpleNamespace(_talk_settings=lambda: {"delegation": "client"}, _profile_home=lambda p: None,
                              _codexlive_start=lambda *a: calls.append(a) or {"answer": "v=0", "threadId": "t1", "version": "v3", "handoff": "client"},
                              _codexlive_stop=lambda t: None, _CL={})
    bridge = headless.HeadlessSessions(backend)
    bridge.dispatch("plugin/realtime/start", {"model": "gpt-live-1-codex", "offer": "v=0", "instructions": "You are the voice of Agentic OS."})
    assert calls[-1][-1] == "You are the voice of Agentic OS."
    with pytest.raises(headless.ProtocolError):
        headless.HeadlessSessions(backend).dispatch("plugin/realtime/start", {"model": "gpt-live-1-codex", "offer": "v=0", "instructions": "x" * 16001})


def test_codexlive_start_uses_supplied_instructions_as_the_prompt():
    from test_plugin_api import _start_ns
    ns, sent = _start_ns("client", [])
    ns["_language_directive"] = lambda lang: " [lang]"
    ns["_codexlive_persona"] = lambda p, lang: "HOST PERSONA"
    ns["_codexlive_start"](None, "cove", "v=0", "en", "You are the voice of Agentic OS.")
    assert sent[0]["prompt"] == "You are the voice of Agentic OS. [lang]"
