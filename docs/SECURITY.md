# Before you install Lattice Aspect: what it can reach

Plain facts for someone deciding whether to run Lattice Aspect on their PC. They describe the 1.0 beta from the Setup file;
a copy run from the source code differs where a line says so. Checked against the code on 2026-11-11 (security review 6.3
and its follow-ups); the names, folders, ports, updates and installer were checked again on 2026-12-23,
and usage readings and updates on 2026-12-27. Where a line says "you", it means the Windows account the
app runs as.

## It runs AI agents as you

- It starts the agent command lines you have installed (Claude Code, Codex, Gemini's agy, Grok, OpenCode, and local models
  through Hermes or a Strata server) as you, with your files and your network. Cursor integration was removed on
  2026-11-28; Lattice Aspect never starts Cursor or opens the Cursor store.
- Only **Project Restricted** agents are confined: Claude by the app's own checks on every tool call (no shell), Codex also
  by its sandbox. Every other agent (Standard Local, Grok, OpenCode, Local · Hermes) has your file access. An agent with a
  shell can read the app's key in its data folder and then do anything you can do in the app.
- **Trusted** hands an agent over: it runs its own commands without asking, it can read the app's data folder, and
  whoever may message it (you, a team's Orchestrator, an assistant through the gateway, text planted in what it reads)
  drives an unconfined program acting as you.

## What it reads and writes

- Reads: your Claude Code and Codex session stores, the Claude and Codex desktop apps' own indexes (never their sign-in
  fields), the notes folder you name as your vault (none by default), and the folders you add as projects.
- Writes: its own folders (listed below); your notes only in the vault folders you make editable
  in Settings, and, for an agent set to Trusted with your grant for the whole vault, the notes it changes itself, each
  listed in Memory review with an undo; the MCP settings of an agent you set up from the app (a backup of the file is
  kept); a skill you install, into that agent's folder; a team's worktrees. Agents write in their own folders as their
  permissions allow.
- Usage readings through a tool's own sign-in are off until you turn each one on. When on, the app reads the sign-in that
  tool already holds and asks that tool's own provider for usage figures. It never submits a login, never refreshes or
  exchanges a token, and never stores or sends the sign-in anywhere else. When a sign-in has
  lapsed, the app says so and the tool renews it the next time you use it. Where each sign-in is read from, read-only:
  Claude Code's `.credentials.json`, Codex's `auth.json` and the Grok CLI's `auth.json` (each a small JSON file in the
  tool's own folder), and Antigravity's from its entry in Windows Credential Manager (`gemini:antigravity`, read through
  Windows' own API by one fixed PowerShell script, Windows only). Cursor integration was removed on 2026-11-28 and its
  database is never opened. Nothing of the tool's is ever written, and a lapsed
  sign-in is reported, not renewed.
- A note's front matter is read as YAML only: a note never runs code in the app.

## Where it keeps things

- **The data folder** (`%LOCALAPPDATA%\Lattice Aspect\data`; `data` in the checkout for a copy run from source): `page.key`, the key to
  everything the app does; `mcp\delivery.key`, the gateway's key; `config.json`, which names the programs the app starts;
  your workspace, its history, the conversations and records of the agents it ran, and the vault's history.
- **Beside it in `%LOCALAPPDATA%\Lattice Aspect`**: `attachments`.
- **`worktrees` and `work` in `Lattice Aspect` in your home folder**: the git worktrees agents work in, and the folders of
  agents that have no project. They are not under AppData because Codex's write sandbox does not start there.
- **`%APPDATA%\Lattice Aspect`**: the window's own settings and the start log (`logs\start.log`), which leaves out your home
  folder and anything that looks like a key.
- **`Lattice Aspect` in your home folder**, unless you chose another folder: models you downloaded and the engines that run
  them.
- **`.agentic-os\release` in your home folder** (`.agentic-os` itself for a copy run from source): issues an assistant
  leaves for the Issues board, the gateway's client list (keys stored only as hashes), its status
  and events, and, for an agent you connect to the gateway by hand, the key in a `<client>.token` file for you to copy
  (one written into an agent's own settings by the app is removed from there).
- **The backups folder**, only for a copy installed from source with `scripts/release.mjs`: snapshots made before an install,
  without any `*.key` file. The Setup file makes none.
- Inside your user folder, all of these are yours alone. Outside it (a checkout at `C:\Tools\Agentic-OS`, say), Windows
  lets every signed-in account change new folders. So a new data folder is made yours alone at the app's first start
  (`npm start` or the desktop app), and so is the backups folder when the install script first makes it. A folder that
  already exists is never changed. Health's row "Who can open the app's folders" says who else can open the data, backups
  and app folders, with the command that narrows each; on a PC where no other account signs in, the grants every folder
  outside a user folder inherits are only said, not warned about. Keep the app inside your user folder, as the installer
  and the share packet do, on a PC with other accounts.
- No telemetry and no crash reporter. Keys are never logged. A new gateway key is shown once, in Connections, for you to
  copy.

## Who can talk to it

- The service listens on `127.0.0.1` only, on port 4921 (4871 for a copy run from source). It never listens on another
  address.
- **Shared projects** is off until you turn it on. While you share or have joined a project, a separate program, the
  collaboration engine, listens on your network and may ask your router to forward one port to it. That port carries only
  the shared project, encrypted, to the people you invited. The service, the remote door and the gateway are never offered
  there ([NETWORK.md](NETWORK.md), "Shared projects").
- Every request, reads included, needs the page key or the credential for this start of the service. The desktop window
  gets that credential after the service proves it holds the key; a browser tab gets it from the link printed at start.
  Without either, the service answers only that it is up (name and version), the tab's entry link (a code new at every
  start), the two proofs, and the agents' tool bridge, which checks a secret of its own per session. A change that names
  an origin must name the app's own, and a confirmation also needs a token issued only to the app's page each start,
  compared in constant time.
- Any program running as you can read the key file and so act as you in the app. Another account cannot, as long as the
  data folder is yours alone (above).
- **A browser tab** keeps its credential in a cookie, and browsers send cookies to every port on `127.0.0.1`: a page
  served by another program on any loopback port, opened in that browser, receives it, and so do extensions allowed on all
  sites, until the service restarts. The desktop app's window is not a browser tab and is not affected.

## The remote door

- Off by default. When on, it is a second listener, also on `127.0.0.1` (port 4923), that only Tailscale Serve forwards to (never
  Tailscale Funnel, port forwarding or a LAN address).
- A new install also has the Remote door module off (Settings › Modules): until you turn it on there and restart, no part
  of the door runs, whatever its own switch says. Through the door, the door and gateway modules are turned on only on the
  PC.
- A device you pair can do everything you can do on the PC, terminals included, until 90 days after its last use. Approve
  a pairing on the PC only when its code matches your device.
- Programs on the PC can forge Tailscale's headers to that loopback port; only the paired device's cookie and your approval
  stand in the way.

## The MCP gateway

- A separate process on `127.0.0.1:4925` (4875 for a copy run from source), and remote listeners you add, with OAuth. It
  gives an assistant such as ChatGPT exactly the tools you scope its key to: reading every team conversation, sending into
  team conversations, creating teams, reading your vault under a grant you give, and, for a client named `aura`, sending into any managed agent's
  conversation, which starts or resumes that agent (no list of conversations; at most 10 such turns an hour per
  conversation unless `AOS_MCP_AURA_TURNS_PER_HOUR` says otherwise).
- Whatever can steer that assistant (a web page it reads, for instance) can steer your agents through those tools.
- Keys are 256-bit, stored as hashes, last 30 days at most and can be revoked; revoke the ones you no longer use.
- The gateway and the service share one delivery key in the data folder, which stands for every assistant: a program that
  reads it can act as any of them.
- A new install has the MCP gateway module off (Settings › Modules). While it is off, the service neither makes the
  delivery key nor accepts it (a key left from before opens nothing), and every gateway route answers only that the module
  is off.

## Git in your folders

- To show where projects, agents and worktrees stand, the app runs git in them read-only: git by its absolute path (never
  a `git.exe` found in the folder), with no fsmonitor, hooks, signature checks, fetch of missing objects or network
  transport, the repository's own filter drivers emptied (one set exactly as your global git config sets it, as
  `git lfs install --local` does, is kept), and no git started inside a submodule.
- What you will see because of that: a repository whose own config sets another filter (nbstripout, for one) can show
  unchanged files as changed in Lattice Aspect until your own git refreshes its index (a `git status` of yours does);
  uncommitted edits inside a submodule do not count in a project's changes, in Live Activity or in an agent turn's
  before-and-after record, and a submodule's change shows as its commits only.
- What remains: a repository's own config can still make such a read open a file at a network path (an `include.path`,
  `core.excludesFile`, `core.attributesFile` or `objects/info/alternates` that names `\\host\share`), which contacts that
  machine with your Windows sign-in. Add as projects only repositories whose settings you trust.
- git is the first `git.exe` in a PATH folder given as a full local path; a git that is only a `.cmd`, or only on a relative
  or network PATH entry, is not used. Name another as `providers.gitBinary` in `data/config.json` (or
  `AGENTIC_OS_GIT_BIN`). When none is found, what is held or unavailable says so and where it looked.
- When you ask for it (a team's worktrees, removing a worktree), git runs by its absolute path with hooks and fsmonitor off
  but the repository's own filters on, so Git LFS files check out as they should.
- Your vault's own repository, if it is one, is read and committed as your own git does it (its filters, and for a commit
  your hooks and signing), so what Vault changes shows is what a checkout writes. Point the app only at a vault whose
  repository settings you trust.
- When a project is made, moved or imported, the app refuses a network path spelled `\\host\share` (without contacting
  it), a whole drive, your home folder and its own data folders as its folder; a drive letter you mapped to a share is used
  as you mapped it. Projects you registered before this check are left as they are, and an import keeps a project whose
  folder is not on this PC (it says which).

## What goes out to the network

- **By itself:** while Home, an agent's chat or AI tools is open, at most every six hours, the app asks the makers of the
  AI programs you have installed whether a newer version is out. It sends nothing about you. **Check for updates of your AI
  tools** in Settings turns it off. An update runs only when you press for it, as that program's own update command.
- **When you turn it on or ask for it:** AI news, the usage readings above, webhooks you subscribe (public addresses
  only, signed, metadata only), model downloads you start, a skill you fetch from a git address (over https), voice calls
  you start (OpenAI's realtime voice service), and the model servers you set up for local models, which may be on another
  machine on your network or on a computer you connect over SSH. What your agents fetch is theirs.
- Once a day the installed app reads a small file at latticeaspect.com that names the newest version, and tells you when
  it's newer than yours. The file must carry our signature. Nothing about you is sent, and the app never downloads or
  installs a version by itself. **System** has the switch. Each address, and what is sent to it: [NETWORK.md](NETWORK.md).

## Installing

- The Setup file installs for your Windows account only, without administrator rights, always in
  `%LOCALAPPDATA%\Programs\Lattice Aspect`. It brings what the app needs to run, but no agent program: Claude Code, Codex and
  the others are the ones you install yourself.
- It is not code-signed, so Windows warns before it runs. Electron's fuses are left as they are: the app runs some agent
  command lines through Electron's own Node mode.
- It starts at login only if you tick Start at login. Uninstalling removes that entry and keeps your data
  ([TESTER-GUIDE.md](TESTER-GUIDE.md), "Where things are", says how to remove that too).
- Building it from the source runs `npm install`, which runs dependencies' install scripts and builds a native module.
- `npm audit` lists three moderate alerts in the packages this version uses (read on 2026-12-27). None is in code the app
  runs: it does not use `serveStatic` from `@hono/node-server`, and `electron-updater`, which brings the older `semver`,
  is not loaded in this Setup and never reads a version range with it.

## Reporting a problem

Do not report security vulnerabilities in a public issue or pull request.

- **How to report privately:** On GitHub, open the repository's **Security** tab and choose **Report a vulnerability**.
- **What to include:** The version (Settings › About) or commit hash, Windows version, and minimal reproduction steps using stand-in or synthetic data.
- **What to exclude:** Never include `page.key`, `delivery.key`, API keys, tokens, real session transcripts, or private user paths in a report or attachment.
