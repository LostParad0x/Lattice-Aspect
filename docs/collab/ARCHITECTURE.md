# Shared projects: architecture record

What is built for the brief and where, decided on 2026-11-22 from the three repository maps in
`docs/collab/discovery/` (read those for paths, line numbers and helper signatures; this file does not repeat them).
Where each requirement stands: `docs/collab/LEDGER.md`. A builder who has to depart from this file writes the departure
under "Deviations" in the same commit, with the reason.

## The shape

Three pieces of code, one engine.

| Piece | Where | What it is |
|---|---|---|
| **Core** | `shared/collab/`, `server/collab/core/` | Pure TypeScript with no file, socket, clock or process access: ids, identities and delegations, roles and capabilities, the command envelope, the project log's state machine, per-recipient projection, version negotiation. Everything in it is tested with an in-memory transport and a fake clock. |
| **Engine** | `server/collab/engine/`, `server/collab/store/`, `server/collab/net/`, `server/collab/docs/` | A separate Node process, one per app. It holds the libp2p node, each shared project's SQLite store and blob store, the Yjs documents, sync, hashing and transfer. Nothing in it imports the service's context. |
| **Service side** | `server/collab/service.ts`, `server/collab/routes.ts`, `server/collab/adapters/` | The `collaboration` module inside the app's service: it starts and supervises the engine, serves `/api/collab/*`, and adapts the existing domain services (projects, rooms, managed agents, issues, worktrees, files, notifications, voice, terminal) to project commands and back. |

Beside the app: the **headless host** (`server/collab/headless.ts`, the same engine with no page and no agents unless
enabled) and the **relay and rendezvous service** (`services/collab-relay/`, its own package and Docker Compose, with
coturn for media).

The page talks only to its own service, as now (`connect-src 'self'`). Service and engine talk over the child process's
IPC channel with typed messages (`shared/collab/ipc.ts`: requests with ids and deadlines, replies, events). Peers talk
engine to engine.

## Decisions

1. **The engine is a Node child process, not an Electron utility process.** In the installed app the service runs
   inside Electron's main process, so engine work there would stall the window; and the same engine must run under
   `npm start`, in tests and on a headless host, where there is no Electron. It is spawned with `process.execPath` and
   `ELECTRON_RUN_AS_NODE=1`, owned through `runtimeJobs.own` and `trackProcess`, with a crash record like the speech
   host's, a bounded restart (three tries with backoff, then a visible stopped state) and an explicit graceful stop in
   `service.stop()`. *Deviation from the brief's default; same boundary and behaviour.*
2. **One ordered log per shared project, in `node:sqlite`** (WAL, `synchronous = FULL`, `user_version`), at
   `data/collab/projects/<sharedProjectId>/project.sqlite`: accepted events, the command outcome and deduplication
   table (written in the same transaction as the event), outbox and inbox, membership and grant views, document update
   logs and checkpoints, the work ledger, transfer state. The MCP gateway's `EventStore` is the in-repo model.
   `data/collab/schema.json` and a line in `shared/data-schemas.json` (`ignoredByOlder: true`) make an older build leave
   it alone; a store that finds itself newer than the code opens read-only.
3. **Content is addressed by SHA-256** in `data/collab/projects/<id>/blobs/`: staged under a temporary name, verified,
   then referenced. No accepted record points at an unverified blob. Chunks are 1 MiB, eight in flight per peer, four
   bulk transfers per participant (the brief's starting defaults, in one constants file).
4. **Rooms are not the shared record.** Room messages have a per-device counter for an id, are pruned, and require one
   folder for every participant. The shared conversation lives in the project log with stable message ids. For
   scheduling, each shared project has one local *execution room* holding this device's offered agents, with the local
   checkout as its folder; one new `RoomService` method accepts a host-accepted message with its stable id, its remote
   author and the host's delivery plan for this device, deduplicated by `RoomMessage.key`. Delivery then runs through the
   existing `admitReady → admit → managed.send`, so slots, pause, turn and hop limits are the existing ones. No second
   scheduler.
5. **A shared run is always a new managed session**, created under a key built from the shared run's id, so it has no
   private history. Its tools are an exclusive `sharedProjectTools` provider in `turnTools` (typed project actions;
   never the gateway, the page key or app routes).
6. **Vaults (the owner, 2026-11-22, his words in the ledger).** No vault is copied to, indexed for or read by another member
   or their agents unless its owner opts in. Each person's own agents keep their own person's vault scope in shared
   runs and fill gaps from it in what they contribute. So a shared run keeps the agent's own vault scope and its
   runtime's tools under the policy its owner offered it with; the grant its owner gave decides what a *collaborator's*
   request may make it do. Nothing an agent contributes carries the note it came from, only the contribution.
7. **Identity.** A person key and a device key, both Ed25519. The device key is the libp2p peer identity. The person
   key signs a delegation for each device (device id, validity, revocation counter). `personId` and `deviceId` are
   derived from the public keys and never change; names are labels. An agent is `(personId, deviceId, localAgentId)`.
   Private keys are kept with `SecretStore` (its own entropy label). Because DPAPI ties a key to one Windows sign-in,
   an encrypted identity backup is part of Stage 1: scrypt and AES-256-GCM from `node:crypto`, a versioned file, a
   passphrase the person chooses; restoring it authorises no old device by itself. A non-Windows headless host keeps
   its device key in a file readable only by its service account, and never holds a person key.
8. **Authorisation is capabilities.** Roles are presets over capabilities; resources carry overrides; an execution
   grant is given by a device's owner for one action, a session or the membership. Effective rights are the
   intersection of requester, agent owner's membership, resource access and local grant, computed by one function in
   the core, used by the host on every command and by the executor on every execution, and again after a reconnect.
9. **Every recipient gets a projection.** Each resource belongs to an access scope; log entries, snapshots, manifests,
   names and document updates are filtered by the recipient's scopes before they are sent, and differently protected
   material is in different Yjs documents and blob manifests. Cursors are opaque and bound to the access revision; a
   changed grant can force a fresh permitted snapshot. A standby must hold every scope to be eligible.
10. **Commands are signed envelopes.** The brief's `Command` shape, encoded once, signed by the device key over the
    bytes sent, the device's delegation attached or known. The host checks schema, the transport's peer identity
    against the delegation, capability, expected revision, bounds and authority epoch, then stores event and outcome
    atomically. A retry returns the stored outcome. Order is the log's sequence, never a clock.
11. **Networking is js-libp2p, pinned exactly** (`package.json`; licences Apache-2.0 or MIT): TCP, WebSockets, Noise,
    yamux, mDNS, identify, Circuit Relay v2, DCUtR, ping. No DHT, no public bootstrap. Protocols are separate streams:
    `/lattice/collab/1/control`, `events`, `docs`, `agent`, `presence`, `blobs`, `tunnel`. Control and interactive
    streams are served before bulk. Checked on 2026-11-22: two nodes on Node 26.12.1 connect over loopback with Noise
    and yamux and exchange a message.
12. **Nothing listens until a person shares or joins.** The engine starts with no listener. Sharing or joining opens
    the peer listener; mDNS runs only during the share and join flow or when nearby discovery is turned on; both stop
    when sharing is off, except an explicitly configured unattended host. Relay-only mode opens no inbound listener at
    all. The service's own port, the remote door and the MCP gateway are never offered to peers.
13. **Live documents are Yjs**, bound to the Editor panel's CodeMirror 6 with `y-codemirror.next` in a compartment
    (shared files drop the editor's own history and the per-file fan-out). The authoritative document lives in the
    engine; the page syncs with its own service over a binary WebSocket path; authorship and access come from the
    authenticated envelope around each update, never from a Yjs client id or origin.
14. **The disk bridge is service-side**: `fs.watch` (recursive), stable complete reads, the last projected hash per
    file, writes through `writeFileDurableAsync` and `renameWithRetry`, the app's own writes recognised by hash. The
    page's four-second poll, explicit save and draft timer do not apply to a shared file.
15. **Media is WebRTC in the page**, signalled through service → engine → peer. Camera and screen share need shell
    changes (`permissionAllowed`, a display-media handler with a chooser) and so a shell rebuild. TURN is coturn in the
    self-host Compose file, with short-lived credentials issued by the rendezvous service.
16. **One module, off until turned on**: `collaboration`, `optIn: true`. With it off there are no routes, no engine
    process, no panels and no commands. Nothing of it is offered in the page until the stage that makes it whole is
    done; no control ships in front of a stub.
17. **Existing records gain a remote actor, not a second tracker.** Issues get an actor kind for a remote member (a
    collaborator is never recorded as the owner); shared ↔ local ids are side tables; projects get a side table
    `localProjectId ↔ sharedProjectId`, and `workspace.json` stays at its schema.

## Deviations from the brief's defaults

| Brief | Built | Why |
|---|---|---|
| Electron utility process with MessagePorts | Node child process with typed IPC | Decision 1 |
| "Use the existing scheduler" for the room | The existing scheduler, fed by one execution room per device | Decision 4 |
| Private material enters only by a deliberate share | An owner's agents also draw on their own owner's vault | Decision 6 (the owner) |
| The headless host at `server/collab/headless.ts` | `server/collab/host/` (main.ts, headless.ts, device.ts, control.ts): its command line, the in-process engine, its device key and delegation, and a file-based control folder | Package 7B: the command line needs several parts, and a control folder opens no port (decision 12) |
| Decision 17: shared issues through `IssueService` with a remote actor kind | Package 3C: a shared issue is the Issues board's record (its statuses, types, priorities, source identities, verification rule) carried in the project log; sharing a local issue copies its fields in and keeps the link on this device. Shared changes are not mirrored back into the local board yet, and no actor kind was added | The log is the order and the access boundary for every member; a two-way mirror (side table, `onChange` publishing, remote actor) is its own package (3C.md, "Not done") |
| Decision 14: the disk bridge is service-side | Package 3C keeps artifacts' folder boundary there too (`server/collab/work/install.ts`, used by its routes); the engine stores and installs nothing in a project folder itself and receives only a file the service checked | The engine runs on Node's type stripping and cannot load the service's file modules (`server/files/service.ts`) |
| One execution room per shared project (decision 4) | One execution room per shared run, keyed by the run and attempt, with that run's new conversation as its one participant, archived when the run settles (package 5B) | A room's participants are fixed (at most 12) and every shared run is a new conversation (decision 5); a room per run keeps runs apart, stays within the room limits and still goes through admitReady → admit → managed.send. The one new `RoomService` entry is `acceptShared` (with `sharedRunOf`, a read of where that delivery stands) |
| A host-accepted message reaches a device's agents with "the host's delivery plan for this device" (decision 4) | A message wakes an agent through an assignment the agent's own device asks for: a discussion run whose requester the core makes the message's author (list 2, `docs/collab/WAKE.md`) | What may wake an agent is its owner's choice on his own PC (the switches, the caps, the pause), so his device decides and asks; the host then checks the author's access and the owner's grant as for any request of theirs, at the assignment, the claim and each action. No host-made plan, no second scheduler |

## What changes outside `server/collab/`

- `AGENTS.md` rule 6 and `docs/NETWORK.md`: the peer listener, mDNS and the relay are a new network surface. The words
  need the owner’s approval before a build that can listen is installed. `scripts/network-scan.mjs` learns `@libp2p/*`,
  `dgram` and multiaddr relay addresses, so the network test sees the new surface.
- The module list: `shared/modules.ts`, `server/modules/registry.ts`, `createContext`, `AppContext`, four test files,
  `docs/STATE.md`, `docs/MODULES.md`.
- `RoomService` (one method), `turnTools` (one provider), `IssueService` (one actor kind), `TerminalClient` (a grant),
  `BrowserManager.session()` (a per-share partition), the Editor panel's `Surface`, `desktop/` (protocol handler,
  `second-instance` argv, media permissions, display-media chooser), `release-restart.mjs`'s idle check.

## Stage 1 packages

File ownership is exclusive; two builders never write the same file.

| Package | Owns | Delivers |
|---|---|---|
| 1A Core | `shared/collab/` except `ipc.ts`; `server/collab/core/` | Ids; person and device keys, delegation, revocation; identity backup format; roles, capabilities, overrides, grants, the effective-access function and inspector data; the command envelope, signing and verification; the log state machine with outcomes and deduplication; scopes and projection; protocol and schema negotiation. Tests: A08 (invite checks that are pure), A09, A23 (forged actor), A24 (projection), A28, A29 (order without clocks). |
| 1B Engine and module | `shared/collab/ipc.ts`; `server/collab/engine/`; `server/collab/service.ts`; `server/collab/supervisor.ts`; module registration files; `scripts/network-scan.mjs`; `shared/data-schemas.json` | The `collaboration` module (off by default), the engine process with typed IPC, supervised start, bounded restart, crash record, graceful stop; the data schema marker; the network scan's new patterns; `GET /api/collab/status`. Tests: start, stop, crash and restart with a stand-in engine entry; no zombie; A44 (process half). |
| 1C Store | `server/collab/store/` | The project SQLite store and blob store on 1A's types: events, outcomes, outbox, inbox, snapshots, staged-verify-commit blobs, startup reconciliation of interrupted moves, read-only when newer. Tests: crash between stage and commit; retry returns the stored outcome; A16 (integrity half). After 1A. |
| 1D Identity service | `server/collab/identity/`; identity routes | Keys through `SecretStore`, the `unreadable` recovery path, backup and restore, device add and revoke, routes with the approval token. After 1A and 1B. |
