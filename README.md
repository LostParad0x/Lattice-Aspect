<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="brand/lattice-aspect-lockup-on-light.svg">
    <img src="brand/lattice-aspect-lockup.svg" width="560" alt="Lattice Aspect">
  </picture>
</h1>

<p align="center"><strong>Think freely. Build together.</strong></p>

<p align="center">A Windows workspace for your projects and the AI coding agents working on them.</p>

https://github.com/user-attachments/assets/f23f95e6-93ff-4ba6-bd1e-52c995114309

<p align="center">
  The trailer, 2:54, with music: the real app with sample data. <a href="https://latticeaspect.com/#trailer">Watch it in 4K</a>
</p>

<p align="center">
  <a href="#features">All features</a> · <a href="#install">Install</a> · <a href="#privacy">Privacy</a> · <a href="#run-it-from-the-source">Run it from the source</a>
</p>

## What it does

- **Every session in one place.** It lists your Claude Code and Codex sessions by project, shows what each one is doing,
  and lets you message them or start new ones.
- **Agents of its own.** Run Claude, Codex, Gemini, Grok, OpenCode or a local model, alone or as a team with a shared
  conversation and a task board. You set what each one may do.
- **You decide what goes in.** In a git project a team's editing agents can work in worktrees of their own, and the
  project gets only the changes you approve.
- **Your notes as context.** Point it at a folder of Markdown notes and your agents can use it.
- **Your own hardware.** Run models, pictures and video on this PC or on computers you connect.

![A team workspace: five agents, their conversation, and one agent's changes waiting for approval](brand/readme-workspace.webp)

It uses the AI tools you already have, signed in with your own accounts. It never signs in for you. Those tools belong to
their makers, who are not affiliated with this project.

**Status:** beta, Windows only. Expect rough edges, and please [report them](../../issues).

## Features

Everything in this version. *Off at first* means you turn it on yourself in **Settings › Modules**.

### Agents

- **Use the AI tools you have.** Run Claude (Claude Code), Codex, Gemini (Antigravity's `agy`), Grok, OpenCode, Hermes Agent
  or a model on your own hardware.
- **Your earlier sessions too.** Claude Code and Codex sessions from outside the app are listed by project. Read, search and
  message them here.
- **Permissions for each agent.** Set which files it may use, whether its network is off, on or asks first, and what needs
  your approval.
- **Approvals, questions and plans** show as cards in the chat, and you answer them there.
- **Model and reasoning level.** Change them from the bottom of a chat, for every AI tool that lets you choose.
- **Extra tools, one switch each.** Let a Claude or Codex agent use a browser, computer use, helper agents, your skills,
  slash commands, plugins or image generation, where its tool has them.
- **MCP servers.** Choose Off, Read, or Read and act for each agent on each server you already use. Some AI tools offer only
  Off, or Read and act.
- **Attachments.** Pick, drop or paste files into a chat, up to 25 MB each.
- **Carry on elsewhere.** When an agent reaches its limit, hand the chat to another AI tool after you confirm.
- **New versions.** The app tells you when a newer Lattice Aspect is out. You choose when to download it.
- **Tool updates.** The app says when a newer version of an AI tool is out, and most update with one press.

### Teams and swarms

- **Teams** of up to twelve agents, on different AI tools, in one shared conversation. Write to all of them or choose who
  gets a message.
- **Open floor.** Every agent on the team can answer, or pass.
- **Task board** with owners, dependencies and a "done when" list for each task.
- **Team Runs.** Agents hand each other tasks and review each other's work, within the limits you set on turns and rounds.
- **Swarm.** Describe a goal and get a suggested team and plan. Start from Build a feature, Fix open issues, Review a branch,
  Research and report or Make game art, or save a recipe of your own. Nothing starts until you press Start.
- **Watcher.** It wakes the right agents when a teammate needs you, a turn fails, an issue changes or project files change.
- **Test results.** See which tests passed or failed for each task, and who ran them.

### Code changes

- **A work folder for each editing agent.** In a git project a team's editing agents can work in git worktrees of their own,
  apart from your copy.
- **Review before anything goes in.** Include or leave out each file, or parts of a file where that is reliable.
- **Safe merging.** Changes are merged with your own uncommitted work. If they conflict, nothing is written.
- **Diff review** of a project's uncommitted and staged changes, with its Git status.

### Workspace

- **Home.** See who is working, who needs you, your open issues, projects, to-dos and usage, and pick up where you stopped.
- **Panels you arrange.** Dock, split, tab, float and resize any tool, undo a layout change, and save layouts as templates.
- **Several monitors.** Move a tab or a whole workspace into its own window, and save where the windows go.
- **Command palette.** Press **Ctrl+K** to find projects, chats, notes and commands, or to search inside conversations.
- **Explorer and editor.** Browse, create, rename and move files. Edit text and Markdown with a preview and saved drafts.
- **Terminal.** PowerShell in a project folder. It keeps running until you end it.
- **Browser.** A web view for research and previews, apart from your own browser's sign-ins.
- **Media.** Look at pictures, video, audio, PDFs and 3D models (STL and 3MF), and compare pictures side by side.
- **Canvas.** Your agents and projects as cards, with the links and handoffs between them.
- **Tasks, reminders and quick notes.** Checklists that link to projects, files and chats, with Windows reminders.
- **AI news.** Headlines on Home from the feeds you choose. It reads nothing until you turn it on there.

### Notes and memory

- **Your notes folder.** Use Markdown notes you already have, an Obsidian vault included, or start a new folder.
- **Access you control.** Choose what each agent may read and write.
- **Review of note changes.** Approve or discard what agents changed. If the notes are in git, each approval is one commit.
- **Memory.** Search your notes and decide on the memory changes your agents suggest.
- **Graph.** A 3D map of the links in your notes, or of a project's code. The code map needs the Graphify command line.
- **Project overview.** Each project's agents and activity, with a summary an agent writes when you ask.

### Issues and releases

- **A board for each project,** from first report to fix. File an issue from the board, a chat, a team's task or your phone.
- **Work on this** turns an issue into a task on a team's board.
- **Fixed and checked are kept apart.** An agent's report, a check the app ran and your own approval are separate steps.
- **Releases.** Record versions and builds, see which build has which fix, and make release notes. It publishes nothing.

### Activity and usage

- **Live Activity.** See what your agents read, search, change and run, with the evidence behind each step.
- **Usage.** Eight views: Overview, Activity, Projects, Agents, Models, Allowances, Costs and Compute. Filter by project, AI
  tool, model or agent, and compare models or days.
- **Limits.** See what is left for Claude, Codex, Grok and Antigravity and when it resets. You get a notice at 80% and 95%.
  Reading them from a provider is off until you turn it on.
- **Paid use.** The app says when Codex credits or Claude extra usage are paying instead of your plan.
- **Notifications.** A Needs you list in the app, and Windows notifications for questions, replies and failures.
- **System.** The app's health, and this PC's processor, memory and disk.

### Models, pictures and video on your own hardware

- **Can it run here?** See whether a model fits your graphics card and memory, and how that was worked out.
- **Set up a model in one flow.** Choose a model and how much text it can hold, then download and start it.
- **Find a model** on Hugging Face by name or link, with speed and memory figures from this project's own tests where it has
  them.
- **Model servers.** The app installs llama.cpp for Vulkan, CUDA or ROCm, and works with Ollama, LM Studio, vLLM and Strata.
- **Creative Studio.** Make pictures and video with ComfyUI, start from a picture of yours, and keep the results in a gallery.
  It finds ComfyUI or installs it for you.
- **Advanced Workflow Editor.** ComfyUI's full node editor inside the app.
- **Your other computers.** Use the models and graphics cards of a Linux computer you reach over SSH, for agents, pictures and
  video.
- **For agents too.** They can use the same picture and video tools, and suggest models for you to approve.

### Voice

- **GPT-Live calls.** Talk to the app on your own ChatGPT plan, with no API key: open things, hear progress, create tasks and
  direct agents. You confirm every change. They need Codex signed in with ChatGPT and
  [Hermes Agent](https://github.com/NousResearch/hermes-agent) installed, and your speech goes to OpenAI during the call.
  Turn calls on in **Settings › Remote and voice**.
- **Voice talk** (*off at first*). The same kind of call without Hermes Agent, heard and spoken on this PC. Codex, Claude or a
  local model thinks, and a speech engine you choose answers.
- **One-press setup** for Voice talk finds or downloads the speech models that fit your PC, and tells you the size first.

### Other people and devices

- **Shared projects** (*off at first*, and still early). Invite people to a project, each in their own Lattice Aspect. You
  share a room, tasks, documents you edit together, files, proposed code changes and calls. Traffic between you is encrypted
  and there is no server of ours.
- **Shared computers.** Let one person in a shared project use the computers you choose. You can stop a job or stop sharing
  at any time.
- **Phone and tablet** (Remote door, *off at first*). Open your workspace from up to ten devices you pair, through your own
  Tailscale network.
- **MCP gateway** (*off at first*). Let an outside assistant connect to the app. It is a separate program, and this beta does
  not start it for you.

### Make it yours

- **Set up** finds the AI tools on your PC, checks their sign-ins and can guide you through your first project.
- **Themes.** Signal, Constellation, Ember, Paper and Contrast, or your own in Theme Studio, with readability checks.
- **Settings for comfort.** Interface scale, text size, transparency and motion.
- **Modules.** Turn off the parts you don't use. Their data stays.
- **Backup.** Save your projects to a file, and bring them back from it.

## Privacy

Lattice Aspect is a local program. Its service listens on `127.0.0.1` only, and there is no telemetry and no crash
reporter. Two checks run by themselves. While Home, an agent's chat or AI tools is open, at most every six hours, it asks the
makers of the AI programs you have installed whether a newer version is out. **Check for updates of your AI tools** in
Settings turns it off. Once a day the installed app also reads a small signed file at latticeaspect.com that names the newest version of Lattice
Aspect; its switch is in **System**. Everything else waits until you turn it on
or ask for it. [docs/NETWORK.md](docs/NETWORK.md) says what each feature sends, to where and when.

It runs AI agents as you, on your files. Read [docs/SECURITY.md](docs/SECURITY.md) before you trust one with your work.

## Install

You need Windows 11 and at least one AI coding tool, installed and signed in: Claude Code, Codex, Antigravity's `agy`
(Gemini), the Grok CLI, OpenCode, or a model server on this PC. Agents that edit in work folders of their own also need Git
for Windows; if it is missing, **Set up** in the app links to it.

Download `Lattice-Aspect-Setup-<version>.exe` from [Releases](../../releases) and run it. It installs for your Windows
account only and needs no administrator rights.

The beta is unsigned, so Windows may warn you first: choose **More info**, then **Run anyway**. Where Smart App Control is
on, Windows blocks it with no way past.

## Run it from the source

You need:

- **Windows 11.** Other Windows versions, macOS and Linux are untested.
- **Node.js 22.13 or later** and **Git**.
- **At least one AI coding tool, installed and signed in**: Claude Code (`claude`), Codex (`codex`), Antigravity's `agy`
  (Gemini), the Grok CLI, OpenCode, or a model server on this PC.

```bash
npm install
npm run build
npm start
```

It prints a link, `[agentic-os] open http://127.0.0.1:4871/api/page/enter?code=…`. Open it in your browser. The code is new
on every start, and the bare address only shows a screen asking for that link. A first-run guide walks through the rest;
[docs/GETTING-STARTED.md](docs/GETTING-STARTED.md) has it step by step.

`npm run app:build:v2` makes the Windows desktop app's installer; it needs Rust as well
([CONTRIBUTING.md](CONTRIBUTING.md), "Set up"). An installer you build yourself is unsigned, so Windows warns about it.

## Options

Start the app with `npm start -- [--data <dir>] [--port <n>] [--root <dir> ...]`, or use environment variables:

| Option or variable | Default | Meaning |
| --- | --- | --- |
| `--data`, `AGENTIC_OS_DATA` | `data/` in the checkout | Where the app keeps its state and its `config.json` |
| `--port`, `AGENTIC_OS_PORT` | 4871 | The service's port |
| `--root` (repeatable), `AGENTIC_OS_ROOTS` | none | Extra folders the app may read |
| `AGENTIC_OS_VAULT` | none | A folder of notes; it comes before the one chosen in the app |
| `AGENTIC_OS_OWNER` | none | Your name, as the app and its agents use it |
| `AGENTIC_OS_CLAUDE_BIN`, `AGENTIC_OS_CODEX_BIN` | `claude`, `codex` | Where the command lines are |

A `config.json` you write yourself must say `"configVersion": 1`. The other settings and the optional modules:
[docs/MODULES.md](docs/MODULES.md).

## About the name

Lattice Aspect was called Agentic OS until November 2026. The package, its environment variables and some folders keep
that name so existing installs carry on ([docs/BRAND.md](docs/BRAND.md)).

## Contributing and support

Bug reports and ideas are welcome in [Issues](../../issues). Code contributions are not open yet:
[CONTRIBUTING.md](CONTRIBUTING.md) says why and how to build and test.

## Licence

Lattice Aspect
Copyright (C) 2026 The Lattice Aspect Authors

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General
Public License as published by the Free Software Foundation, version 3 of the License, with the additional permission
stated in the LICENSE file.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied
warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General Public License for more
details.

See [LICENSE](LICENSE) for the full text and the additional permission for the Claude Agent SDK.
[Third-party notices](THIRD_PARTY_NOTICES.md) list the licences and attribution for code and data from other projects.

Lattice Aspect™ and the Lattice Aspect emblem are trademarks of the Lattice Aspect Authors. The licence above covers the
software, every copy of it. It does not grant any right to use the Lattice Aspect name or emblem, except to say truthfully
that your work is based on Lattice Aspect.

## Security

Please do not report a security problem in a public issue. [SECURITY.md](SECURITY.md) says how to report one privately.
