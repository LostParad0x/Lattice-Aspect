# Working in this repository

Lattice Aspect is a local workspace for AI coding agents: a Node 22 and Hono service on 127.0.0.1 (`server/`), a React and
Vite page (`client/`), an Electron desktop app (`desktop/`), a Rust process broker (`native/`) and code they share
(`shared/`). The package keeps its earlier name, `agentic-os`; in anything a person reads, write Lattice Aspect.

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. Its house rules bind agents too. Also:

1. Run `npm run check:changed` after a change and `npm run check:fast` before you hand it over. Say what you ran and
   what failed.
2. Never test against a person's running app, real sessions or real data folder. Use a data folder and port of your own.
3. Never start a real agent, send into a real session or open `claude://` or `codex://` links unless the person asked.
4. Never open sign-in files (`~/.claude/.credentials.json`, `~/.codex/auth.json`) or a data folder's `page.key`.
5. Stop only processes you started, by process ID, never by name.
6. Do not commit or push unless the person asked.
