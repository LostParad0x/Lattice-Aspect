# Getting started with Lattice Aspect

Lattice Aspect is a local workspace for your projects and the AI coding agents working on them. It lists your Claude Code
and Codex sessions by project, shows what each one is doing, and lets you message them or start new ones. It runs on
your own PC and only listens on `127.0.0.1`, so nothing is reachable from your network unless you turn that on.

**Did you download the Setup file?** Then this page is not for you: read [Trying Lattice Aspect](TESTER-GUIDE.md), which
covers installing, where your data is and how to remove the app. This page is for running it from the source code.

This guide gets you from a fresh checkout to a working app in about ten minutes.

## 1. What you need

- **Windows 11.** That is the tested platform. Windows 10 is untested, and so are macOS and Linux, where the web app may work.
- **Node.js 22.13 or later.** Check with `node --version`. (From 22.13 Node's built-in SQLite, which reads Codex's
  thread index, needs no flag, and the PDF preview's pdf.js asks for it.)
- **Git.**
- **At least one coding agent CLI**, signed in with your own account:
  - [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`), or
  - [Codex](https://github.com/openai/codex) (`codex`, any recent release: Lattice Aspect checks what each Codex offers the
    first time it runs it, not its version number, and says what is missing if an agent cannot start).

  Sign in through your own CLI. In Lattice Aspect, press **Use my Claude subscription** for your Claude Code plan
  or **Use my ChatGPT sign-in** for Codex. This saves the account choice for managed agents, teams and the setup guide.
  Turns count against the plan you chose. You can also choose a separately billed API key. Saving the choice starts
  nothing. You can undo it with **Change › Turn off**.

  Keep Claude Code up to date as you normally would; it may update itself. Lattice Aspect runs whatever release is
  installed, never refusing one for being newer: before each turn it checks that the CLI still has the options that
  turn uses. A missing option that keeps an agent's restrictions stops that agent's turn before anything is sent, naming
  it; any other is said on the card and the turn runs. Lattice Aspect's Setup file brings no Claude Code of its own, so a
  missing Claude Code stops the turn and the app says how to install it. A checkout is different: `npm install` also
  fetches the Claude Agent SDK, which carries a copy. If the Claude Code you installed cannot be driven, a checkout runs
  that turn on the SDK's copy, and the card, the activity and System › Runtimes say so. On a release its safety measurements were not made on, the agent's card says
  which of them were not measured there. Gemini (through `agy`) and Grok are checked the same way if you add them
  later.

## 2. Install

```bash
git clone https://github.com/LostParad0x/Lattice-Aspect.git
cd Lattice-Aspect
npm install
npm run build
```

## 3. Run it

```bash
npm start
```

Then open the link it prints in your browser: `[agentic-os] open http://127.0.0.1:4871/api/page/enter?code=…`. The code
is new on every start and is what lets that tab read and change anything; a link from an earlier start no longer works.
The bare address, http://127.0.0.1:4871, shows one screen asking for that link (since 2026-11-10 the app answers only its
own window and a tab opened from that link).

The first time it opens, **Set up Lattice Aspect** asks five short questions (each can be skipped) and ends on a
summary of what was set up. Then Home opens on **Start here**, with one card per first step. A **Getting started** tour
of the main features is in **Settings** (the gear) or with **Ctrl+K** and "Getting started".

On its first start the app also writes its settings file, `data/config.json`, with the version it was written at
(`"configVersion"`) and the modules a new install has off. Change settings in the app where it offers them; if you
edit the file by hand, add to what is there and keep the `"configVersion"` line.

Your data (projects, preferences, layouts, history) is kept in the `data/` folder inside the checkout. To keep it
somewhere else, start with `npm start -- --data "D:\AgenticOS-data"` or set `AGENTIC_OS_DATA`.

If port 4871 is taken, use `--port <number>` or `AGENTIC_OS_PORT`.

## 4. Add your first project

1. Press **Ctrl+K** and choose **New project** (or use the **New project** button on the Projects tool).
2. Give it a name and the folder of the project on your PC (for example `C:\Code\my-app`).
3. Save. Any Claude Code or Codex session that works in that folder now shows up under the project.

Opening, moving or closing panels in the workspace never sends or starts anything, so explore freely.

## 5. Connect your agents

The first-run setup's AI tools step lists the agent tools it found on this PC, and **Start here** on Home offers
**Set up with a guide**, an AI tool on this PC that talks you through the rest; with none found, it lists where each
comes from and a **Check again** button. Beyond that, Lattice Aspect finds agents on its own:

- **Claude Code:** it reads your sessions from `~/.claude/projects` and, if you use the Claude desktop app, its
  conversation list. Nothing to configure if `claude` is on your `PATH`.
- **Codex:** it reads `~/.codex/sessions`. Nothing to configure if `codex` is on your `PATH`.
- If a CLI lives somewhere else, point to it with `AGENTIC_OS_CLAUDE_BIN` or `AGENTIC_OS_CODEX_BIN`.

Open **Agents** to check: your recent sessions should be listed within a few seconds.

**A model on your own PC.** To run a model locally instead of (or beside) a hosted one, open **Local models** (its own
place in the navigation; on Start here, Run a model on this PC; or Ctrl+K and type Set up a local model). Its first card
says what one press will do on your PC: the model it picked for your graphics card and how fast it runs there, the
download, the free space it needs and has, and the folder it will use. Press **Set it up**: it gets the program that runs
models (llama.cpp), downloads and checks the model, saves its settings, starts it and connects it, step by step, with
Cancel at any step. Then **Open a conversation**. Nothing is installed, downloaded or started before that press. The
step-by-step walk (your graphics cards, an engine, a model that fits, a server, then a Local agent on it) and the
Hardware, Engines, Models and Servers tabs are under **Advanced**, for choosing every setting yourself. The one-press
card needs a graphics card with its own memory (NVIDIA or AMD, 8 GB or more works best); on a PC without one it says so
and points to the AI tools that run on their makers' servers, which need no card.

## 6. Optional: choose a notes vault and its layout

A vault is a folder of plain Markdown notes that you, Lattice Aspect and your agents all read: what you decided, where each
project stands, what happened when. [Obsidian](https://obsidian.md) is optional; any editor works. The app reads the
vault and changes a note only when you apply a change you approved.

**Choosing a vault.** Open **Memory** and press **Vault settings** in its header (with no vault yet, the panel offers
**Choose a vault** first). The first-run setup asks the same question once, on a fresh start.

- **Use a folder I have:** the full path of an existing folder, such as an Obsidian vault. Nothing in it is renamed,
  moved or created.
- **Make a starter vault:** an empty folder (made if it does not exist). The app writes four short notes there,
  `Start Here.md` and a guide in each of `Projects/`, `Decisions/` and `Timeline/`, and saves the layout that reads them.

**Its layout.** Your notes do not have to be laid out like anyone else's. Once a vault is saved, Vault settings lists
its top-level folders and says where things are:

- the folders for **projects** (one note per project at the top of the folder, its deeper notes in a sub-folder named
  after it), **decisions** and the **timeline**; leave one empty when your vault has no such folder;
- the **essential notes**, given to every new agent first, in order;
- **what every agent may read**: the folders or notes every agent the app runs reads with no grant, each marked
  *personal* (about you) or *shared* (how your agents work together);
- the **folders that hold project notes**: an agent reads its own active project's notes there and no other project's.
  An ending such as ` Decisions` counts only notes named `<project> Decisions.md`.

The app also suggests a layout from your folder names (a folder called Projects, Decisions, Timeline, Journal, Daily,
Start Here or Personal, with or without a number in front). It is only a suggestion: **Use this** fills the fields and
nothing is saved until you save. Below the fields, the dialog shows what an agent would read by default with the layout
you are editing, and which top-level folders it would read only with a grant you give, so you see the effect first.

Saving checks the layout against the vault: a folder outside the vault, a file named as a folder or a link that leads
out of the vault is refused, with the reason. A folder the vault does not have yet is saved with a warning and reads as
missing until it is there. Settings go to `data/config.json` (`vaultPath`, `vault.layout` and `vaultLayout`), and the
file is copied beside itself first.

**Changes apply from the next start.** Restart Lattice Aspect once after saving a vault or a layout. If `AGENTIC_OS_VAULT`
is set on your PC, it names the vault instead of the saved setting until you unset it.

Without a vault everything else still works.

### Reviewing what changed in your notes

Your agents can change notes in the vault in three ways: a proposal that waits for you, a proposal the app applies at
once (when you choose that in Settings, "Changes to your notes"), and a direct edit by an agent you set to Trusted. Every
change keeps the version it replaced. **Vault changes** (in the navigation, beside Knowledge, or "Open Vault changes"
in the command palette) shows them all without opening a file, laid out like GitHub Desktop:

- **Changes** lists each note with changes you have not approved yet, one row per note however many changes reached
  it, marked new, changed or removed, with the agents who made them. Select a note to see who changed it, when and why,
  and the diff, removed lines in red and added lines in green, unified or side by side. Proposals not written yet are
  listed at the top with **Apply** and **Reject**. A note that cannot be read at that moment (another program holds it)
  says so and cannot be approved until it can be read. A change made directly during a Trusted agent's turn is told in
  the same words as in Memory review: "by" an agent only when that agent's own tool calls named the note, every agent
  named when turns ran at once, and no author at all when nothing names one.
- Tick the notes you have looked at, write a summary (one is filled in for you) and press **Approve**, or Ctrl+Enter.
  Enter alone does not approve. Once you have started choosing, a note that arrives or changes is not ticked for you.
  **Discard changes** puts a note back as it was before the changes the app recorded, while nothing has changed it since.
- **History** lists your approvals, newest first, like commits, with the notes and the diff of each as approved.
- Keyboard: Up and Down move through the list, Space ticks a note and moves on, Ctrl+Enter approves the ticked notes.

**When the vault is not a git repository** (the usual case), Changes lists the changes the app recorded, and each diff
starts at the note as you last approved it. Approving writes nothing to your notes; it records that you have looked,
and the approval stays in Lattice Aspect. Undoing a change you approved, here or in Memory review, is listed again as a
change you put back.

**When the vault folder is a git repository**, Vault changes works as GitHub Desktop does: Changes lists every note
that differs from the last commit, and each diff runs from the last commit to the note now, so what you read is what
the commit will hold. Changes the app recorded keep their agents' names; anything else in the diff (your own edits in
Obsidian, or a program writing the file directly) is shown and labelled as changed outside Lattice Aspect. Each approval is
one git commit of exactly the text you approved, kept the moment you approve, with your summary as its message, under
the repository's own identity. A write that lands while git commits cannot get in, and other files you have changed or
staged are left as they were. While a merge, rebase, cherry-pick, revert or bisect is in progress, while HEAD is
detached (on no branch), or while a note is conflicted (a stash that did not apply cleanly, say), nothing can be
approved, and the panel says why. When git refuses (a hook, no identity set), the approval is kept, marked "not
committed", with git's message and a **Commit again** button; an approval whose commit was never made (Lattice Aspect ended
first) offers **Commit**. If you commit one of its notes yourself in the meantime, Commit again is refused rather than
taking your commit back, and the note's changes are listed under Changes again for a fresh approval. When a pre-commit
hook changes a note while git commits, History says the commit holds more than you approved. When another program holds
git's index at that moment, the commit is made and History says what a commit from GitHub Desktop or a terminal would do
until you press **Finish**. A change the app made to a note git does not track (an ignored folder, a nested repository)
is listed too, marked as kept in Lattice Aspect: approving it records that you looked, and no commit holds it. If git cannot
be read, or more than 200 notes differ, the panel says so instead of showing a clean or partial list as complete. When
the branch has an upstream, **Push** says how many commits it will send, and how many of them were not made here, and
runs a plain `git push` when you click it; if commits were made since the panel last looked, it refuses and says what
Push would now send. A remote that needs a sign-in is left to you. Lattice Aspect never runs `git init`, and never
commits to a larger repository whose top folder is your home folder or a drive's root, that has no commit yet, or that
tracks nothing of the vault. To keep approvals as commits, make the vault folder a repository of its own (in GitHub
Desktop, File, Add local repository).

## 7. Optional: the Windows desktop app

The desktop app wraps the same service in its own window with a tray icon.

```bash
npm run app:build:v2
```

It needs [Rust](https://rustup.rs) as well. Then run `Lattice-Aspect-Setup-<version>.exe` from the folder it names at the end.
It installs for your user only, without administrator rights, and is the same app the Releases page offers. An installer
you build yourself is unsigned, so Windows SmartScreen may warn you the first time.

## 8. Check that everything works

From a checkout of the repository (a share packet leaves the tests out):

```bash
npm run check:fast
```

This runs the typecheck, lint and most tests in a few minutes, and builds nothing. Do not run `npm run check` here
while the app runs from this checkout: it rebuilds `dist/`, which the running app and the desktop app serve. The full
check on a copy is `npm run check:isolated` ([CONTRIBUTING](../CONTRIBUTING.md)).

## Settings you may want

| Setting | What it does |
| --- | --- |
| `--data`, `AGENTIC_OS_DATA` | Where your data is kept (default `data/` in the checkout) |
| `--port`, `AGENTIC_OS_PORT` | Port for the app (default 4871) |
| `AGENTIC_OS_VAULT` | Your notes vault; comes before the vault saved in Vault settings |
| `AGENTIC_OS_CLAUDE_BIN`, `AGENTIC_OS_CODEX_BIN` | Paths to the agent CLIs |
| `AGENTIC_OS_ORCHESTRATION=off` | Turns off handoffs and managed agents |

Every option and environment variable, and the settings in `data/config.json`, are in the
[README](../README.md#options).

## Troubleshooting

- **No sessions in Agents:** make sure you have run at least one session with `claude` or `codex` on this PC, and that
  the CLI works from the same terminal you started Lattice Aspect from.
- **"Port already used":** another copy of Lattice Aspect or another app is on 4871. Close it or pick a different port.
- **Tests fail with timeouts on a busy PC:** run the failing file alone with `npx vitest run <file>`.

## Not covered here

- **Remote access from a phone or iPad** uses Tailscale and pairing on the PC. See
  [REMOTE-COMPANION](REMOTE-COMPANION.md).
- **Letting hosted assistants (ChatGPT, Grok) reach Lattice Aspect** through the MCP gateway needs your own OAuth issuer
  and tunnel. Most people will not need this.
- **Telling us what you found:** [TESTER-GUIDE](TESTER-GUIDE.md).

