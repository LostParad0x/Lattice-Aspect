# What Lattice Aspect sends over the network

**No telemetry.** Lattice Aspect reports nothing about you, your PC or the way you use it to anyone: no analytics, no crash
reports, no usage statistics, no install counts, no "phone home". **In a checkout**, with no `data/config.json` and
nothing clicked, the app's own code makes one kind of request to another machine by itself: while Home, an agent's chat or
AI tools is open, at most every six hours, it asks where each AI program installed here gets its updates whether a newer
version is out, and sends nothing about you (the row "Updates of the agent programs" below; **Check for updates of your AI
tools** in Settings turns it off). **The installed release makes one more:** once a day it reads the signed file at
latticeaspect.com that names the newest version ("Release update notifications" below; the switch is in **System**).
Everything else below happens only when you turn it on or ask for it, or when an AI
tool the app starts talks to its own provider. **A copy packed or built for
someone else also checks for its own updates, unasked:** a share packet whose `share-version.json` names a feed reads
that feed, and a desktop build made by `scripts/share-release.mjs` asks GitHub for a new installer and downloads it (the
two update rows below).

The release desktop uses loopback service port 4921, development port 4920 and stand-in port 4922. The remote door on 4923 and MCP gateway on 4925 are optional. The Browser panel refuses the daily (4870–4875), trial (4890–4895) and release (4920–4925) ranges. The standalone release does not use the private GitHub updater.

Checked by reading the code on 2026-11-11 (upgrade plan 6.4, from `fbe1eee`, then the trunk at `bedcc19`). It was not checked with a network
capture. `server/__tests__/network-hosts.test.ts` keeps the two lists at the end of this page in step with the source;
"What the check can and cannot see" says how far that goes. `node scripts/network-scan.mjs` prints what the scan finds.

## What the app's own code can contact

Settings named here go in `data/config.json`. A file written by hand must carry `"configVersion": 1` (README,
"Options", says why).

| What | To where | When | What is sent | What turns it on | Code |
|---|---|---|---|---|---|
| AI news on Home | The feeds in `news.feeds`; by default openai.com, www.anthropic.com and intheworldofai.com | Every `news.refreshMinutes` (60 by default) while on, and when you press refresh | A plain GET with the User-Agent `Agentic-OS/1 (news reader; local desktop app; titles and links only)`. The configured address must be https (loopback http only for a stand-in started with `AGENTIC_OS_NEWS_LOOPBACK_HTTP=1`); at most five redirects are followed, each to an address the same rules allow, checked before it is asked (since 2026-11-20), so a redirect can lead to another https host but never to this PC over plain http | Off until you enable the reader on Home or in Connections (`news.enabled`). The `news` module controls visibility separately. | `server/home/news.ts` |
| Usage readings through a tool's own sign-in | api.anthropic.com, chatgpt.com, cli-chat-proxy.grok.com, daily-cloudcode-pa.googleapis.com (then cloudcode-pa.googleapis.com if that one fails): each provider's usage address, nothing else (for the Grok CLI also its plan's address, `/v1/settings`). No sign-in is ever renewed (Antigravity's was, until 2026-12-27) | At most every five minutes per provider while on and not paused; Claude's only when the Claude CLI, asked first, gave no reading ("Through each tool's own program") | A GET (Antigravity: a POST of `{}`, which only reads) carrying the sign-in that Claude Code, Codex, the Grok CLI or Antigravity already holds, with the User-Agent `AgenticOS/<version> (usage reading)` (Antigravity: first `AgenticOS/<version> (antigravity/cli/<agy version>)`, this app's name with agy's client mark and the version agy last reported here, since Google leaves the Gemini pools out of an answer to any other; then `antigravity`, as OpenQuota sends it, when that ask gave nothing or no version of agy is recorded; 2026-11-24), over https to that provider's host only. The sign-in is never renewed, stored or sent anywhere else | Each provider off until `"usage": { "storedSignIn": { "claude": true } }` (and `codex`, `grok`, `antigravity`) in `data/config.json` | `server/platform/signin/` |
| A model download (the model manager) | The https address you enter; for a set (cockpit plan C3, 2026-11-22), each file's address at huggingface.co, built by the service from the repository, the pinned commit and the file's path (`/<repo>/resolve/<commit>/<path>`), never taken from the request. Every redirect is checked the same way; Hugging Face sets and direct Hugging Face URLs accept only Hugging Face's own storage hosts (`huggingface.co`, `*.huggingface.co`, `*.hf.co`), every redirect included | Only when you start a download or Download set on the page, or Download or Download and set up in Find a model on Hugging Face (2026-11-22, a set of the choice's model files), or an agent or voice action starts an unauthenticated set, never while the app is paused | GET with the User-Agent `AgenticOS-model-manager`, with a Range header when it resumes; public downloads send no sign-in, cookie or Authorization header. For a gated or private Hugging Face set started from the owner's page (Stage 2, 2026-11-24), only when `huggingface.co` itself (never a storage redirect host) refuses the unauthenticated request with 401/403 and the owner has saved a token in `SecretStore` does it retry once with `Authorization: Bearer` to `huggingface.co` only; agent and voice calls never send the token; cross-origin redirects permanently strip `Authorization`, `Cookie`, and `Proxy-Authorization` headers and exclude presigned URL query strings from `Answer.url` and error messages. Made with Node's `node:https`, not `fetch` (2026-11-22: `fetch` carried 7.5 MB/s where `node:https` carried 102.6 MB/s on the owner's 1 Gbps line), one connection per file | Each download and each set is your click (or an agent/voice tool call, unauthenticated only) | `server/local/models.ts`, `server/local/transfer.ts` (the request and the save) |
| Git for Windows | gitforwindows.org or the pinned release on github.com | When the person opens the install page or official release | The browser opens the selected link | The person’s click | `client/src/setup/GitSetup.tsx` |
| An engine's releases (engines, cockpit plan C4, 2026-11-22) | api.github.com only (`/repos/<repo>/releases?per_page=10`, the ten newest releases of the repository the catalog's engine names; the list, not `/releases/latest`, because llama.cpp publishes its builds as prereleases and its "latest" release holds no build) | Only when you press Check for a newer build or Install on Local models › Engines, never while the app is paused | One GET with the User-Agent `AgenticOS-engine-installer` and the Accept header GitHub documents (`application/vnd.github+json`), nothing else: no token, cookie, sign-in or Authorization header; no redirect followed; at most 8 MiB read and 15 seconds. GitHub counts it against its limit for requests without a sign-in (60 an hour from one address) | Your click | `server/local/releases.ts` |
| An engine's release files (engines, cockpit plan C4, 2026-11-22) | github.com, at `/<repo>/releases/download/<tag>/<name>`, an address the service builds from the repository, the tag and the file's name and requires to equal the one GitHub's release lists; GitHub sends each on to its release storage host; only `github.com`, `objects.githubusercontent.com` and `release-assets.githubusercontent.com` are accepted, every redirect included (`GITHUB_FILE_HOSTS` in `server/local/engines.ts`) | Only when you press Install, never while the app is paused | Through the model manager's download (the row below): a GET with the User-Agent `AgenticOS-model-manager`, never resumed (no Range header); no sign-in, cookie or Authorization header. The SHA-256 the release lists is the checksum the file must have | Each install is your click | `server/local/models.ts` (the download), `server/local/engines.ts` (the install) |
| ComfyUI's releases (Image and video, find it or install it, 2026-11-23) | api.github.com only (`/repos/Comfy-Org/ComfyUI/releases?per_page=10`, the repository the shipped catalog's two ComfyUI engines name), through the same client as an engine's releases | When the Download and install ComfyUI card is first shown in a run of the app (no ComfyUI was found, or you asked for a fresh copy), when you press Read it again or Try again, and again when you press Download and install ComfyUI (the release is chosen again); kept 15 minutes; never while the app is paused | The engine release read's request exactly (User-Agent `AgenticOS-engine-installer`, no token, cookie or Authorization header, no redirect, 8 MiB, 15 seconds) | The card's first showing, or your click | `server/local-media/comfy-install.ts`, `server/local/releases.ts` |
| ComfyUI's portable build (Image and video, 2026-11-23) | github.com, at `/Comfy-Org/ComfyUI/releases/download/<tag>/ComfyUI_windows_portable_amd.7z` or `…_nvidia.7z` (the address built from the repository, the tag and the name, required to equal the one the release lists), sent on to GitHub's release storage; only GitHub's three hosts above are accepted, every redirect included | Only when you press Download and install ComfyUI, or Try again after it stopped; never while the app is paused | Through the model manager's download, as an engine's file is, except that it is resumed: a part kept by a cancel, the pause or a cut connection is asked for again with a Range header. Checked against the release's SHA-256 when GitHub gives one | Your click | `server/local/models.ts` (the download), `server/local-media/comfy-install.ts` (the install) |
| A Creative Studio model's files (Image and video, 2026-11-23) | huggingface.co and the storage hosts it sends a file on to (`*.huggingface.co`, `*.hf.co`): the publisher's file list at the pinned commit the model names, then the files that are missing | Only when you press Download on the model's card, or an agent or your voice does it with your permission; never while the app is paused | The repository, the commit and the file's path. Your Hugging Face sign-in too, only for a model whose publisher asks for one (LTX-2.5), and only when you press it yourself | The press; the sign-in is one you connect on that card or in Local models | `server/local-media/fetch.ts`, `server/local/hub.ts`, `server/local/models.ts` |
| A model's add-on for ComfyUI (Image and video, 2026-12-26; only Kandinsky 6.0 Lite has one) | cdn.comfy.org (the add-on's zip, one version, checked by its SHA-256), then pypi.org and files.pythonhosted.org (the Python packages the add-on needs, asked for by ComfyUI's own pip) | With the same press of Download, when ComfyUI does not have the add-on | Nothing of yours: the zip's address, and what pip sends (the packages' names, its own version and the Python and Windows it runs on) | The same press | `server/local-media/fetch.ts`, `server/local-media/addon.ts` |
| ComfyUI on another computer of yours (Shared compute, 2026-12-22) | From that computer, not this PC: codeload.github.com and github.com (ComfyUI's pinned source, and uv, the tool that fetches its Python), releases.astral.sh (that Python, checked by uv against its own list), files.pythonhosted.org, download-r2.pytorch.org and stable.repo.amd.com (the pinned Python packages), and huggingface.co (a shipped model's files at a pinned commit). Every address is https; each file but that Python must match the size and SHA-256 Lattice Aspect ships | When you press Set up for that computer, and when you press Download for a model there | The file's address and the user agent `lattice-aspect`; nothing about you or your projects | You: connecting that computer, then each press | `server/machines/helper.mjs`, `server/machines/engine-lock.json` |
| audio.cpp and its Drama 3 package (Set up voice, 2026-11-23) | api.github.com (`/repos/0xShug0/audio.cpp/releases/tags/v0.9.6`, through the engine release read's client); github.com at `/0xShug0/audio.cpp/releases/download/v0.9.6/<name>` for its two files (the program and its CUDA runtime), sent on to GitHub's release storage, only GitHub's three hosts above accepted; huggingface.co at `/Jmica/Drama-3-GGUF/resolve/<pinned commit>/drama-3-backbone-8bit-experts-Q4_K_S.gguf`, an address the service builds, sent on to Hugging Face's storage (huggingface.co or hf.co hosts only) | Only when you press Set up voice on a card that showed these downloads with their sizes (audio.cpp chosen, its files not on the PC, Local models on), or press it again after a stop; never while the app is paused. Nothing is asked of either site to show the card | The release read's request exactly; then through the model manager's download, the release's files checked against the size and SHA-256 it lists at that moment, the package against the SHA-256 measured on 2026-11-23, resumed with a Range header after a cancel, the pause or a cut connection; no sign-in, cookie or Authorization header | Your click | `server/voice/setup-download.ts`, `server/local/releases.ts`, `server/local/models.ts` |
| The hearing models (Set up voice, 2026-11-23) | api.github.com (`/repos/k2-fsa/sherpa-onnx/releases/tags/asr-models`, what the release holds now, since 2026-12-25); github.com at `/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx` and `/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2`, addresses the service builds from the repository, the tag and the file's name, sent on to GitHub's release storage; only GitHub's three hosts above accepted, every redirect included. Kokoro-82M is fetched the same way from the `tts-models` release | Only when you press Set up voice on a card that showed these downloads with their sizes and licences (a hearing model not found on the PC, Local models on), or press it again after a stop; never while the app is paused. Nothing is asked of GitHub to show the card | The release read's request exactly; then through the model manager's download, each file checked as it arrives against the size and SHA-256 the release lists at that moment (a file that differs is refused and nothing is put in place), resumed with a Range header after a cancel, the pause or a cut connection; no sign-in, cookie or Authorization header | Your click | `server/voice/setup-download.ts`, `shared/voice-setup.ts` (`HEARING_RELEASE`), `server/local/models.ts` |
| A Hugging Face repository's file list (the model manager, cockpit plan C3, 2026-11-22; optional token, Stage 2, 2026-11-24) | huggingface.co only (`/api/models/<repo>?blobs=true`, or `/api/models/<repo>/revision/<revision>?blobs=true`) | When you press Look in Models › From Hugging Face, open a result in Find a model on Hugging Face (2026-11-22), or an agent or voice action calls `local_models_open` | One GET with the User-Agent `AgenticOS-model-manager` and an Accept header, unauthenticated first: public repositories never send a token, and agent and voice calls never send a token. Only when called from the owner's page (not while paused) and `huggingface.co` refuses with 401/403 with a saved token in `SecretStore` (`data/local-models/hf-token.json`) does it retry once with `Authorization: Bearer` to `huggingface.co` only; no redirect followed; at most 8 MiB read and 15 seconds | Your click (or an agent/voice tool call, unauthenticated only) | `server/local/hub.ts` |
| Optional Hugging Face token check (Stage 2, 2026-11-24) | huggingface.co only (`/api/whoami-v2`) | When the owner clicks Connect, Replace or Check (on the PC or a paired remote-door device), or once per service start when `GET /api/local/models/hub/auth` reads status with a token already saved (never while paused, never when no token is saved, never automatic at start) | One GET with `Authorization: Bearer <token>`, User-Agent `AgenticOS-model-manager` and Accept JSON; no redirect followed; at most 8 MiB read and 15 seconds. Displays only the account name and token role (`read`, `fineGrained`, `write`, `other`) plus a write-access warning for any classic or fine-grained token with write permissions; the token itself is kept only in `SecretStore` (`data/local-models/hf-token.json`), never read from `HF_TOKEN` or another tool's file, and never exposed to agents, voice or shared projects | Your click, or opening Local models › Models with a token saved | `server/local/hub.ts`, `server/local/hf-auth.ts` |
| A search of Hugging Face's models (Find a model on Hugging Face, 2026-11-22) | huggingface.co only (`/api/models?search=<your words>&filter=gguf`, then `&pipeline_tag=text-generation` or `image-text-to-text` when you pick "Chat and text" or "Reads pictures too" (since 2026-11-24; nothing for "Any language model"), `&sort=downloads` or `sort=lastModified`, `&direction=-1&limit=30` and the fields shown, `expand[]=author`, `downloads`, `likes`, `lastModified`, `gated`, `tags`, `pipeline_tag`, `gguf`) | When you press Search, change the sort or pick what the model is for on Local models' Find a model tab; and the starting list (the same ask with no search words) when that tab is first shown, once for each sort and filter while the app runs, then from the app's copy. Agents and the voice search without the filter. Never while Lattice Aspect is paused (since 2026-11-24): the starting list already asked answers, marked paused, and a search is refused | One GET with the User-Agent `AgenticOS-model-manager` and an Accept header. The search words and the sort and filter picked are the only things it sends (a filter that is not one of the two is sent as none; a test holds the request to exactly these parameters): no key, cookie, sign-in or Authorization header, nothing about the PC; no redirect followed; at most 8 MiB read and 15 seconds | Your click, or opening Local models (the `local-models` module on) | `server/local/hub.ts` |
| The first megabyte of a model file (Find a model on Hugging Face, 2026-11-22; optional token for gated/private repos, Stage 2, 2026-11-24) | huggingface.co (`/<repo>/resolve/<commit>/<path>`, an address the service builds from the repository, the commit its file list pinned and the path of one GGUF model file in it), then the storage host Hugging Face sends it on to: at most three redirects, each to an https address on huggingface.co or hf.co | When you open a result (or an agent or voice action calls `local_models_open`, unauthenticated only): one file, the smallest choice of the model the repository holds most of, for the layer facts its quantisations share | One GET with a Range header (`bytes=0-1048575`), the User-Agent `AgenticOS-model-manager` and an Accept header; public repositories and all agent/voice calls send no key, cookie, sign-in or Authorization header. For a gated or private repository opened from the owner's page (not while paused) when the owner has saved a token, `Authorization: Bearer` goes only to `huggingface.co` and is permanently stripped on every cross-origin redirect; at most 1 MiB read, then the connection is closed; 15 seconds. Nothing is written to disk | Your click (or an agent/voice tool call, unauthenticated only) | `server/local/hub.ts` |
| On-demand Hugging Face metadata inspection (Model Intelligence, 2026-11-24) | huggingface.co only: `/api/models/<repo>?blobs=true` (or `/revision/<revision>?blobs=true`, via `server/local/hub.ts` `hubFiles`, capped at 8 MiB, no redirects), plus pinned JSON metadata files (`config.json`, `params.json`, `adapter_config.json`, `model_index.json`, `model.safetensors.index.json`, capped at 2 MiB each) at the pinned 40-hex commit (`/<repo>/resolve/<sha>/<file>`, via `server/local/hub.ts` `fetchHubFile`, at most two redirects exclusively to https on huggingface.co or hf.co), and `hubHeader` for 1 MiB GGUF Range reads | Since "Can it run here?" (2026-11-24, `docs/LOCAL-MODELS.md` §29): when a result is opened in Find a model on Hugging Face, by its link or name, from the owner's page (`POST /api/local/models/hub/open`, or `…/hub/assess` with refresh or no saved copy), or when an agent or the voice opens one (`local_models_open`). It reuses the open's own file list and first megabyte (one file-list read per open), so only the tiny JSON files a public, ungated repository has are added (none for a gated or private one); nothing while paused (a kept copy answers, else the open is refused). A selector's change (`…/hub/assess` without refresh) sends nothing when a copy is kept: on the owner's page his open sheet is held in memory for 10 minutes (any repository, gated and private included; dropped when the sheet closes, `…/hub/close`, or another is opened; never on disk, never read by an agent or the voice), and a public, ungated repository's copy is kept on disk by `repo@sha`. With neither (a gated or private repository after those 10 minutes, or a public one whose copy could not be saved, such as an entry over 512 KiB), the change reads the file list and the first megabyte again, the first megabyte with the owner's token for a gated or private repository. Only the repository's name goes out | Plain GET with User-Agent `AgenticOS-model-manager`; no key, cookie, sign-in or Authorization header; zero weight downloads; respects `Ratelimit` / `Retry-After` headers and one overall deadline covering headers and body | Explicit call | `server/local/hf-inspect.ts`, `server/local/hub.ts` |
| A skill from a git address | The https git address you enter | When you look at or install a skill from that address | `git clone --depth 1` with no stored sign-in, no credential helper and no hooks | Your click | `server/connections/skills.ts` |
| Push in Vault changes | Your vault repository's upstream remote | When you press Push | A plain `git push`; git uses its own credentials | Your click | `server/vault/vault-git.ts` |
| Open a pull request from a swarm (2026-12-09) | The project's GitHub remote (`origin`, else the first remote whose address is on github.com), then GitHub through `gh` | When you press Open a pull request on a swarm's Review screen, and confirm | `git push --no-follow-tags <remote> <commit>:refs/heads/swarm/<name>`, then `gh pr create`; git and gh use their own sign-in, the service reads none | Your click | `server/orchestration/v2/swarm-landing.ts` |
| Release update notifications | `https://latticeaspect.com/updates/latest.json` | Unasked in the installed release: once a day while the window is open, or when you press for it in System. The switch is in System. | A single HTTPS GET without credentials or device information. Redirects are refused. A verified offer opens the download page on a click. No automatic download or install. | Only in the installed release (1.0.0-beta.18 and later), which carries the public half of the signing key. The answer must be signed by the private half; anything else is refused. | `server/lib/release-check.ts` and `client/src/components/ReleaseUpdates.tsx` |
| Update check of a shared copy (a share packet) | The `feedUrl` in that copy's `share-version.json` | Unasked: the page asks `GET /api/update` when it loads and every six hours, and the service reads the feed at most once a day; also when you check | A GET. The feed must be signed by the key the copy carries | Only in a share packet whose `share-version.json` names a feed; a checkout has neither file | `server/lib/update-feed.ts`; `share/scripts/update.mjs` downloads the zip when you run it |
| Updates of an installed app built for someone else | GitHub: api.github.com and the release's download addresses | Unasked: 30 seconds after start, then every six hours. A new installer is downloaded at once and installed when you quit or choose to restart | electron-updater's requests, with the read-only token in that build's `bundle.json`. An installer whose signature does not match the owner's key is never run | Only in a build made by `scripts/share-release.mjs` whose `bundle.json` names an update source; the owner's app and a checkout have none | `desktop/updates.ts` |
| Updates of the agent programs (2026-12-23) | Where each program's own updater looks: downloads.claude.ai (`/claude-code-releases/latest` or `/stable`, as Claude Code's own `autoUpdatesChannel` says), registry.npmjs.org (the release tags of `@openai/codex` and of the OpenCode package that is installed), antigravity-cli-auto-updater-974169037036.us-central1.run.app (`/manifests/<platform>.json`); Grok and Hermes are asked through their own `update --check` | When Home, an agent's chat or AI tools is open and the last answer is six hours old, and when you press Check again. A newest version that could not be read is asked for again after five minutes. Only for programs found on this PC. Settings, Agents and access, "Check for updates of your AI tools" turns it off; Check again then still asks | A plain GET with the User-Agent `Lattice-Aspect (update check)`; no redirect is followed, at most 1 MiB is read, ten seconds at most. No version, name or account is sent | Having the program installed. An update itself is only ever that program's own update command (`claude update` and the like), run when you press Update; it then contacts what it always does | `server/agents/managed/runtime-updates.ts` |
| Watcher MCP resource subscription | The exact owner-selected, already configured public HTTPS MCP endpoint, DNS checked and pinned to a public address. No redirects | While owner-armed, including after restart. Up to three reconnects per outage at 5, 15 and 30 seconds, with a fresh address check every time. The budget refills after 60 seconds with its stream open. Three early closes in a row block the source. Four sessions app-wide | Streamable HTTP initialization, a subscription to one selected resource URI and the session notification stream. No credentials, room data or resource read | Off until the owner arms it on this PC | `server/orchestration/watcher-mcp.ts` |
| MCP gateway event callbacks | The https address a connected assistant names when it subscribes; public addresses only | When an event it subscribed to happens | Event metadata only: `docs/MCP-EVENTS.md`, "What leaves the PC" | Only when the gateway, a separate process the app never starts, runs with `AOS_MCP_EVENTS_DIR` and `AOS_MCP_EVENTS_KEY_FILE` set and someone has subscribed | `server/mcp-gateway/event-webhook.ts` |
| A voice call on GPT-Live (a Voice talk call's own code reaches nothing off this PC; its brain is under "Through each tool's own program") | OpenAI. The call is set up by `codex app-server` on Codex's own ChatGPT sign-in, through the vendored worker run on Hermes's Python; the page's audio then goes to OpenAI's realtime service over WebRTC, with no STUN or TURN server configured | Only during a call you start | Your voice and what the call needs | Voice set up (Hermes installed) and a call started | `server/voice/live-worker.ts`, `client/src/voice/peer.ts`, `vendor/hermes-live-voice/` |
| A Local · Strata agent's fetch_page (2026-11-11) | The http or https address the agent's model names, within the destinations its permissions list; never this PC (its loopback, every address its network interfaces hold and the subnets they are on), a link-local or a private address (checked after the name is resolved and after every redirect, at most five) | When the model calls fetch_page in a turn | A plain GET with the User-Agent `AgenticOS/1 (fetch_page; local desktop app)`, no cookies, no sign-in, no user name or password; at most 2 MB is read and the request ends after 20 seconds | Only while that agent's network is On, which its owner chooses (a new agent's network is off) | `server/agents/managed/local-fetch.ts` |
| A Local · Strata agent's commands (2026-11-11) | Wherever the command reaches: it runs as you, unconfined | When the model calls run_command in a turn, each command after your approval unless the agent is Trusted | Whatever the command sends | Only for an agent in Standard Local, in a role that writes, which its owner chooses (a new agent is Project Restricted) | `server/agents/managed/local-command.ts` (starts Windows PowerShell; "Through each tool's own program") |
| A Local · Strata agent's MCP servers (2026-11-11) | The address of each http server of the owner's Claude, Codex or Gemini configuration named in its permissions (a stdio server is a program on this PC, reaching wherever it does as you) | At the turn's start (connect and list its tools) and when the model calls one of its tools | MCP over HTTP (the SDK's streamable HTTP or SSE client) with the headers the owner's configuration gives that server, nothing of Agentic OS's own | Only for an agent in Standard Local that names the server, which its owner chooses; a remote one only while its network is On, within its destinations, every redirect checked the same way and one to another host sent without the configured headers (a new agent names none) | `server/agents/managed/local-mcp.ts` (through the MCP SDK's transports) |
| The Browser panel (desktop app) | The pages you open in it | When you open them | What any browser sends, from an in-memory session that shares nothing with the app or your own browser | You type an address | `desktop/browser.ts` |
| Links | Your own browser, through Windows | When you click a link | Nothing from the app | Your click | `desktop/main.ts` |
| Ephemeral compute on Google Cloud Compute Engine (WP-7 / R14, behind default-OFF `LATTICE_NATIVE_COMPUTE`) | `compute.googleapis.com` only (`/compute/v1/projects/<projectId>/zones/<zone>/...`, strictly pinned to `https://compute.googleapis.com/compute/v1` over TLS 1.2+, no redirects). The driver compares returned operation targets against the expected VM path, including links that name `www.googleapis.com`. It never follows those links. The optional scoped job/artifact channel uses `http://127.0.0.1:<loopbackPort>` over an owner-forwarded loopback SSH/IAP tunnel only | Only when `LATTICE_NATIVE_COMPUTE` is turned on, `"compute": { "gcp": { "enabled": true, "projectId", "zone", "accessTokenEnv" } }` is explicitly configured in `data/config.json`, and the owner explicitly approves a single-use compute lease or teardown | GCE v1 REST API calls (`instances.insert`/`get`/`list`/`stop`/`delete`, `zoneOperations.get`/`list`) with `Authorization: Bearer` read strictly from the owner-named `accessTokenEnv` variable (zero ambient gcloud/ADC scraping, zero vault/SSH/SecretStore forwarding, `serviceAccounts: []`, `maxRunDuration` + `DELETE`) | Off by default (`LATTICE_NATIVE_COMPUTE=off`) and disabled until `"compute": { "gcp": { "enabled": true, ... } }` is set in `data/config.json` plus explicit per-lease owner approval | `server/compute/providers/gcp-provider.ts` |

**The one figure about installs anyone can see.** GitHub counts each download of a release file, and whoever owns the
release repository sees those counts. That applies only to the shared build's updates above, and it carries no
identity. GitHub also records the requests against the token in `bundle.json`, which belongs to whoever made the build.

**That token is readable by anyone who has the build.** It must be a fine-grained token that can only read the one
releases repository (docs/SHARING.md, "The read-only token"). `scripts/share-release.mjs` does not check its scope, so a
broader token would hand every recipient whatever it can read.

## Shared projects: off until you turn them on

Shared projects (`docs/collab/ARCHITECTURE.md`, decisions 11 and 12; the `collaboration` module, off on every setup until
turned on) reach other people's computers. The code that does it:
`server/collab/net/peer-node.ts` makes the libp2p node, its listener, nearby discovery and its relay connections. The
engine's binding (`server/collab/engine/binding-service.ts`) drives that node from the engine's own IPC ops,
and `server/collab/binding/rendezvous.ts` publishes and reads an invitation's sealed rendezvous record. The
service's Shared projects routes (`server/collab/routes.ts`) call those ops, and **the Shared projects page
(`client/src/collab/`) offers them** once the module is on: sharing, inviting, joining and the connection settings. Rows
below that still say "not opened" or "not built" were written before that page. Tests run all of it on loopback only, with
nearby discovery replaced by a stand-in or never turned on. The service sends the engine listen addresses only while a project needs the
network (`server/collab/service.ts`, needsNetwork): a hosted project with an invitation open or another member, or a
joined project. Sharing a project, or saving the connection settings, opens nothing by itself. A device that only joins,
with no local-network address and no relay saved, listens on 127.0.0.1 alone (the peer node needs a listen address), which
nothing outside this PC can reach. Each row is off until a person shares or joins a project, except an unattended host
someone configures explicitly. The service's own port, the remote door and the MCP
gateway are never offered to peers. `AGENTS.md` rule 6 names this as its second exception (2026-11-22): the engine, never
the service, may listen on a LAN address, use mDNS and connect out to a relay, only while a project is shared or joined.
The check reads `services/` too: the relay and rendezvous service a person hosts for themselves is `services/collab-relay/`,
a separate program that the app never starts; its files are listed below, and it has run on this PC only on loopback.
The unattended host (package 7B, `server/collab/host/`, `docs/collab/HEADLESS-HOST.md`) is the same engine started from
its own command line by a person who sets it up on a computer of theirs: it listens only on the addresses or relays its
`start` command names, only while it hosts a project, and its command line reaches it through files in its own folder,
never a port. The app never starts it; it holds no network call of its own (the engine's files above hold them), and it
has run on this PC only on loopback, in its test.

**The person who shares is the host (package Z2, 2026-11-22; `AGENTS.md` rule 6, third exception).** With no Advanced
settings saved, the app chooses how it is reached by itself: while a project is shared or joined, the engine listens on
this PC's own addresses (every one another device could reach: private and public IPv4, IPv6 that is not link-local, a
private network such as Tailscale; never link-local) at one port that stays the same for this device, and members' devices
listen too, so their host can tell them where it moved (their gate admits only their hosts). It asks the home router to
forward that port (PCP, then NAT-PMP, then UPnP IGD; an IPv6 pinhole for a global address), renews the forwarding at half
its lease (20 minutes) while sharing lasts, and removes it when sharing stops; a forwarding not renewed (the app died)
ends by itself at the router. The switch under Connection › Advanced turns asking off. That port is then reachable from
the internet while a project is shared: it carries only the collaboration protocol, behind the peer node's guard,
handshake limits and budgets and the invitation door (`server/collab/binding/__tests__/reach.test.ts` shows a stranger
getting nothing). The service itself is never forwarded. No test, agent or check sends a mapping or discovery request to a
real router: inside a test run the real router access is never built (`realMapperDeps`), the service never asks the
engine to map, and every test uses a stand-in router on loopback. The first real request to a router is when the owner
shares a project.

| What | To where | When | What is sent | What turns it on | Code |
|---|---|---|---|---|---|
| The peer listener | Inbound TCP from the members of a shared project: on this PC's own addresses (automatic, package Z2) or the addresses Advanced names, and from the internet through the port the router forwards; relay-only mode opens none | Only while a project is shared or joined (a member's device listens while it is in a project, admitting only its host) | libp2p over Noise (end-to-end encrypted), with the project's messages, documents and files each member is allowed; to its host, a member's device also says where it is reached (package Z2's `where` frame: its addresses, nothing else) | A person sharing or joining a project | `server/collab/net/peer-node.ts` |
| Asking the router to forward a port (package Z2) | This PC's default gateway: PCP and NAT-PMP on UDP port 5351; UPnP IGD: SSDP discovery (UDP multicast to 239.255.255.250, port 1900), then HTTP to the router's description and control addresses, which must be private or link-local addresses on this network | When the engine starts listening for a shared or joined project; renewed at half the lease (20 minutes); removed when listening stops | The port to forward, this PC's own local address, the lease, and "Lattice Aspect" as UPnP's description; for IPv6, a pinhole for this PC's global address. The router answers with the public address and port | Sharing or joining with asking on (the default; the switch under Connection › Advanced turns it off) | `server/collab/reach/pcp.ts`, `server/collab/reach/upnp.ts`, `server/collab/reach/udp.ts` (the mapper, `server/collab/reach/mapper.ts`) |
| Finding the router (package Z2) | Nowhere: `route print -4 0.0.0.0` (one process, five seconds at most) reads this PC's default gateway on Windows; /proc/net/route on Linux | Before the first mapping request of a share | Nothing | As the row above | `server/collab/reach/gateway.ts` |
| Windows Firewall's answer (package Z2) | Nowhere: one Windows PowerShell process reads the current network profile, whether the firewall is on for it and the engine program's inbound rules; it changes nothing | When the engine starts listening for other networks, at most every ten minutes | Nothing | As the rows above | `server/collab/reach/firewall.ts` |
| mDNS on the local network (built, not opened) | UDP multicast on the LAN (port 5353) | Only during the share and join flow, or while nearby discovery is turned on | The device's peer id and the addresses it listens on; no project name, person or file | Sharing, joining, or a nearby-discovery switch (not built) | `server/collab/net/peer-node.ts` |
| The relay and rendezvous service (client side built, not opened) | A Circuit Relay v2 service over WSS, named in settings (`services/collab-relay/` for self-hosting) | When two members cannot reach each other directly | Encrypted traffic it forwards but cannot read; it sees peer ids, IP addresses and timing | A relay named in settings and a project shared or joined (not built) | `server/collab/net/peer-node.ts` |
| Offered previews (built, not opened; package 6B) | On the viewer's PC: a listener on 127.0.0.1 only, one port per opened preview, taking only requests whose Host is that address. On the owner's PC: 127.0.0.1 at the one port the owner offered; another port, another host, a redirect off it and the app's own ports are refused | Only while the owner offers the preview, a member they granted it to has opened it, and the project is shared or joined; it closes on revocation, stop, stop-sharing or host loss | The preview's HTTP and WebSocket bytes, inside the peer node's encrypted connection between members (through the project's host); no cookie or credential is added | The owner offering a running local service and granting a member; that member opening it | `server/collab/share/preview.ts` |
| A shared call's media (package 6A; in the page) | The other participants' devices, peer to peer (WebRTC), and only the STUN and TURN servers this PC's call settings name (none by default) | Only while this person is in a shared project's call | Their microphone's sound, and their camera and a picked window or screen only while each is turned on, encrypted (DTLS-SRTP); a TURN server relays what it cannot read; TURN credentials made on the device that holds the secret, which never leaves it | Joining a call in the Shared call panel | `client/src/collab/call/mesh.ts` |
| Rendezvous records (built, not opened) | The relay service's HTTPS address named in settings (plain HTTP only to this machine) | When a host invites someone over the internet, and when a guest joins with such an invitation | An opaque record under a random handle the invitation carries, sealed with a key from the invitation's secret: the service cannot read the host's addresses inside it; the service grant in the `Authorization` header, never in an address or a log | An internet invitation, or joining with one (not built) | `server/collab/binding/rendezvous.ts` |

## Through each tool's own program

The app starts other programs, and they reach their own providers with their own sign-ins. The app does not see or relay
that traffic. Each tool's own telemetry, if it has any, is governed by that tool's settings, not by Agentic OS.

- **Agent turns, sends and summaries.** When you send a message, start an agent or ask for a project summary, the tool
  that runs it (Claude Code or the CLI bundled with the Claude Agent SDK, Codex, Antigravity's `agy`, the Grok CLI,
  OpenCode, Hermes) talks to its provider.
- **Another computer you connect.** Local models › Other computers runs this PC's own `ssh` to the computer you name,
  with the key you already sign in with. That one connection carries a small helper's readings and what agents exchange
  with the model server you chose there. Nothing listens on a network address on either side, and nothing goes to anyone
  else (`server/machines`, `docs/LOCAL-MODELS.md` §34).
- **A person you let use your computers (2026-12-22).** In a shared project you can let one member, by name, use your
  computers for words, pictures or video. Their jobs come over that project's own encrypted connection to a loopback port
  on your PC, and from there to the engine that runs them. No other port is opened, they get no address, shell, file or
  sign-in of yours, and what they made is deleted from your computer once they have it.
- **OpenCode's private profile.** Lattice Aspect writes `https://opencode.ai/config.json` as the `$schema` identifier in
  its private OpenCode profile; it does not request that address. An OpenCode process has its own network behavior. When
  The owner selects Lattice Aspect's Cockpit route, that route is the configured loopback `/v1` endpoint; this says
  nothing about other traffic the native CLI may make.
- **Lists a tool gives.** When a form or panel asks a tool for its models or capabilities (Codex's app-server
  `model/list`, for example), the tool may ask its provider.
- **Codex's own usage figure.** `account/rateLimits/read` through Codex's app-server: off until
  `"providers": { "codexAccountUsage": true }` in `data/config.json` (`server/platform/codex-account-usage.ts`).
- **Claude's own usage figure** (2026-11-19). While Claude's usage switch (`usage.storedSignIn.claude`) is on, the app
  starts the Claude CLI with no message and asks it for its usage (the `get_usage` control request), at most every five
  minutes; the CLI asks Anthropic on its own sign-in, which it renews itself. No model turn is run: one that started would
  be ended at once and the CLI not asked again until the app restarts (`server/platform/claude-cli-usage.ts`). The app
  contacts no new host for it; only when the CLI gives no reading does the app read the sign-in itself (the table above).
- **Detection and checks.** To see what is installed, the app runs each tool's version command. When System › Runtimes
  opens, or on Check again, it asks each tool whether it is signed in: `claude auth status --json` and `codex login status` (`server/agents/managed/runtime-contract.ts`). Before a turn it reads each CLI's
  `--help` pages (`server/agents/managed/cli-checks.ts`) and has Codex write out its protocol schema
  (`codex app-server generate-json-schema`, `server/agents/managed/codex-contract.ts`). Whether a tool contacts its
  provider for any of these is up to the tool; a sign-in status may well.
- **Programs your own settings name.** A local model server's `launcher`, and a `requires` entry with `start`, which can
  start Docker Desktop (with Docker's own update checks), run when you start that server (`server/local/endpoints.ts`).
  The MCP servers you set up are handed to an agent for its turns and do what they do.
- **Local model servers and Hermes's api-server** are reached on 127.0.0.1 only; the app refuses any other address for
  them (`server/local/endpoints.ts`, `server/voice/settings.ts`).
- **Voice talk's speech server** (speech.cpp, or a server that answers OpenAI's speech request) is reached on a loopback
  address only, with no redirect followed; the text of each reply goes to it to be spoken. Any other address is refused
  before a request is made (`server/voice/talk/speech/loopback.ts`, `server/voice/settings.ts`). A speech.cpp server the
  app starts itself gets `SPEECH_NO_UPDATE_CHECK=1` (the proof's setting to keep it from checking for updates; not
  checked with a network capture) and full paths to its model and voice files, so it never fetches a model by name
  (`server/voice/talk/speech/host.ts`); one the owner runs himself does what his own command says. audio.cpp's server
  (2026-11-23, a second speech engine the app always starts itself) listens on 127.0.0.1 only, on a free port chosen at
  each start, from a config file the app writes with the full path of its model package and its web page off
  (`"ui": false`); it is reached the same loopback-only way (`server/voice/talk/speech/audiocpp-host.ts`, `audiocpp.ts`).
  Whether audiocpp_server.exe itself checks for updates was not checked with a network capture.
- **Voice talk's brain.** During a talk call, the Codex app-server or Claude Code process the app starts as the brain
  talks to OpenAI or Anthropic on the owner's own sign-in. Each request carries the owner's words as the ears wrote them
  down, what is in focus on his screen, a short summary of the app's state and the results of the app's own tools
  (`server/voice/talk/brain/`). His voice itself never leaves the PC on this path: the ears (sherpa-onnx, with model
  folders he names, or that Set up voice downloaded when he pressed it: the first table) and the speech server run here. With the local brain (2026-11-23) the same request
  goes to a model server from Local models' list on a loopback address only, with no key and no redirect followed, and
  nothing of the call leaves the PC (`server/voice/talk/brain/local.ts`).
- **git** runs for status, diffs and worktrees on this PC. Only the two cases in the table talk to a remote.

## Only on this PC

The scan also finds calls that never leave the PC. Each is in the file list below with the reason.

- **The page calls only its own service.** Its Content-Security-Policy (`server/app.ts`) allows connections and images
  from its own address only (`connect-src 'self'`; `img-src 'self' data: blob:`), so a remote image in a note or a
  transcript is not fetched. Under `npm run dev` the page comes from Vite without that policy, so there it is. One
  addition since 2026-11-22: the local listener's pages (a browser tab on the PC) may frame a page on `http://127.0.0.1`
  on any port (`frame-src 'self' http://127.0.0.1:*`, `LOCAL_PAGE_CSP`), for Image and video's Advanced Workflow Editor,
  which shows the ComfyUI the app started there. A port cannot be named ahead (a
  profile takes any from 1025 to 65535); no other host, scheme or directive changed, the framed page is another origin
  that reaches nothing of the app's page, and the app's pages still refuse to be framed (`frame-ancestors 'none'`). The
  remote door's pages keep the policy without it. The desktop app does not frame it: it shows the page in the Browser
  panel's isolated view.
- **The service and the gateway listen on 127.0.0.1.** The remote door is a second loopback listener that only
  Tailscale Serve forwards to (`docs/REMOTE-COMPANION.md`); requests come in through it, the app sends nothing out.
- **Issues and Releases (2026-11-19) reaches nothing off this PC.** Its page calls its own service; the touch view is a
  page the remote door serves and calls the same routes; the release-record reader and the build manifest read and
  write local files; an export bundle is a file you save and an import a file you choose; `json-schema.org` in a bundle
  is an identifier, never contacted. Its one way out is the gateway's event callbacks (the row above): with
  `issue.changed` or `release.changed` subscribed, ids and the kind of change go to the subscriber's address
 . Recording a build, a deployment or a release event contacts no
  provider. The issues drop folder (2026-11-20; its switch is `"issues": { "dropFolder" }`, on by default) is a folder on
  this PC (`~/.agentic-os/issues-inbox`) that the service lists and reads; nothing comes in over the network, and
  `scripts/file-issues.mjs` writes a file there and talks to no port.
- **Image and video's Generate tab (2026-11-22) reaches only a ComfyUI the app started, on 127.0.0.1.** Generate posts the
  workflow to that ComfyUI's `/prompt`, follows the run with `/history/<id>` every 2 seconds while it is in flight, and
  Cancel or the run's time limit posts `/interrupt` and `/queue` (to take it out of the queue). A result is shown through
  the service, which asks that ComfyUI's `/view` for a file the run's history named and nothing else. What ComfyUI itself
  and its custom nodes reach is up to them, as with any program the app starts. The Advanced Workflow Editor (2026-11-22)
  shows ComfyUI's own page from that address; whatever its page and ComfyUI-Manager fetch (custom node lists, updates)
  is ComfyUI's, not the app's. One press starts a ComfyUI the same way Start does, and it is the one start of both modes:
  Creative Studio's Create starts ComfyUI through it too. Creative Studio sends its runs the same way. For a starting picture it first posts the checked bytes to that same port's `/upload/image`, with redirects refused and a 20-second limit. It also
  asks that ComfyUI which model files it has (`/models/<folder>`, or `/object_info/<loader>` on an older one) once it
  answers and on Check again, and (Download the missing files, 2026-11-23) where it keeps each kind of model file
  (`GET /internal/folder_paths`) when it answers and at the press; it reads a result's file from disk, not over the
  network. That press downloads a recipe's files from huggingface.co through the model manager's download (the row
  "A model download" above: the file list at the pinned commit, then each file at it, Hugging Face's own hosts only). The link to a recipe's publisher
  page (huggingface.co) is shown, never fetched by the app. Moving workflows between the modes (2026-11-23) reads the same
  ComfyUI's own history and nothing else: the editor's Add to Creative Studio asks `GET /history?max_items=8` and `GET
  /queue` when its sheet opens or Look again is pressed, `GET /history/<prompt_id>` on Add and for a run's picture, and that
  ComfyUI's `/view` for a picture or video the run's history names; an own workflow's model files are checked with
  `GET /object_info/<loader class>`. All on 127.0.0.1, with time limits and caps; ComfyUI's page itself is never asked.
- **The maintainer's scripts** (`scripts/release.mjs` and the scripts it uses) check the app on 127.0.0.1. Two scripts
  are not loopback-only: `scripts/share-release.mjs` builds a shared installer and uploads it with `gh release create`,
  and a share packet's `share/scripts/update.mjs` downloads the new zip and runs `npm ci`.
- **Not established:** the main window leaves Electron's spellchecker at its default (the Browser panel turns it off).
  Whether it downloads dictionaries on Windows was not checked.

A Watcher's webhook is one authenticated POST on the existing local loopback listener, without the page key. The
remote door excludes it. The per-Watcher Bearer secret authorizes only fixed event metadata for the armed Watcher.
The listener opens no additional port. See TEAM-WORKSPACE, “Outside sources”.

## Building and installing

These are not the app, but they reach the network: `npm install` and `npm ci` read the npm registry; the Electron
binary is downloaded the first time Electron runs; `npm run app:build` lets electron-builder fetch its packaging tools;
a share packet's `setup.ps1` installs Node.js and Git with winget when they are missing and runs `npm ci`.

## What the check can and cannot see

`server/__tests__/network-hosts.test.ts` reads the app's own source (`scripts/network-scan.mjs` names the folders, and
`services/` among them since 2026-11-22 for programs that run beside the app; a folder that does not exist yet is
skipped; tests and `docs/` are not read) and fails when:

- a host is written in an http, https, ws or wss address in the code, or as the host of a peer address (a multiaddr:
  `/ip4/`, `/ip6/`, `/dns4/`, `/dns6/`, `/dns/` or `/dnsaddr/` and what follows, since 2026-11-22), and is not in the
  host list below, or the list names a host the code no longer has. Loopback, the addresses that name every interface
  (0.0.0.0, ::) and the names reserved for examples (example.com, .org and .net, and anything under .example, .test,
  .invalid or .localhost) are left out;
- a file holds a call that can reach another machine (the global fetch, Node's http and https modules, a raw socket, a
  WebSocket, a WebRTC peer, XMLHttpRequest, EventSource or sendBeacon, Electron's page loads, links, network calls and
  updater, a git command that talks to a remote, a program that does (gh, curl, npm, npx), an install command, Python's
  or PowerShell's web calls, and since 2026-11-22 a value or bare import of `libp2p` or of an `@libp2p/*` package other
  than the key, id and type ones (`@libp2p/crypto`, `@libp2p/peer-id`, `@libp2p/interface`, which cannot open a
  connection), a UDP socket (`node:dgram`), or a multiaddr written in a string, a relay's `/p2p-circuit` included) and is
  not in the file list below, or the list names a file that has none;
- a source folder cannot be read.

Each list is read from the first cell of its table's rows, so an address, a name with no dot or a file name in the
second cell changes nothing.

It cannot see an address put together at run time (a host read from a setting or held in a variable), a new call inside
a file that is already listed, a program the app starts reaching the network by itself (an AI tool, git, Docker), a
dependency's own calls, or `.cmd` and `.bat` files.
That is why the tables above are written and reviewed by people too. A host in a comment counts like any other.

**Adding an outbound call:** add a row to the first table (what, to where, when, what is sent, what turns it on), then
the host and the file to the lists below. A call that reports anything about the user or the install is not accepted.

## The lists the check reads

Every host written in the source, loopback and reserved example names left out:

<!-- network-hosts -->
| Host | Why it is in the code |
|---|---|
| `openai.com` | Contacted: the default AI news feed (`server/home/news.ts`) |
| `www.anthropic.com` | Contacted: the default AI news page |
| `intheworldofai.com` | Contacted: the default AI news page |
| `latticeaspect.com` | Release update notifications, once the verification key is configured |
| `api.anthropic.com` | Contacted: Claude's usage reading, when turned on (`server/platform/signin/specs.ts`) |
| `chatgpt.com` | Contacted: Codex's usage reading, when turned on. Also a value of Codex's own configuration that `server/agents/managed/codex-trial.ts` compares, not contacted there |
| `cli-chat-proxy.grok.com` | Contacted: the Grok CLI's usage reading and its plan's name, when turned on |
| `daily-cloudcode-pa.googleapis.com` | Contacted: Antigravity's usage reading, when turned on |
| `cloudcode-pa.googleapis.com` | Contacted: Antigravity's usage reading, when turned on, if the daily host does not answer it |
| `www.googleapis.com` | Compared only. A GCE operation can identify its target VM with this host. The driver never sends a request to it. |
| `compute.googleapis.com` | Contacted: official Google Cloud Compute Engine REST API v1 (`https://compute.googleapis.com/compute/v1`) only when `LATTICE_NATIVE_COMPUTE` is on, `config.compute.gcp` is explicitly enabled with owner `projectId`, `zone`, and `accessTokenEnv`, and the owner approves a lease (`server/compute/providers/gcp-provider.ts`) |
| `api.github.com` | Contacted: updates of a shared build (`desktop/updates.ts`); an engine's ten newest releases when you press Check for a newer build or Install (`server/local/releases.ts`); ComfyUI's ten newest releases when the Download and install ComfyUI card is first shown or pressed (`server/local-media/comfy-install.ts`); audio.cpp's ten newest releases when Set up voice is pressed with its download shown (`server/voice/setup-download.ts`) |
| `huggingface.co` | Contacted: a repository's file list when you press Look or open a search result, a search of its models, the first megabyte of one model file of a result opened, and the files of a set you start (`server/local/hub.ts`, the base of each set file's address in `server/local/models.ts`). Also the repository's page, a link `shared/local-hub-search.ts` builds for the owner's browser, not fetched; and a Creative Studio recipe's publisher page, a link the page shows and the app never fetches (`shared/local-media-recipe-h3.ts`, `local-media-recipe-wan.ts`, `local-media-recipe-ltx.ts` and `local-media-recipe-ltx25.ts`, whose licence links go to github.com, `local-media-recipe-fasth3.ts`, `local-media-recipe-kandinsky.ts`) |
| `api.openai.com` | The vendored voice worker's realtime addresses (`vendor/hermes-live-voice/dashboard/talk_vendor/talk_wire.py`); a voice call reaches OpenAI as the first table says |
| `auth.openai.com` | A sign-in page the vendored Hermes plugin shows as a link; Agentic OS never opens it |
| `github.com` | Contacted: an engine's release files when you press Install, ComfyUI's portable build when you press Download and install ComfyUI, and audio.cpp's two files and the two hearing model files when you press Set up voice with them shown (the base of each address in `server/local/releases.ts`, fetched by `server/local/models.ts`). Also links shown to the user, the placeholder of a git address field, the catalog's engine pages, and sources named in vendored files' headers |
| `codeload.github.com` | Contacted by a developer's own command that writes the list of pinned packages (`scripts/make-engine-lock.mjs`), and by your other computer when you set ComfyUI up there |
| `downloads.claude.ai` | Contacted: the newest Claude Code version (`server/agents/managed/runtime-updates.ts`) |
| `registry.npmjs.org` | Contacted: the newest Codex and OpenCode versions (`server/agents/managed/runtime-updates.ts`) |
| `antigravity-cli-auto-updater-974169037036.us-central1.run.app` | Contacted: the newest Antigravity CLI version, at the address agy's own updater reads (`server/agents/managed/runtime-updates.ts`) |
| `pypi.org` | Contacted by ComfyUI's own pip when a model's add-on needs Python packages (`server/local-media/addon.ts`), with the press of Download on that model's card. Also by a developer's command (`scripts/make-engine-lock.mjs`) |
| `cdn.comfy.org` | Contacted: the zip of a Creative Studio model's add-on, with the press of Download on its card (`shared/local-media-recipe-kandinsky.ts`, `server/local-media/fetch.ts`) |
| `platform.minimax.io` | MiniMax's own request form for MiniMax H3's licence, a link the model's card shows; the app never fetches it (`shared/local-media-recipe-h3.ts`) |
| `registry.comfy.org` | A link to an add-on's own page, shown on the model's card (`shared/local-media-recipe-kandinsky.ts`) |
| `download.pytorch.org` | Contacted only by that developer's command (`scripts/make-engine-lock.mjs`); the app never asks it |
| `docs.claude.com` | A link shown to the user |
| `code.claude.com` | Documentation named in comments |
| `antigravity.google` | A link shown to the user |
| `www.antigravity.google` | Documentation named in a comment |
| `docs.x.ai` | A link shown to the user |
| `ollama.com` | A link shown to the user (an install page) |
| `lmstudio.ai` | A link shown to the user (an install page) |
| `gitforwindows.org` | The publisher’s install page, opened by the person from Set up |
| `docs.vllm.ai` | A link shown to the user (an install page) |
| `agentclientprotocol.com` | Documentation named in a comment |
| `opencode.ai` | The `$schema` identifier Lattice Aspect writes into an OpenCode private profile (`server/agents/managed/opencode.ts`); it is not contacted |
| `www.w3.org` | An XML namespace in drawing code, not contacted |
| `schemas.microsoft.com` | An XML namespace in the 3MF model reader, not contacted |
| `schemas.openxmlformats.org` | An XML namespace in the 3MF model reader, not contacted |
| `json-schema.org` | The `$schema` identifier written into an issue bundle's `result.schema.json` (`server/issues/bundle-validator.ts`), not contacted |
| `schemas.xmlsoap.org` | The SOAP envelope's XML namespace in UPnP requests to the home router (`server/collab/reach/upnp.ts`), not contacted |
| `frame.work` | Benchmark citation link in the shipped evidence ledger (`server/local/intelligence-shipped.ts`), never contacted |
| `level1techs.com` | Benchmark citation link in the shipped evidence ledger (`server/local/intelligence-shipped.ts`), never contacted |
| `llamabuilds.ai` | Benchmark citation link in the shipped evidence ledger (`server/local/intelligence-shipped.ts`), never contacted |
| `llm-tracker.info` | Benchmark citation link in the shipped evidence ledger (`server/local/intelligence-shipped.ts`), never contacted |
<!-- /network-hosts -->

Every file that holds a call able to reach another machine:

<!-- network-callers -->
| File | What it reaches |
|---|---|
| `server/home/news.ts` | The news feeds (first table) |
| `server/platform/signin/core.ts` | The usage readings (first table) |
| `server/local/models.ts` | A model download, a set's files and an engine's release files (first table), and the Hub reads it passes to `server/local/hub.ts` |
| `server/local/transfer.ts` | The request and the save behind a model download, a set's files and an engine's release files, over `node:https` (first table, 2026-11-22) |
| `server/local/hub.ts` | A Hugging Face repository's file list, a search of its models, the first megabyte of a model file, and pinned JSON metadata files (`fetchHubFile`) for Model Intelligence (first table) |
| `server/local/releases.ts` | An engine's ten newest releases at api.github.com (first table); ComfyUI's too, for its install (`server/local-media/comfy-install.ts` calls it) |
| `server/connections/skills.ts` | A skill's git address (first table). Its list of network commands, which it looks for in a skill, matches too |
| `server/vault/vault-git.ts` | Push (first table) |
| `server/orchestration/v2/swarm-landing.ts` | Open a pull request from a swarm (first table) |
| `server/lib/update-feed.ts` | A shared copy's update feed (first table) |
| `server/lib/release-check.ts` | The installed release's signed notification feed (first table) |
| `desktop/updates.ts` | Updates of a shared build (first table) |
| `server/orchestration/watcher-mcp.ts` | The manually armed Watcher subscription (first table) |
| `server/mcp-gateway/event-webhook.ts` | Event callbacks (first table) |
| `client/src/voice/peer.ts` | A voice call's audio (first table) |
| `vendor/hermes-live-voice/dashboard/talk_vendor/talk_wire.py` | The vendored voice worker (first table) |
| `vendor/hermes-live-voice/desktop/plugin.js` | Hermes's own dashboard plugin, vendored with the worker; Agentic OS does not load it |
| `desktop/browser.ts` | The Browser panel's pages (first table) |
| `desktop/main.ts` | Links, through Windows (first table); its own service on 127.0.0.1 |
| `client/src/api.ts` | Its own service (same origin) |
| `client/src/main.tsx` | Its own service (same origin) |
| `client/src/workspaces/WhatsNew.tsx` | Its own service (same origin) |
| `client/src/panels/preview/ModelView.tsx` | Its own service (same origin) |
| `client/src/panels/TerminalPanel.tsx` | Its own service's terminal socket (same origin) |
| `client/src/voice/talk.ts` | Its own service's voice talk audio socket (same origin) |
| `client/src/collab/documents/DocPane.tsx` | Its own service's live document socket (same origin; Shared projects, package 4E) |
| `client/public/remote-pair.js` | Its own service (same origin) |
| `client/src/attachments/attachments-api.ts` | Its own service (same origin): an attachment's upload |
| `client/src/issues/api.ts` | Its own service (same origin): an issue evidence upload |
| `client/src/queries/live.ts` | Its own service (same origin): the page's push stream, `GET /api/live` |
| `client/src/collab/call/api.ts` | Its own service (same origin): the shared call's events, `GET /api/collab/projects/:id/call/events` |
| `client/src/collab/call/mesh.ts` | A shared call's media, peer to peer (first table) |
| `server/start.ts` | Listens on 127.0.0.1 |
| `server/mcp-gateway/server.ts` | Listens on 127.0.0.1 |
| `server/mcp-gateway/backend.ts` | The service, on 127.0.0.1 |
| `server/lib/service-status.ts` | A service on 127.0.0.1 |
| `server/platform/agent-detect.ts` | The gateway, on 127.0.0.1 |
| `server/agents/managed/tools-bridge.ts` | The service, on 127.0.0.1 only |
| `server/agents/managed/local-client.ts` | Local model servers, on loopback only |
| `server/agents/managed/local-fetch.ts` | A Local · Strata agent's fetch_page (first table) |
| `server/agents/managed/runtime-updates.ts` | The newest version of each installed agent program, where its own updater reads it (first table) |
| `server/collab/net/peer-node.ts` | Shared projects' peer node: the listener, nearby discovery and the relay connections (the Shared projects table); driven by the engine's binding, whose ops the service's Shared projects routes call (package 2E) |
| `server/collab/net/stream-guard.ts` | Shared projects' peer node, the guard on its streams: it limits what a peer can make the node hold and refuses oversized frames at their header; it opens no connection by itself |
| `server/collab/engine/binding-service.ts` | Shared projects' engine binding: it holds the loopback address a replica listens on only while it dials its host, and drives the peer node; the connections themselves are the peer node's |
| `server/collab/binding/rendezvous.ts` | Shared projects' rendezvous records: publishes, reads and deletes an internet invitation's sealed record at the relay service named in settings (the Shared projects table); reached when an internet invitation is made or joined through the service's routes |
| `server/collab/share/preview.ts` | Shared projects' offered previews (package 6B; the Shared projects table): on the viewer's PC a listener on 127.0.0.1, on a port the system picks, for one offered preview only; on the owner's PC a connection to 127.0.0.1 at the port the owner registered, and nowhere else; a one-connection check that something listens on that port when it is offered. Bytes between the two go on the peer node's `tunnel` channel |
| `server/collab/projects/network.ts` | Shared projects' connection settings: writes the listen addresses (this PC's own addresses the person chose, with their port; 127.0.0.1 alone for a device that only joins) and the relays for the engine's `net.configure`, sent only while a project needs the network (the Shared projects table); opens nothing itself |
| `server/collab/binding/relay-dial.ts` | Shared projects' relay addresses: checks and builds the address the peer node dials a relay at; the connection itself is the peer node's (the Shared projects table) |
| `server/collab/reach/udp.ts` | Package Z2: PCP and NAT-PMP's UDP requests to this PC's default gateway, port 5351, one socket per request, connected to the router so only its answers are read (the Shared projects table) |
| `server/collab/reach/upnp.ts` | Package Z2: UPnP IGD: SSDP discovery on the local network, then the router's description and its SOAP control address over HTTP, only at a private or link-local address on this network (the Shared projects table) |
| `server/collab/binding/reach.ts` | Package Z2: writes the addresses an invitation or a reconnect link names (the router's public address and this PC's own) and keeps where each device of a project was last reached; the connections are the peer node's |
| `server/collab/projects/compact.ts` | Package Z2: the invitation and the reconnect link as a link and a typed code: packs and reads the host's addresses; opens nothing |
| `client/src/collab/api.ts` | Its own service (same origin): the Shared projects page's requests, and the one that downloads the encrypted identity backup |
| `client/src/collab/ConnectionView.tsx` | The Shared projects page's connection settings: shows and checks the addresses a person types; it opens no connection and calls only its own service |
| `client/src/collab/tabkit/client.ts` | Its own service (same origin): the shared project's Agents, Terminals, Previews and Administration tabs' requests (package P3), and the two that send a file as the body (a backup to restore, an export to import) |
| `desktop/preview.ts` | A shared project's preview in the desktop app (package P3): a sandboxed view in its own in-memory session that loads only this PC's loopback tunnel to that one offered app (`server/collab/share/preview.ts` above), plus https subresources the app's page asks for on public addresses; never another port of this PC or a local-network address |
| `services/collab-relay/src/relay.ts` | The self-hosted relay: its libp2p node, which relays for peers holding a service grant (the Shared projects table); a separate program, never started by the app |
| `services/collab-relay/src/ws-front.ts` | The self-hosted relay's WebSocket front: it takes the reverse proxy's connections, limits each client by the address the proxy reports, and passes them to the relay on the same host |
| `services/collab-relay/src/tcp-front.ts` | The self-hosted relay's TCP front: it takes plain TCP connections, limits each client before the relay sees them, and passes them to the relay on the same host |
| `services/collab-relay/src/yamux-guard.ts` | The self-hosted relay's guard on its stream multiplexer: it refuses oversized frames at their header and caps streams per connection; it opens no listener and makes no request |
| `services/collab-relay/src/http.ts` | The self-hosted relay's rendezvous records, TURN credentials and health answers: an HTTP listener on the host that runs it |
| `services/collab-relay/src/metrics.ts` | The self-hosted relay's metrics listener, loopback by default |
| `services/collab-relay/src/cli.ts` | The self-hosted relay's command line: its health check asks its own HTTP listener |
| `server/agents/managed/local-mcp.ts` | A Local · Strata agent's http MCP servers, through the MCP SDK's transports with each redirect checked (first table) |
| `server/agents/managed/mcp-reach.ts` | The owner's MCP servers on loopback addresses only, before a turn: whether anything is listening there (a TCP connect, closed at once, nothing sent) |
| `server/local/detect.ts` | Local model servers, on 127.0.0.1 |
| `server/local/servers.ts` | Local model servers, on loopback only |
| `server/machines/gate.ts` | The port on this PC that agents use for a model server on another computer you connected: it listens on loopback only and passes a conversation on to the port this PC's `ssh` carries, also on loopback, once that computer says the server is the one you chose |
| `server/machines/helper.mjs` | Runs on another computer you connected, not on this PC: when you press it there, ComfyUI's pinned packages and a shipped model's files, over https only, each checked against the size and SHA-256 shipped with the app |
| `server/local-media/away.ts` | A finished picture or video, fetched from the ComfyUI on another computer: on loopback only, at the port this PC's `ssh` or the shared project's connection carries. Before another computer downloads a recipe's files itself, this PC reads the publisher's file list at the pinned commit for a file the recipe has no SHA-256 for (`expectedSums` in `server/local-media/fetch.ts`, through `server/local/hub.ts`) |
| `server/compute/door.ts` | What a person you let use your computers can reach, and nothing else here: it listens on loopback only, answers only to the shared project's connection with its own key, takes the jobs you allowed, and passes words on to the model server on loopback |
| `server/compute/shared.ts` | What someone shared with you: asked on loopback only, at the port the shared project's connection opened on this PC |
| `scripts/make-engine-lock.mjs` | A developer's command, in no build: reads package lists and ComfyUI's source to write the pinned list `server/machines/engine-lock.json` |
| `server/machines/service.ts` | A model server on another computer you connected, asked whether it answers: on loopback only, at the port this PC's `ssh` carries |
| `server/machines/standin/ssh.mjs` | The stand-in for that `ssh` in tests and QA, on loopback only; no build contains it |
| `server/local/profiles.ts` | Local model servers it started, on 127.0.0.1 |
| `server/local-media/service.ts` | ComfyUI's own `/system_stats`, on 127.0.0.1 only (cockpit plan M1, `docs/LOCAL-MEDIA.md`) |
| `server/local-media/generate.ts` | ComfyUI's own `/prompt`, `/history/<id>`, `/view`, `/interrupt` and `/queue`, on 127.0.0.1 only, on the port of a ComfyUI the app started and that runs (the Generate tab, cockpit plan M3, `docs/LOCAL-MEDIA.md`); for Creative Studio also `/upload/image` (multipart, from `server/local-media/picture.ts`), `/models/<folder>` and `/object_info/<loader>`, through its `loopback` helper (`server/local-media/studio.ts` calls it); for the editor's Add to Creative Studio (2026-11-23) also `/history?max_items=8`, `/history/<id>`, `/queue` and `/view`, through `loopback` and `comfyView` (`server/local-media/from-editor.ts` calls them) |
| `server/voice/hermes.ts` | Hermes's api-server, on loopback only |
| `server/voice/talk/brain/local.ts` | Voice talk's local brain (2026-11-23): a model server from Local models' list, on loopback only, no key, no redirect: its model list, llama.cpp's /props and each turn's chat request |
| `server/voice/talk/speech/loopback.ts` | Voice talk's local speech server (speech.cpp, or one that answers OpenAI's speech request), on loopback only: its health, its voices and each piece of a reply's text to speak |
| `scripts/release.mjs` | The app, on 127.0.0.1 |
| `scripts/release-restart.mjs` | The app and the gateway, on 127.0.0.1 |
| `scripts/quit-app.ps1` | The app, on 127.0.0.1 |
| `scripts/measure-app.mjs` | The app, on 127.0.0.1 only |
| `scripts/service-proof.mjs` | The app, on 127.0.0.1 |
| `scripts/collab-trial.mjs` | The two trial copies it starts for Shared projects, on 127.0.0.1:4961 and 4962 only |
| `scripts/gateway-probe.mjs` | A probe of the gateway's restart (2026-11-23): its own stand-in gateways, on 127.0.0.1 ports it picks (never 4870 to 4880), connect only |
| `scripts/measure-estimator.mts` | The estimator measurements (2026-11-24): the llama-server it started itself, on 127.0.0.1 at a free port it picked (`/health`, `/props`, `/tokenize`, `/completion`) |
| `scripts/measure-estimator-stand-in.mjs` | The measurement runner's stand-in model server, listening on 127.0.0.1 only |
| `scripts/live-checks/check-c1-runtime-host-restart.mjs` | An isolated packaged copy on loopback only. Default port 49671. Refuses 4870–4875, 4890–4895 and 4920–4925. |
| `scripts/default-start-fingerprint.mjs` | Deterministic default-start fingerprint tool (Activation 1): reads `/api/native-hosts/status` on the isolated stand-in service it starts on 127.0.0.1 at a free port it picked, loopback only |
| `server/db/writer-lock.ts` | Local IPC writer lock only (WP-1): Windows exclusive Named Pipe and POSIX Unix-domain socket liveness probe (`net.connect` to a local socket path, closed at once, nothing sent); never opens a TCP or external connection |
| `server/runtime-host/transport.ts` | Owner-local IPC transport only (WP-2): Windows local Named Pipe (`\\.\pipe\...`) and POSIX `0o600` Unix-domain socket listener/client (`net.createConnection({ path })`) shared by `lattice-runtime-host` and `lattice-terminal-host` with per-instance 256-bit auth nonce and 4 MiB framing/backpressure caps; never opens a TCP or external connection |
| `server/runtime-host/host-descriptor.ts` | Owner-local IPC probe only (Checkpoint C1): connects a Windows local Named Pipe (`\\.\pipe\...`) or POSIX Unix-domain socket (`net.createConnection(verifyPipe)`) to verify the peer host process ID via `GetNamedPipeServerProcessId` before connecting or reattaching; never opens a TCP or external connection |
| `server/headless-host/transport.ts` | Loopback-only WP-6 headless host client (behind default-OFF `LATTICE_NATIVE_HEADLESS_HOST`): sends authenticated HTTP requests strictly to `http://127.0.0.1:<port>` (or `localhost` / `[::1]`) and refuses every non-loopback address or external scheme |
| `server/headless-host/host-server.ts` | Loopback-only standalone `lattice-host` server: binds strictly to `127.0.0.1` with a loopback Host-header guard; never listens on LAN/external interfaces or opens outbound connections |
| `server/headless-host/ssh-transport.ts` | R13 SSH loopback port-forwarding tunnel manager (WP-6 Section 71, behind default-OFF `LATTICE_NATIVE_HEADLESS_HOST`): invokes resolved `ssh -N -T -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>` with `ExitOnForwardFailure=yes`, `BatchMode=yes`, `IdentitiesOnly=yes`, `StrictHostKeyChecking=yes`, explicit `knownHostsPath`, zero shell interpolation, and strictly loopback-only readiness probe (`net.createConnection` to `127.0.0.1`, closed at once); never opens LAN/public listeners |
| `server/compute/providers/gcp-provider.ts` | Sanctioned Google Cloud Compute Engine REST API v1 driver (WP-7 / R14, behind default-OFF `LATTICE_NATIVE_COMPUTE` and explicit `config.compute.gcp.enabled: true`): `node:https` pinned strictly to `https://compute.googleapis.com/compute/v1` (first table) with zero ambient gcloud/ADC scraping, plus optional `node:http` scoped workload channel strictly pinned to `http://127.0.0.1:<loopbackPort>`; makes zero outbound calls while off or unconfigured |
| `server/compute/providers/gcp-workload-receiver.ts` | Loopback-only WP-7 GCP scoped workload receiver (`node:http` server strictly bound to `127.0.0.1`, refusing non-loopback hosts synchronously, authenticated with per-instance Bearer token via `crypto.timingSafeEqual`; never opens outbound connections or non-loopback listeners) |
<!-- /network-callers -->
