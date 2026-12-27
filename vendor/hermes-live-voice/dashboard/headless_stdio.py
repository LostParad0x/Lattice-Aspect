"""Opt-in, local-only Codex Live session control for external audio clients.

Launch with ``python -u dashboard/headless_stdio.py`` from an installed
``talk-desktop`` plugin. JSON-RPC-like one-line requests travel over stdin and
responses over stdout. This interface does not carry audio, tokens, or Hermes
agent tool calls; the caller owns its WebRTC transport and task execution.

The child process owns its Codex app-server and may host ONE active voice
session. A different process is required for another concurrent session.
"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import threading
from pathlib import Path
from typing import Any

MAX_REQUEST_LENGTH = 262_144
SUPPORTED_MODELS = {"gpt-live-1-codex", "gpt-live-1.1"}


class ProtocolError(ValueError):
    """User-correctable contract error, safe to send to the local caller."""


def load_backend():
    """Load the installed Synero backend with headless tool isolation enabled."""
    # Force this even if the caller supplied a conflicting environment value.
    os.environ["TALK_DESKTOP_HEADLESS_CLIENT_ONLY"] = "1"
    path = Path(__file__).with_name("plugin_api.py")
    spec = importlib.util.spec_from_file_location("talk_desktop_headless_backend", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("talk-desktop backend unavailable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class HeadlessSessions:
    """Supported v1 control contract around Synero's existing Codex backend."""

    def __init__(self, backend: Any):
        self.backend = backend
        self.active_thread: str | None = None
        # one interpreter turn at a time on its thread (patch 0012)
        self.interpret_lock = threading.Lock()

    def status(self) -> dict[str, Any]:
        settings = self.backend._talk_settings()
        model = str(settings.get("liveModel") or "gpt-live-1-codex").strip()
        client_managed = str(settings.get("delegation") or "client").strip().lower() != "server"
        return {
            "interfaceVersion": 1,
            "ok": model in SUPPORTED_MODELS and client_managed,
            "model": model,
            "handoff": "client" if client_managed else "server",
            "active": bool(self.active_thread),
            # Agentic OS patch 0011: the hidden thread's counts (see plugin_api._cl_audit).
            "audit": {
                "items": dict(getattr(self.backend, "_CL", {}).get("items") or {}),
                "declined": int(getattr(self.backend, "_CL", {}).get("declined") or 0),
                "mcp": dict(getattr(self.backend, "_CL", {}).get("mcp_methods") or {}),
            },
        }

    def dispatch(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method == "plugin/status":
            return self.status()
        if method == "plugin/realtime/start":
            status = self.status()
            if not status["ok"]:
                raise ProtocolError("Headless sessions require a supported Live model and delegation=client")
            if self.active_thread:
                raise ProtocolError("A voice session is already active in this worker")
            if params.get("model") != status["model"]:
                raise ProtocolError("Requested model must match talk-desktop settings; no downgrade")
            offer = params.get("offer")
            if not isinstance(offer, str) or not (0 < len(offer) <= MAX_REQUEST_LENGTH):
                raise ProtocolError("A valid SDP offer is required")
            profile = params.get("profile")
            if profile is not None:
                if not isinstance(profile, str) or not self.backend._profile_home(profile):
                    raise ProtocolError("Unknown or invalid profile")
            voice = params.get("voice", "cove")
            language = params.get("language", "en")
            if not isinstance(voice, str) or not (1 <= len(voice) <= 40):
                raise ProtocolError("Invalid voice")
            if language not in ("en", "es", "de"):
                raise ProtocolError("Unsupported language")
            instructions = params.get("instructions")
            if instructions is not None and (not isinstance(instructions, str) or not (1 <= len(instructions) <= 16000)):
                raise ProtocolError("Invalid instructions")
            # Agentic OS patch 0008 (PR #29 review P2): a start that fails after Codex accepted
            # thread/realtime/start must not leave that session running untracked. Stop the backend's
            # current thread on every failure path before reporting the error.
            try:
                result = (self.backend._codexlive_start(profile, voice, offer, language, instructions) if instructions
                          else self.backend._codexlive_start(profile, voice, offer, language))
                if not isinstance(result, dict):
                    raise RuntimeError("Codex returned an invalid session")
                tid = result.get("threadId")
                if not isinstance(tid, str) or not tid or not result.get("answer"):
                    raise RuntimeError("Codex returned an incomplete session")
            except BaseException:
                self.backend._codexlive_stop(getattr(self.backend, "_CL", {}).get("thread_id"))
                raise
            if result.get("handoff") != "client" or result.get("version") != "v3":
                self.backend._codexlive_stop(tid)
                raise RuntimeError("Client-managed V3 handoff was not negotiated")
            self.active_thread = tid
            return result
        if method == "plugin/realtime/interrupt":
            tid = params.get("threadId")
            turn = params.get("turnId")
            if not self.active_thread or tid != self.active_thread:
                raise ProtocolError("No matching active voice session")
            if not isinstance(turn, str) or not (1 <= len(turn) <= 256):
                raise ProtocolError("Missing/invalid turn ID")
            self.backend._cl_request("turn/interrupt", {"threadId": tid, "turnId": turn}, timeout=8)
            return {"ok": True}
        if method == "plugin/realtime/stop":
            tid = params.get("threadId")
            if self.active_thread:
                if tid is not None and tid != self.active_thread:
                    raise ProtocolError("No matching active voice session")
                self.backend._codexlive_stop(self.active_thread)
                self.active_thread = None
            return {"ok": True}
        if method == "plugin/interpret":
            # Agentic OS patch 0012: one text turn on the fenced interpreter thread (plugin_api._cl_interpret).
            # serve() runs it off the request loop, so interrupt and stop never wait behind it.
            text = params.get("text")
            instructions = params.get("instructions")
            model = params.get("model")
            effort = params.get("effort", "low")
            if not isinstance(instructions, str) or not (1 <= len(instructions) <= 16000):
                raise ProtocolError("Invalid instructions")
            if model is not None and (not isinstance(model, str) or not (1 <= len(model) <= 80)):
                raise ProtocolError("Invalid model")
            if effort not in ("minimal", "low", "medium"):
                raise ProtocolError("Invalid effort")
            if params.get("prepare") is True:
                text = "Reply with: ready"
            if not isinstance(text, str) or not (1 <= len(text) <= 8000):
                raise ProtocolError("Invalid text")
            with self.interpret_lock:
                return self.backend._cl_interpret(text, instructions, model, 20.0, effort)
        if method == "plugin/shutdown":
            return self.dispatch("plugin/realtime/stop", {})
        raise ProtocolError("Unsupported headless method")

    def close(self) -> None:
        try:
            self.dispatch("plugin/shutdown", {})
        except Exception:
            pass
        # Only terminate this worker's subprocess. Never modify shared Hermes
        # auth or another running dashboard's Codex process.
        proc = getattr(self.backend, "_CL", {}).get("proc")
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except Exception:
                proc.kill()
                proc.wait(timeout=3)


def error_category(exc: BaseException) -> str:
    """Agentic OS patch 0009: a fixed category for a failure, so the caller can act on it (recycle the worker after a
    refused sign-in, report a used-up plan) without the backend's own text, which can carry account details, ever
    crossing the pipe."""
    if isinstance(exc, ProtocolError):
        return "protocol"
    if type(exc).__name__ == "CodexStopped":  # patch 0013: by name, the backend is loaded as its own module
        return "codex_stopped"
    text = str(exc).lower()
    if any(k in text for k in ("token_revoked", "401", "unauthorized", "not signed", "invalidated", "re-authenticate")):
        return "auth"
    if any(k in text for k in ("usage limit", "hit your usage", "live_sin_quota", "quota")):
        return "quota"
    if "mcp server" in text:
        return "isolation"
    if "codex no encontrado" in text or "codex not found" in text:
        return "codex_missing"
    if isinstance(exc, TimeoutError) or "sin respuesta" in text or "timed out" in text:
        return "timeout"
    return "backend"


def _respond(bridge: HeadlessSessions, request_id: Any, method: str, params: dict) -> dict:
    try:
        return {"jsonrpc": "2.0", "id": request_id, "result": bridge.dispatch(method, params)}
    except Exception as exc:
        # Never emit backend exceptions/credentials over the RPC stream.
        message = str(exc)[:200] if isinstance(exc, ProtocolError) else (
            f"Backend session error ({type(exc).__name__})"
        )
        return {"jsonrpc": "2.0", "id": request_id, "error": {"message": message, "code": error_category(exc)}}


def serve(backend: Any, input_stream: Any, output_stream: Any) -> None:
    bridge = HeadlessSessions(backend)
    write_lock = threading.Lock()

    def write(response: dict) -> None:
        with write_lock:
            output_stream.write(json.dumps(response, separators=(",", ":")) + "\n")
            output_stream.flush()

    try:
        for line in input_stream:
            request_id = None
            method = None
            try:
                if len(line) > MAX_REQUEST_LENGTH:
                    raise ProtocolError("Request is too large")
                request = json.loads(line)
                if not isinstance(request, dict):
                    raise ProtocolError("Expected a JSON object")
                request_id = request.get("id")
                method = request.get("method")
                params = request.get("params")
                if not isinstance(method, str) or not isinstance(params, dict):
                    raise ProtocolError("Expected method and object params")
            except Exception as exc:
                message = str(exc)[:200] if isinstance(exc, ProtocolError) else f"Backend session error ({type(exc).__name__})"
                write({"jsonrpc": "2.0", "id": request_id, "error": {"message": message, "code": error_category(exc)}})
                continue
            if method == "plugin/interpret":
                # Agentic OS patch 0012: off the loop, answered when done
                threading.Thread(target=lambda rid=request_id, p=params: write(_respond(bridge, rid, "plugin/interpret", p)), daemon=True).start()
                continue
            response = _respond(bridge, request_id, method, params)
            write(response)
            if method == "plugin/shutdown" and "error" not in response:
                break
    finally:
        bridge.close()


def main() -> None:
    serve(load_backend(), sys.stdin, sys.stdout)


if __name__ == "__main__":
    main()
