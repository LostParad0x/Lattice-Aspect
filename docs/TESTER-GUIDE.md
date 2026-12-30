# Trying Lattice Aspect: installing it, and telling us what you found

Thank you for trying Lattice Aspect. This page covers installing the beta, where your data is, and how to tell us what you find. What you note stays
on your PC until you send it yourself: the app has no telemetry and sends no report, crash log or usage figure anywhere.

## Installing it

You need Windows 11 (nobody has tried this beta on Windows 10) and at least one AI tool with your own account, such as
Claude Code or Codex. The app can point you to its maker's install page. You don't need Node or anything else to build with.

1. Download `Lattice-Aspect-Setup-<version>.exe` from [Releases](https://github.com/LostParad0x/Lattice-Aspect/releases) and
   run it. This beta is not signed, so Windows may say **Windows protected your PC**: choose **More info**, then **Run
   anyway**. The release page lists the file's SHA-256 if you want to check it first (`Get-FileHash <file>` in PowerShell).
   If Windows says **Smart App Control** blocked it, stop there: Windows can't let a single app through, and you shouldn't
   turn off your protection for this.
2. It installs for your Windows account only and needs no administrator password.
3. Install [Git for Windows](https://git-scm.com/downloads/win) too. The setup guide, agents without a project, team
   worktrees, shared projects and notes history use it. If Lattice Aspect was open meanwhile, close and reopen it.

Once a day Lattice Aspect asks latticeaspect.com whether a newer version is out, and tells you in the top bar. You can
switch that off in **System**. It never downloads or installs one by itself: open the download page, get the newer Setup, then:

1. Quit Lattice Aspect first: right-click its icon in the tray, near the clock, and choose **Quit**. Closing the window may
   only minimise it to the tray.
2. Run the newer Setup over the old one. Your data stays.

## Before you start an agent

An agent runs as you. **Project Restricted** keeps Claude and Codex agents to the project's folder. An agent with any other
permission, and every agent on another tool, can read and change any file your Windows account can. Try the app on a
project you have a copy of.

## Where things are

| What | Where |
|---|---|
| The app | `%LOCALAPPDATA%\Programs\Lattice Aspect` |
| Your data: projects, conversations, issues, settings | `%LOCALAPPDATA%\Lattice Aspect\data` |
| The copies of your project agents work in, and the work of agents that have no project | `worktrees` and `work` in `%USERPROFILE%\Lattice Aspect` |
| The window's own settings, and the start log | `%APPDATA%\Lattice Aspect` |
| Models you downloaded, and the engines that run them | `Lattice Aspect` in your home folder (`%USERPROFILE%\Lattice Aspect`), unless you chose another folder |
| Issues an AI assistant leaves for your board and, if you turned on the MCP gateway, its settings and keys | `%USERPROFILE%\.agentic-os\release` |

**To remove it**, quit it from the tray icon, then uninstall Lattice Aspect in Windows' Settings, Apps. Your data is kept, so
a later install finds it again. To remove that too, delete these after uninstalling:

- the `Lattice Aspect` folders in `%LOCALAPPDATA%` and `%APPDATA%`;
- the `Lattice Aspect` folder in your home folder. Downloaded models can be many gigabytes. An agent's work you never brought
  into your project is in there too;
- the `release` folder inside `.agentic-os` in your home folder. If nothing else is in `.agentic-os`, delete that too.

Uninstalling never touches your projects' own folders.

## If it doesn't open

Open an issue on [GitHub](https://github.com/LostParad0x/Lattice-Aspect/issues) and attach
`%APPDATA%\Lattice Aspect\logs\start.log`. It says what the last starts did and what
stopped them. It has no conversations or prompts, and your home folder and anything that looks like a key are taken out.

## While you try it

Write down anything that is broken, confusing or slow, and anything you liked. The easiest place is the app's own
**Issues** board (in the navigation, or **Ctrl+K** and type Issues). It is on in a new install. An issue belongs to a
project, so add one first. Until then, keep plain notes.

- One issue per finding. A short title, then what you did, what you expected and what happened instead.
- Copy any message the app showed **word for word**. A screenshot helps (Windows: **Win+Shift+S**): paste it, or drop
  a file, onto the issue and it is kept as evidence.
- Say which screen you were on (Home, Agents, Local models, Settings and so on).
- If something looks wrong in general, **System**, **Health** lists what the app checked and what it found; a
  screenshot of it is useful.

## Sending it back

Open an [issue on GitHub](https://github.com/LostParad0x/Lattice-Aspect/issues), one per finding. Everyone can read it, so
read the next two sections first. A security problem goes to **Report a vulnerability** on the repository's **Security**
tab instead, which only we see.

If you kept your notes on the app's own Issues board, its toolbar's export button (**Export these issues as a bundle…**; or
Ctrl+K, "Export issues as a bundle…") saves the ones you tick as a zip, with a short summary (`BRIEF.md`) and the evidence
you chose. Open it, then copy what you want into the GitHub issue.

## What to mention once

- The version of Lattice Aspect, shown in **Settings › About**. Mention it again after you install a newer one.
- Windows version (Settings, System, About), and whether the PC has a graphics card of its own (which make and how much
  memory, if you know).
- Which AI tools you have signed in (Claude Code, Codex, others), and with which kind of account (a subscription or an
  API key). Never send a password, key or sign-in file.
- How you installed it, and roughly how long the install and the first start took.

## Before you send anything

Read what you are about to send. Screenshots, attached files and copied messages can show folder paths with your
Windows user name, project names or file contents. Remove or blur anything you would rather not share.

## What the app reaches on the internet

**Two checks run by themselves.** Once a day the app reads a small signed file at latticeaspect.com that says which version
of Lattice Aspect is newest; switch it off in **System**. And while Home, an agent's chat or AI tools is open, the app asks the makers of the AI programs
you have installed (Claude Code, Codex, OpenCode, Antigravity, Grok, Hermes) whether a newer version is out. It asks at
most every six hours and sends no information about you. To turn that one off, use **Check for updates of your AI tools** in
Settings. An update itself runs only when you press for it, and it is that program's own update command.

**Some screens read something when you open them.** Local models' **Find a model** reads a starting list from Hugging Face,
and Image and video looks up ComfyUI's releases on GitHub when its install card first shows.

**The rest is what you ask for.** The one-press model setup downloads the engine from GitHub and the model from Hugging
Face. Your agents talk to their own makers' services, as they do outside Lattice Aspect.

The checks and the screens above send nothing you wrote in the app, except the words you type into a search.
