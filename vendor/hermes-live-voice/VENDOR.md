# Vendored Hermes Live Voice

Agentic OS runs this plugin's **headless session worker** (`dashboard/headless_stdio.py`, interface v1) as a child process,
with Hermes's own Python, to negotiate GPT-Live calls on the user's own ChatGPT subscription through `codex app-server`. Nothing is
installed into Hermes; the Desktop renderer is kept for the upstream tests and never loaded.

## Pin

| | |
|---|---|
| Upstream | https://github.com/Synero/hermes-live-voice |
| Vendored from | pull request #29 head `eab17c32ac8e352a1a3ba2ff426819d7afcfeb3b` ("opt-in GPT Live 1.1 and local headless session interface"), based on `main` `8bcddd5374…`; open and unmerged on 2026-11-02 |
| Catalog release (not used) | 0.2.6, `0578e0cc35022a9dcb469cb9fbfc4d8afc93fc65`: has no headless interface |
| Local patches | `patches/0001…` to `patches/0007…` (made on a local clone, never pushed) |
| Left out | `.github/`, `docs/media/`, `tools/`, `tests/test_desktop_plugin_static.py` |

**Nothing is posted upstream** (the owner, 2026-11-02): no issue, comment, pull request or push to Synero's repository. The
worker and these patches are part of the public source since 2026-12-24 (the owner), under upstream's MIT licence (`LICENSE`).

## Local patches

| # | In | Fixes |
|---|---|---|
| 0001 | `plugin_api.py` `_PROFILES_ROOT` | Honours `HERMES_HOME` (Windows keeps Hermes in `%LOCALAPPDATA%\hermes`, not `~/.hermes`) |
| 0002 | `_cl_reader`, `_cl_decline` | Headless mode answers every server-to-client request at once: approvals declined, tool calls, user input and forms refused (they were left unanswered) |
| 0003 | `_codex_binary` | `TALK_CODEX_BINARY` names the exact binary (on Windows the native `codex.exe`, not the npm `.cmd` shim); a configured but missing binary never falls back; no `bash` lookup on Windows |
| 0004 | `_cl_ensure` | PR #29 review **P1**: reads Codex's effective `mcp_servers` (`config/read`) and restarts the app-server with every one disabled (`-c mcp_servers.<name>.enabled=false`) before any thread exists; an unsafe server name refuses the session |
| 0005 | `_cl_spawn` | `PATH` joined with `os.pathsep`; `~/.npm-global/bin` added only where it exists; `OPENAI_API_KEY`/`CODEX_API_KEY` still removed |
| 0006 | `_cl_thread_ensure` | The same servers disabled at thread level, and `model_reasoning_effort: low` for the hidden thread |
| 0007 | `_cl_verify_mcp_disabled` | After the thread starts, Codex's own `mcpServerStatus/list` for that thread must show every server `disabled` with no tools, or the session is refused before audio |
| 0008 | `headless_stdio.py` start | PR #29 review **P2**: any failure after Codex accepted `thread/realtime/start` stops that thread before the error is reported |
| 0009 | `headless_stdio.py` `error_category` | Errors carry a fixed category (`auth`, `quota`, `isolation`, `codex_missing`, `timeout`, `protocol`, `backend`) so Agentic OS can recycle a worker after a refused sign-in (hermes-live-voice#28) without the backend's text ever crossing the pipe |
| 0010 | `plugin/realtime/start` `instructions` | A headless caller may supply the voice's whole persona and delegation policy (Agentic OS's own voice) instead of the Hermes host identity; bounded to 16,000 characters |
| 0011 | `plugin/status` `audit` | The hidden thread's counts: items it started by type, refused server requests, and MCP notifications by method. Counts only, no content. Agentic OS reads them just before shutdown and shows them in the call's activity, so a live call can show the thread ran no tools |
| 0012 | `plugin/interpret` | The interpreter: one text turn on its own ephemeral, fenced Codex thread (same fencing as the voice thread, MCP off and checked), made once per worker and reused, answering in the caller's format. Runs off the request loop. Agentic OS uses it to read natural speech into an app action or Hermes (gpt-5.6-luna, minimal effort: 1.0–1.6 s measured) |
| 0013 | `_cl_headless_off`, `_cl_request`, `error_category` | Codex 0.180.0 has no `tools.view_image` setting (it became `features.view_image`) and quits on a `-c` field it does not know, so every headless call failed after a 25 s wait. The switches now follow `codex features list`: a feature this Codex does not list is not sent, and an unreadable list sends them all. A Codex that ended is reported at once, as `codex_stopped` |

Patches 0001–0008 are in `patches/0001…`, 0009 in `patches/0003…`, 0010 in `patches/0004…`, 0011 in `patches/0005…`, 0012 in `patches/0006…`, 0013 in `patches/0007…`; the tests for them (`tests/test_agentic_os_patches.py`) and the real-Codex proof
(`tests/test_real_codex_isolation.py`, `tests/realcodex/stand_in_mcp.py`) are in `patches/0002…` and the files themselves.

## Tests

```powershell
$env:PYTHONUTF8 = '1'   # the upstream tests read files in the default encoding; on Windows that is cp1252
& '<test venv>\Scripts\python.exe' -m pytest -q vendor\hermes-live-voice\tests -p no:cacheprovider
```

The test venv is Hermes's Python 3.13 plus `pytest`, `fastapi`, `httpx` and `pyyaml`. Results on 2026-11-02:
149 passed, 2 skipped after patch 0010; 150 passed, 2 skipped after patch 0011; 152 passed, 2 skipped after patch 0012; 160 passed, 2 skipped after patch 0013 on 2026-12-25 (the real-Codex proof skips unless `AOS_REAL_CODEX` names a Codex binary).

**The real-Codex proof** (`AOS_REAL_CODEX=<codex.exe>`, run 2026-11-02 against Codex CLI 0.160.0): a throwaway
`CODEX_HOME` with no sign-in, a local stand-in model that tries every tool it is offered, and eight stand-in MCP servers
under made-up server names (3dsmax, blender, fusion_360, home_assistant, maya, node_repl, openaiDeveloperDocs, pixellab).

| Run | MCP servers started | MCP tools offered to the model | Tool calls executed | Codex-confirmed disabled |
|---|---|---|---|---|
| Patched | 0 | none | 0 | 8 of 8 |
| Control (PR #29's behaviour, MCP not disabled) | 8 | all 8 namespaces | 0, because patch 0002 declined all 8 approval requests | — |

Caps: one app-server, eight stand-ins, 90 s per run; only processes the test started are ever ended.
