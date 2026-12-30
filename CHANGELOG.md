# What's new in Lattice Aspect

<!--
Written for the people using the installed app, in plain words. scripts/share-release.mjs refuses to publish a
version without a section here, and that section becomes the release notes, the text in the "Restart to update"
prompt and the "What's new" screen after the update. Newest first; one "## <version> (<date>)" heading per release.
-->

## 1.0.0-beta.18 (2026-12-27)

- Lattice Aspect tells you when a newer version is out. Once a day it reads a small signed file at latticeaspect.com. It sends nothing about you and never downloads a version by itself. System has the switch.
- Settings › About links to the source code of the version you have, and to the page where you can report a problem.
- Antigravity's usage goes quiet about an hour after you last used Antigravity. Run agy once to bring it back. Before, the app renewed that sign-in itself; now it renews none, for any AI tool.
- When a Codex agent needs to run a command or change a file outside its sandbox, you can now allow it once. Before, you could only say no. Project Restricted agents still can't leave their folder.
- Swarm lists an agent that is waiting for your OK under Needs you, and you can decide there.
- Codex agents that edit in a copy of your project can work in their sandbox again. Before, Codex's sandbox would not start in the folder we kept those copies in, so every command had to ask. New copies go in Lattice Aspect in your home folder. Older ones stay where they are.
- Swarm and Usage count the tokens Codex agents use. Before, they always showed none.
- The guides are written for people who download the app from GitHub.
- This beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.17 (2026-12-23)

- Usage tells you when you've moved from your plan to paid use. If your Codex limit is used up and your credits are paying, the side bar, Home and Usage say so, with the credits you have left and when your plan starts over. For Claude's extra usage you see what you've spent of your monthly limit.
- When you carry a chat on with an agent that is on paid use, Lattice Aspect says so before you confirm.
- Find a model now knows how 567 more model builds did in our own tests, on two large NVIDIA cards (96 GB and 80 GB).
- If we never tested the version of a model you picked, its page shows the closest version we did test and names it. Before, it only said "Not measured".
- GPT-Live voice calls work in the installed app. Setup had left out the part that runs them. They need Hermes Agent, and Codex signed in with ChatGPT.
- The Voice panel has a "Calls use" choice between GPT-Live and Voice talk. Before, GPT-Live could only be picked in Voice settings, and setting up Voice talk moved calls away from it.
- GPT-Live calls start with Codex 0.180. That version closed at once on a setting Codex had renamed, and the app waited 25 seconds before it said the call had failed.
- Set up voice downloads the speech files their publishers offer now. Before, it refused a file once its publisher had updated it, and setup failed.
- In Voice settings you pick the brain's model from a list with its version, such as Opus 5.6 or Fable 5.2. Before, a new install asked you to type the model's name.
- If a voice download fails, your calls stay on GPT-Live. Before, setup moved them to Voice talk before its files were there.
- Creative Studio has two video models for a 16 GB graphics card: Wan 2.2 5B, and LTX-2.3, which also makes the sound. MiniMax H3, its only video model before, now has a smaller set of files (37 GB in place of 56) for cards under 32 GB.
- Creative Studio has three more video models with sound: LTX-2.5, FastH3 and Kandinsky 6.0 Lite. We made a video with FastH3, Kandinsky, LTX-2.3, Wan and the smaller MiniMax H3 on a 16 GB NVIDIA card. We have not run LTX-2.5 yet, and its card says so.
- Video models leave more of the PC's memory free. LTX-2.3 and Kandinsky ran out of it on a PC with 64 GB and other programs open; both now finish there.
- A picture or video can take up to 2 hours. Before, Creative Studio stopped it after 20 minutes.
- Every picture and video model has one button that does all of its setup. On a PC with no ComfyUI, the free program these models run in, the button sets ComfyUI up first, then downloads the model. The same goes when the ComfyUI it knew is no longer on the PC. Before, the card only said "Needs ComfyUI" or "Not checked yet" and had no button.
- Kandinsky needs an add-on for ComfyUI. Its Download button installs the add-on and what it needs, along with the model.
- LTX-2.5's files need a free Hugging Face account that has accepted Lightricks' terms. You connect it once, on the model's card.
- MiniMax H3 and FastH3 need MiniMax's permission first in the United States, the European Union, the United Kingdom and South Korea. Their cards say so and link MiniMax's request form.
- A model download still works after its publisher renames the repository. Before, it stopped with an error.
- Creative Studio lists first the models we have tested on a card like yours, and opens on one of them.
- This beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.16 (2026-12-23)

- Change an agent's model and reasoning level from the bottom of its chat, for every AI tool that lets you choose. If the agent is replying, the change starts with your next message.
- Team and agent chats show what people and agents said and did. The technical readouts are gone.
- Home and your agents' chats tell you when a newer version of Claude Code, Codex or another AI tool on your PC is out. Press Update and the tool updates itself. Hermes you update yourself in a terminal. To turn the check off, use Check for updates of your AI tools in Settings.
- Messages in a team chat no longer disappear when agents had many turns with nothing to say.
- Claude agents start on PCs where Windows shortens your user folder's name, for example when it has a space in it.
- When two of your model servers have the same model, the agent uses the one you picked.
- Setup says how to sign in to each AI tool and can open a terminal for it.
- Click a teammate to open its chat. In a swarm, See changes opens what that agent changed.
- Uninstalling Lattice Aspect also removes it from the apps that start with Windows.
- This beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.15 (2026-12-23)

- The licence, the GNU Affero General Public License version 3, now covers every copy of Lattice Aspect, betas included. Setup, the note beside it and Settings › About say so. The earlier "do not share" note is gone.
- This beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.14 (2026-12-23)

- On a new PC, the first screen starts with the question that matters: do you use Claude or ChatGPT? The tools it didn't find are one line, not a list.
- If Lattice Aspect can't open, it tells you where it wrote down what happened, so you can send that file. It holds no conversations, and your home folder and keys are taken out.
- Local models tells you when your graphics card is only busy, with a game for example. Close what is using it and press Check again. Before, it said you needed a bigger card.
- Find a model now knows how 113 more model builds did in our own tests on a 32 GB AMD card: speed, memory and how long a text they could read back exactly.
- Agents without a project keep their work in a folder of the app. Before, it was in Windows' temporary folder, which Windows can empty. Work already there stays there.
- Agents no longer need a Microsoft runtime that a new PC may not have.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.13 (2026-12-22)

- Make pictures and video on another computer of yours. In Creative Studio, choose the computer beside Run on. The result comes back to this PC, and nothing of it stays there.
- Lattice Aspect sets up what that computer needs. In Local models, Other computers, press Set up under Pictures and video. It tells you the size of the download first. For now it has to be a Linux computer you reach over SSH.
- Let someone in a shared project use your computers. In the project, open Computers and press Share my computers. Choose the person, the computers, and whether they may use them for words, pictures or video. Being in the project gives no access by itself.
- You see what runs for someone else. You can stop one job or stop sharing, and your own work goes first.
- Wherever a model runs on someone else’s computer, Lattice Aspect says what its owner can see.
- After this update, press Update the helper for each computer you connected.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.12 (2026-12-22)

- Agents only reach the model you chose on another computer. If another model server takes its port, Lattice Aspect says so and sends nothing to it.
- Switching models on another computer stops only the ones you agreed to stop. If something changed there meanwhile, nothing is stopped and you are asked again.
- Before starting a model there, Lattice Aspect looks at the graphics card again. It asks you first if the card is in use, may still be filling up or can’t be read.
- A model server that keeps failing is left alone until you choose Start again.
- When Lattice Aspect clears an old working copy, it deletes only the files it has checked. Anything written at the last moment stays, and so does the copy.
- After this update, press Update the helper for each computer you connected.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.11 (2026-12-22)

- You choose the tools in the sidebar. Press Edit the sidebar at its foot to add a tool, take one out or change the order. Your choice is kept.
- Use the AI models on another computer. In Local models, open Other computers and connect a Linux computer you already sign in to over SSH. Your agents and files stay on this PC; what an agent reads or writes on such a model goes to that computer.
- See that computer’s graphics cards, processor and memory, and start, stop or switch its models from here. If another program is using the graphics card, Lattice Aspect asks you first.
- Lattice Aspect puts one small helper file on the other computer, only when you choose Set up the helper. Remove takes it away again.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.10 (2026-12-21)

- Each agent gets its working copy when it needs one. Lattice Aspect no longer makes spare copies of your projects in advance, so it writes much less to your disk at each start and quits sooner.
- When Lattice Aspect clears an old working copy, it checks for anything you or an agent left there, including ignored files and new commits. If it finds something, it keeps the copy.
- If an earlier working copy is in the way of a new one, the message says where it is and what to do.
- Usage carries on as soon as you choose Release after a pause. The overview now says what it counts.
- Search in Issues stays usable when the panel is narrow.
- Messages about attachments, drafts, files, notes and workspaces explain how to fix the problem.
- This version includes security updates for several of the packages it uses.

## 1.0.0-beta.9 (2026-12-18)

- System now labels the working copies Lattice Aspect keeps ready for agents. You can still remove an unused copy left by a deleted team.
- Pausing and resuming a usage check while it reviews earlier replies no longer risks counting a reply twice.
- If you haven’t made an install backup yet, System leaves that section out. It still warns you if it can’t read the folder.
- Agent and team setup messages explain which folder to choose, what permissions you can grant and how to stay within team limits.

## 1.0.0-beta.8 (2026-12-18)

- Usage reads long conversation histories faster the first time you open a workspace. It saves the totals in the background so you can keep working.
- Usage shows when it last checked the figures, even when they stayed the same. The notes explain which Gemini figures come from Antigravity.
- System shows Git checkouts when you have a project or agents sharing a folder. It leaves out tools for people building the app.
- If the app closes while deleting an undo copy, it finishes the deletion on the next start after checking the files.
- Messages explain what to check when you set up an agent, create a team or connect to another computer.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.7 (2026-12-18)

- Usage remembers replies for 90 days, even on a busy PC. It checks archived Codex conversations and includes token counts from Antigravity transcripts. You can see how many conversations had no readable transcript.
- Home keeps the usage report it already has when the figures haven’t changed.
- Recovery keeps the ten most recent usable undo copies. You can delete a copy after confirming, including a damaged one.
- New agent starts with an installed AI tool when you haven’t chosen one yet. It keeps your last choice and any draft you already started.
- Hover over a shortened project name to see the full name. Software updates shows when daily checks aren’t available.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.6 (2026-12-17)

- With Antigravity usage turned on, a new workspace can check the installed version of agy before your first conversation. When Google reports separate limits for Gemini and Claude, the toolbar shows each limit by name with its own reset time.
- New agent explains which extra folders Claude and Codex can use. OpenCode’s Trusted option explains how the app handles each request.
- Usage explains when your first figures will appear and what to try if your filters or dates hide them. Importing one row now shows “1 new row”.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.5 (2026-12-17)

- Home shows a Usage summary once there’s activity to show. Select Explore to see the details.
- In Usage you can compare models, choose dates and filter replies by project or AI tool. You can also import a summary file and remove it later.
- Usage can include replies from this PC’s OpenCode history. It reads counts without copying messages and skips replies that may already be counted.
- Clearer instructions explain what agents can do, which folders they can use and when they need your approval.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.4 (2026-12-17)

- Backups and Undo keep the message files they need. If a file is missing or damaged, Lattice Aspect explains why it cannot restore that copy and leaves your database in place.
- After a restore or Undo, later messages stay visible with a note showing which ones fall outside the restored database. The agent still remembers them through its provider conversation.
- An agent’s card now shows “working” as soon as its reply starts coming in.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.3 (2026-12-16)

- Usage shows how your AI activity changes over time. Compare projects, providers and models across eight views.
- You can start agents again after restoring or undoing a backup, even if the team kept working after the backup was taken. Keep restored data in this version or newer.
- Creative Studio warns you when Windows is close to its memory limit. You can choose to stop a render at that limit in the server profile.
- Quit gives open drafts a chance to save and skips the wait when the workspace is still starting.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.2 (2026-12-16)

- Lattice Aspect opens and quits faster. Panels stay steady at 125% scale, and notices about newly opened tools leave the panel controls clear.
- Home follows your workspace theme. When you create a team, the project you are working in is selected first.
- If a large video model fails to load, Creative Studio shows how to reduce overlapping transfers in Servers.
- The health check now tells you when the MCP gateway module is on and no gateway has connected yet.
- This private beta is unsigned. Windows may warn you before installation.

## 1.0.0-beta.1 (2026-12-15)

- This is the first private beta of Lattice Aspect: one place on your own PC where you and the AI agents you already use work on your projects together.
- It works with the tools you have installed and signed in to: Claude Code, Codex, Gemini, Grok, OpenCode and Hermes, and with models that run on your own PC.
- Start with one agent in a project folder. Then put several in a team, where they talk to each other and to you, and you decide what each one may read, change and run.
- You can quit at any time. Your conversations, teams and files are there when you come back, and nothing is sent again by itself.
- It installs beside an earlier copy and leaves that copy's data alone.
- This beta is not signed yet, so Windows warns you before it installs.

## 0.5.1 (2026-11-23)

- Shared projects: after the app restarts, a PC that hosts a project is reachable again by itself, on the same port as before, so the people in it reconnect without doing anything.
- If one of the PC's network addresses cannot be used, the app listens on the others instead of on none.
- Copy a reconnect link now gets the PC listening first when it was not.
- In a wide window, a shared project's first tab starts under its header instead of in the middle.

## 0.5.0 (2026-11-22)

- Shared projects: work on a project with another person, each in your own Lattice Aspect. Share a project, send the invite code or link, and they paste it into Join. It starts switched off: turn it on in Settings under Modules, then restart.
- While you share, the app asks your router to let invited people reach your PC, and stops when you stop sharing. Nothing else is opened, and you can switch this off under Connection, Advanced.
- A shared project has its own room for messages, tasks and decisions, documents you can edit together, source proposals with review, shared files, notes, calls, and a place to manage who can do what.
- Only the people you invite can connect, and what travels between you is encrypted. Each person's own notes stay private.
- This is its first release: it has been tried between two copies on one PC, not yet between two homes.
- Local models now has its own place in the side bar, with a one-press setup, and there is a new Image and video tool for ComfyUI.

## 0.4.0 (2026-10-31)

- Voice calls with your agents, using your own OpenAI key. They start switched off: set them up, with the limits you want, in Settings under Voice.
- You can give each agent more of Claude's or Codex's own tools, such as a browser, skills or subagents. Every one is off until you turn it on for that agent, and the app shows which have been proven to work.
- A redesigned workspace: agents along the top, tabs for what you have open, and a new side bar.
- The Explorer can rename and move files and send them to the Recycle Bin, and you can review an agent's changes as a diff.
- The Tasks tab shows an agent's plan as it works.
- Weekly usage appears in the Pinned section of the side bar, for the runtimes that report it.
- Agents now go by their runtime everywhere: Claude, Codex and Gemini.
- You can now turn on managed agents and teams from the app. The New managed agent form asks which account Codex or Claude should run on, and you can change it there.
- The app now shows its real version number in System and the status bar.

## 0.3.0 (2026-10-28)

- A simpler layout with one navigation down the side. Modes and layout options are in the workspace card's menu, and "Add a tool" at the bottom opens more panels.
- Search sits in the middle of the top bar, and a panel's buttons only show on the panel you're using.
- You can remove an agent from the navigation: open its menu and choose Remove. It asks you first.
- Plainer wording and less clutter: fewer starting points, clearer turn counts for team runs, and one provider choice when you add an agent.
- A new look called Signal: violet light on dark glass, with gentle motion that switches off when Windows is set to reduce motion.

## 0.2.1 (2026-10-27)

- Updates are now checked against the sender's signature before they install, so only updates they made can run.
- After each update, a "What's new" screen shows what changed.
- The app now uses its own port (4881), so it can run next to another copy of Agentic OS on the same PC.

## 0.2.0 (2026-10-27)

- First release of the installable app: one installer, no Node, Git or setup needed.
- A guided tour opens the first time, and again from Settings or Ctrl+K "Getting started".
- The app checks for updates every few hours. When one is ready it asks you to restart, and keeps your data.
- Updates are only installed when they are signed by the person who sent you the app.
