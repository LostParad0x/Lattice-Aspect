# The sample setup

A complete, invented setup for a stand-in server (upgrade plan 5.3, 2026-11-10), so screens that need sessions, a team
and usage can be looked at without anyone's real data. The QA stand-ins before it started with a project and nothing
else, which made session-dependent screens impossible to check. It is not in the product: there is no "try with
sample data" button.

## What it writes

`node scripts/seed-sample.mjs <empty folder>` (at most five minutes) writes, all inside that folder:

| Folder | What |
|---|---|
| `projects/lantern`, `projects/tidepool`, `projects/field-notes` | Three projects, each a small real git repository with a commit or two |
| `vault/` | A starter vault (`server/vault/starter.ts`) with a note per project, a decision and a timeline month |
| `data/` | The app's data folder: `config.json` naming the vault and its layout, the projects, a finished first-run setup, a team of three managed agents (made through the app's own services, never started, nothing sent), two to-do lists, two notes and six hours of usage readings for two tools |
| `home/` | The session stores the app reads: six sessions as fixture transcripts (Claude Code and Codex): one working, two waiting on the user, two finished, one failed |
| `indexes/`, `worktrees/`, `attachments/` | Where the app would write those, so nothing goes outside the folder |
| `sample.json` | What was written and the environment a stand-in sets |

Every name and line is invented. It refuses a folder that is not empty, or a file, and checks each path it writes is
inside the folder. The code is `server/sample/seed.ts`; `server/__tests__/sample-setup.test.ts` seeds a temporary folder
and starts the app's test harness on it to prove the agents list, Home's projects and the team read what was seeded.

The working session reads as working for 20 minutes after seeding (the app's own rule for an open Codex turn); seed a
fresh folder for a later check.

## Start a stand-in on it

```
node scripts/seed-sample.mjs --serve <sample folder> [--port <n>] [--minutes <m>]
```

It runs the real service from this checkout on `127.0.0.1` and a free port (never 4871, the owner's app), reading only
the sample: its data folder, vault and session stores. Every AI tool's program name is a stand-in, so none is found and
none is run; no model server is asked; nothing starts by itself. It stops after `--minutes` (60 by default, at most 480)
or on Ctrl+C, and writes `stand-in.json` in the sample folder with its address and when it stops.

The page comes from this checkout's `dist/`. In a worktree, build it there first under the lease
(`node scripts/job.mjs run --class exclusive --label "<who> build" -- npm run build`); never build in the main checkout,
whose `dist/` the owner's app serves. Without a build the service still answers its API, which is enough for scripted
checks. Open the address it prints: the link carries this start's entry code, so the page can make changes.

For screenshots, drive that address with the QA helpers in `qa/` (gitignored; complete only in the main checkout), as
for `qa/fake-server.mjs`.
