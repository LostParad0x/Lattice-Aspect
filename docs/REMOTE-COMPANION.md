# The remote door and the iPad companion (2026-10-22)

The owner approved the iPad companion on 2026-10-22 in the project thread "iPad companion app". Step 1, built here, is the
**remote door**: a way for his iPad to reach Agentic OS on the PC through Tailscale, without the service ever leaving
127.0.0.1. Step 2 began on 2026-11-20 with the touch view for Issues and Releases ("The touch view", below): a small page
of its own at `/touch`, served only through the door beside the full workspace, which the door still serves as it is.

## What the owner decided

- **AGENTS.md rule 6**, his wording: "Keep the service loopback-only, with its host guard and the path scoping in
  `server/lib/paths.ts`. The one exception is the remote door (the owner, 2026-10-22): a second listener, also on 127.0.0.1,
  that only Tailscale Serve forwards to. It is off until the owner turns it on and admits only devices he paired on the PC
  while signed in as his Tailscale login. Through it, the owner can do anything he can do on the PC. Never Tailscale Funnel,
  port forwarding or a LAN address."
- **Added to rule 7:** "The iPad companion (the owner, 2026-10-22) is a touch view for remote use, served only through the
  remote door beside the full workspace, which the door also serves. It never replaces the spatial workspace on the PC."
- **Full access:** a paired device can do anything the local app can, terminals and deletes included. No route
  allow-list. the owner: "I'll be the only one using it. If that changes then I'll change the permissions."
- **One safeguard:** a new device is approved only from the local app, never through the door. A paired device may turn
  the door off and revoke devices.

## How it works

```
iPad (Tailscale app, signed in as the owner)
  └─ https://pc.example.ts.net ── Tailscale Serve on the PC (tailnet only, TLS)
        └─ http://127.0.0.1:4873 ── the remote door (createRemoteApp): its checks, then the same routes and pages
PC: http://127.0.0.1:4871 ── the local listener (createApp), unchanged, where devices are approved
```

- **Two listeners, one service.** The local listener (4871) is as before. The door is a second HTTP server on
  127.0.0.1:4873 (`AGENTIC_OS_REMOTE_PORT`, or the service port + 2; 4874 for the stand-in on 4872). It listens only
  while the switch is on, opens and closes as the switch changes, and closes with the service. A port it cannot take is
  shown in Settings ("Port 4873 is in use by another program") and the service carries on (`server/start.ts`,
  `remoteDoor`).
- **The switch** (`<data>/remote.json`, `enabled`, off by default) survives restarts. It is turned on only on the PC
  (the gear (Settings) in the left rail > Remote access, or the tray's "Remote access" item); it can be turned off from either side. Turning it off
  withdraws pairing requests that are waiting and closes the door's connections, terminals included.
- **Which listener a request came in on** is set for each request by that listener's own app (the Hono variable
  `listener`), never read from a header. `trustedOrigin(c, origin)` (`server/app.ts`) answers for every confirmation
  check: the loopback origins on the local listener, only `https://<pinned host>` through the door. It replaced the six
  places that built origins from `allowedHosts()`: the origin guard in `app.ts`, `routes.ts` (confirmations),
  `agents/managed/routes.ts`, `orchestration/room-routes.ts`, `spatial/routes.ts` (vault editing) and the terminal
  sockets in `start.ts` (which have no Hono context and use the same origins directly). Through the door every change
  must carry an Origin.
- **A paired device can do everything the PC's page can**, with the page's own approval token, which it reads from
  `GET /api/page/approval` like the PC's page does. Its device cookie is its proof there; the PC's page key means nothing
  through the door, and the tab link is not a route here (INTEGRATIONS, "The page key"). Each successful change it makes (any request other than GET) is recorded in the event log as the owner’s
  own: `remote.action`, actor "the owner via iPad", with the method, path, status and device id. Settings shows the recent
  remote activity.

### The door's checks, in order

| # | Check | Refused with |
| --- | --- | --- |
| 1 | The switch is on | 503 `REMOTE_OFF` |
| 2 | Host: before the first pairing any `<machine>.<tailnet>.ts.net` name; after it only the pinned one (a trailing dot and `:443` are ignored) | 403 |
| 3 | `X-Forwarded-Proto: https` (Serve over HTTPS) | 403 |
| 4 | `Tailscale-User-Login` present; once pinned, the pinned login | 403 |
| 5 | A valid, unrevoked device cookie for that login, used within 90 days | 401 `REMOTE_UNPAIRED` for API calls; pages get the pairing page |

Without a device only the pairing page (`/remote-pair.html`, any page path), its script (`/remote-pair.js`), `POST
/api/remote/pair` and `GET /api/remote/claim/:id` answer. Terminal sockets through the door pass the same checks, need
a paired device and the door's exact origin, then attach as usual; revoking a device closes its sockets and, since
2026-11-20, its live streams (`GET /api/live`, which it had kept until its page reloaded).

### Pairing

1. On the device, the pairing page asks for a name ("iPad" by default) and sends `POST /api/remote/pair`. It gets a
   pairing id, a code and a claim secret. The code is six characters from an alphabet without look-alikes, shown as
   `XXX-XXX`, and lasts ten minutes. At most three requests wait at once and five may be made in ten minutes.
2. On the PC, the request appears under Remote access in Settings (the gear in the left rail; not the user menu's "Settings and integrations") and in Needs you (the bell at the top right), with its code, name, Tailscale login and
   tailnet address. The owner checks the code matches and presses Approve (only the local listener accepts it, with the
   page's origin and this start's approval token). The first approval pins the Tailscale address and login; requests
   the pin no longer admits are denied with it.
3. The device asks `GET /api/remote/claim/:id` every two seconds with its secret in a header (`X-Agentic-OS-Claim`,
   never the address). Pending, denied or expired is said as such. Approved: the device record is made then, with a
   token only that answer carries; the cookie is set once and the pairing is spent (a second claim gets 410). The page
   then loads the workspace.

**The device cookie:** `__Host-aos-device`, 32 random bytes (base64url), `HttpOnly; Secure; SameSite=Strict; Path=/`,
90 days, sent again with a fresh 90 days at most once a day while the device is in use. Only its SHA-256 is kept in
`remote.json`, compared in constant time. Claim secrets are kept the same way. Raw tokens and claim secrets are never
written or logged. At most ten devices are paired at once.

**Only on the PC:** approving or denying a pairing, turning the door on, and "Unpair all and forget the address" (for a
renamed PC or tailnet: every device is revoked and the pin cleared). **From either side:** the status, turning the door
off, renaming and revoking devices.

### Compression (2026-11-10, upgrade plan 0.5)

Through the door only, a paired device whose request names the encodings it accepts gets the client build's files
(any GET outside `/api/`) and `GET /api/changelog` as gzip (`server/remote/compress.ts`, Hono's `compress`). The local
listener never compresses: over loopback size is free and the work would land on the busiest process. Every header the
app sets stays as it is (the page policy, `nosniff`, `Cache-Control`); `Content-Encoding` and `Vary: Accept-Encoding`
are added. A request that names no encoding gets exactly what it got before.

Nothing else is compressed, on purpose. A compressed answer that holds a secret beside text someone else can influence
leaks the secret through its length (BREACH), so a route is listed only after it was read and found to hold neither.
Left out: `/api/page/approval` (the approval token), `/api/remote/*` (pairing codes, claim secrets, the claim that sets
the device cookie), `/api/platform/*` (the gateway's routes and its event stream, the agent set-up credential),
voice, local endpoints, terminals, and every route that returns content word for word. That includes `GET /api/agents`,
the largest poll: it holds each session's title, a preview of its latest message and a running turn's text. Adding it is
one line in `DOOR_COMPRESSED_API` and is the owner’s decision. Streams are never compressed: an event stream or
line-by-line JSON is refused by its type, and the one streamed route (`/api/platform/mcp/events/stream`) does not answer
through the door at all.

Not measured through the real door: Tailscale Serve sent the probe `Accept-Encoding: gzip` on 2026-10-22 (below), so
Serve may ask for gzip itself and unpack it before the iPad; what Safari receives has not been looked at.

### State on disk

`<data>/remote.json` (written with `writeDurable`, its previous version kept as `remote.json.bak`): `enabled`, `pinned
{host, login, at}`, `devices [{id, name, login, from, tokenHash, createdAt, renewedAt, lastSeenAt, revokedAt}]`,
`pairings [{id, code, claimHash, name, login, host, from, createdAt, expiresAt, state, decidedAt, deviceId}]` (a day
of them). A file it cannot read is set aside as `remote.json.unreadable-<time>` and the door starts off with nothing
paired; one written by a newer build is left untouched and the door stays off in this build. Events go to
`events.jsonl` with entity type `remote`.

## Setup (the owner, once)

1. Tailscale on the PC, signed in, with MagicDNS and HTTPS certificates on for the tailnet (done 2026-10-22). The iPad
   runs the Tailscale app signed in as the same login.
2. Agentic OS: the gear (Settings) in the left rail > Remote access > On (or the tray's "Remote access" item). The section shows the command for
   the next step and whether the door is listening.
3. On the PC, once: `tailscale serve --bg --https=443 http://127.0.0.1:4873`. Serve keeps this across restarts; it stays
   inside the tailnet. Never `tailscale funnel`. `tailscale serve --https=443 off` stops forwarding.
4. On the iPad: open `https://pc.example.ts.net`, tap Pair, and approve the code in Agentic OS on the PC.

Notes: a page added to the iPad's Home Screen keeps its own cookies, so pair it once more from there. Opened from a
link on another site, Safari holds the SameSite=Strict cookie back from that first page; the pairing page then finds
the device paired and loads the workspace. Desktop-only panels (the Browser panel, popout windows) are unavailable in
Safari, as in any browser tab.

## Measured: what Tailscale Serve forwards (2026-10-22)

Tailscale 1.104.2 on Windows, tailnet `example.ts.net`, `tailscale serve --bg --https=443 http://127.0.0.1:4873` to
a throwaway probe that logged every request (deleted after). Requests from the PC itself to
`https://pc.example.ts.net` (the iPad is not driven by an agent). The machine name, tailnet, login and addresses below
are examples standing in for the measured ones (docs/SCRUB.md); the shapes are as measured.

| What the probe received | Value |
| --- | --- |
| Host | `pc.example.ts.net` (no port, no trailing dot); a client that sends another Host over the same TLS name gets it forwarded as sent |
| X-Forwarded-Host | the same as Host |
| X-Forwarded-Proto | `https`; a client's `http` was overwritten |
| X-Forwarded-For | `100.64.0.8`, the sending device's tailnet address (here the PC); a client's value was overwritten |
| Tailscale-User-Login | `owner@example.com`; a client's forged value was replaced |
| Tailscale-User-Name, -Profile-Pic, Tailscale-Headers-Info | the account's display name, the avatar URL, `https://tailscale.com/s/serve-headers` (not used) |
| Origin | passed through unchanged; absent when the client sends none |
| Cookie / Set-Cookie | passed both ways (a `__Host-` cookie with Secure, HttpOnly, SameSite=Strict came back) |
| Accept-Encoding | `gzip`, added by Serve |
| Connection | from 127.0.0.1, HTTP/1.1 |
| WebSocket upgrade (`wss://…/probe-ws`) | arrived with the same Host, Origin and identity headers; 101 and an echo worked |

From this: Host is the device's own value, so its check guards against DNS rebinding, not against a person; the
identity and forwarding headers are Serve's own and cannot be forged from another tailnet device; HTTPS can be required
from `X-Forwarded-Proto`. A local program on the PC can reach 127.0.0.1:4873 directly and claim any headers, but it
still needs a paired device's cookie, which only an approval on the PC creates; programs running as the owner could already
use the local listener.

## Tests

`server/__tests__/remote-door.test.ts` (19 tests with the Home Screen app; `security.test.ts` passes unchanged):

- the switch off gives 503 for pages, API calls and pairing;
- a wrong host (loopback names, foreign names, any other `ts.net` name once pinned) is refused; a missing or wrong
  Tailscale login and anything but HTTPS are refused, even with a valid cookie;
- without a cookie API calls get 401 and pages get the pairing page (with the page policy and no inline script);
  made-up cookies count as none;
- pair returns a code and a secret; a claim before approval is pending and sets nothing; a wrong secret or another
  host finds nothing; the PC's status shows the request without its secret; pairing needs the page's origin and is not
  a route on the PC;
- approval, reset and turning the door on through the door are refused, even for a paired device;
- a local approval needs the page's origin and token; the claim then sets the cookie once (its exact attributes) and a
  second claim gets 410;
- an expired pairing cannot be approved or claimed; three requests may wait and five may be made in ten minutes;
- a paired device reads, creates a project and changes the vault-editing setting (origin and approval token) through
  the door, and both changes are recorded as "the owner via iPad"; without the token or an Origin nothing changes;
- a managed Claude agent created through the door gets exactly what the PC gets (2026-10-22, after the owner’s iPad test), and both see the same runtime availability;
- a loopback origin on the door and the door's origin on the local listener are refused, as is the door's Host there;
- a revoked device gets 401 and the pairing page; a paired device revokes another, renames itself and turns the door
  off;
- `remote.json` (and its `.bak`) and the event log hold no device token or claim secret;
- the switch and devices survive a restart; an unreadable file is set aside with the door off; a newer one is left
  alone;
- on a real listener: nothing listens while off; terminal sockets through the door are refused without a cookie, with a
  loopback origin, another login or a loopback Host, and admitted with a paired device; the switch and the device survive
  a service restart; switching off closes the listener; a port another program holds is reported and the service
  carries on.

`server/__tests__/remote-door-compress.test.ts` (12 tests, 2026-11-10): a paired device's build files, page and
changelog come back as gzip that unpacks to the same bytes with the same headers, in process and over a real loopback
listener; without `Accept-Encoding` nothing changes; the local listener never compresses; the approval token, pairing,
claim, status and the content routes are left as they were; an unpaired device's pages and refusals are not compressed;
the device cookie is still renewed on a compressed answer; an event stream arrives chunk by chunk, uncompressed.

## Stand-in end to end

2026-10-22, from the PC through the real Tailscale Serve (`tailscale serve --bg --https=443 http://127.0.0.1:4874`)
to the stand-in (`qa/fake-server.mjs` on 4872, door on 4874) built in an isolated copy (`C:\Temp\aos-remote-door\snap`)
with fresh data, a stand-in home and a stand-in vault:

| Step | Result |
| --- | --- |
| A page, no cookie | 200, the pairing page with the page policy |
| An API call, no cookie | 401 `REMOTE_UNPAIRED` |
| Pair "QA probe (PC)" | 201, code `HA8-HNE`, a 43-character secret |
| Claim before approval | pending, no cookie |
| Approve through the door, unpaired | 401 |
| The PC's Settings data | the request with its code, `owner@example.com`, the host and `100.64.0.8` |
| Approve on the PC | 200; pinned to `pc.example.ts.net` as `owner@example.com` |
| Claim after approval | approved; cookie `Max-Age=7776000; Path=/; Secure; HttpOnly; SameSite=Strict` |
| A second claim | 410, no cookie |
| Health, the workspace page, the approval token | 200; the app page with `connect-src 'self' wss://pc.example.ts.net`; the same token as the PC's page |
| Create and edit an app note | 200 and 200 (revision 1 then 2) |
| A change needing the approval token (vault editing set to none) | 200; with a loopback origin, 403 |
| A terminal in the stand-in project, over `wss://` through Serve | opened; `echo remote-door-$(1+1)` came back as `remote-door-2`; ended (no terminal left running) |
| A terminal socket without a cookie | 401 |
| Recorded | five `remote.action` events as "the owner via QA probe (PC)" |
| Revoke on the PC, then health with the old cookie | 200, then 401 `REMOTE_UNPAIRED` |
| The door switched off, then on | Serve answered 502 while off; 401 (no cookie) once on again |

The stand-in and Serve were left running for the owner to pair his iPad (the gear (Settings) in the left rail > Remote access, on
`http://127.0.0.1:4872` approves it).

## Home Screen app (2026-10-22)

The owner asked for "an app that I open on my iPad vs a link I have to run in the browser". The door's page is a Home Screen
web app: Safari > Share > Add to Home Screen gives an "Agentic OS" icon that opens full screen, without Safari's address
bar, with an opaque status bar. No App Store, no service worker, no notifications; it still needs the PC on and
Tailscale running on the iPad.

- `client/public/manifest.webmanifest` (`id`, `start_url` and `scope` `/`, `display: standalone`, graphite
  `#0a0b0d`), icons at 192 and 512 and a 180×180 `apple-touch-icon.png`, drawn from the app icon's design
  (`desktop/make-icon.ps1`) on its opaque background (iOS turns transparency black).
- The tags (`rel=manifest`, `rel=apple-touch-icon`, `apple-mobile-web-app-title`, `apple-mobile-web-app-capable`,
  `mobile-web-app-capable`, `apple-mobile-web-app-status-bar-style: black`) are in `client/index.html` and on the pairing
  page, since an unpaired device's first page is the pairing page. The viewport and page policy are unchanged.
- **The door:** browsers fetch a manifest without cookies, so an unpaired device may load the manifest
  (`application/manifest+json`) and the three icons, as it may load the pairing page and its script. The switch, host,
  HTTPS and Tailscale-login checks still apply to them; everything else still needs a paired device.
- **Pair from the Home Screen app:** iOS gives a Home Screen app its own storage, so it is paired once from there (the
  pairing page says so). Its cookie lasts 90 days like any device's and renews while in use.
- Tests: in `remote-door.test.ts`, "the Home Screen app" (an unpaired device gets the manifest and icons and still 401
  everywhere else; switch off, another login and another host are refused for the manifest; both pages carry the tags).

## The touch view (2026-11-20, Issues and Releases package E)

A separate small page (`client/touch.html`, `client/src/touch/`) for filing an issue from a phone or tablet, browsing
issues and checking whether a fix is available. Detail: `docs/issues/notes/E.md`.

- **Only through the door.** The door's app serves `touch.html` at `/touch`, any path under it and `/touch.html`
  (`server/remote/touch.ts`, `serveClient(..., { door: true })`). The local listener answers those paths with a plain 404,
  so the PC's workspace never offers it. The door's checks run first as for every page: an unpaired device gets the
  pairing page for `/touch`, and after pairing the pairing page returns to `/touch`. Nothing new is reachable: the page
  is static and calls the routes a paired device already had, with the same guards.
- **A link from the door's workspace** on a small or touch screen (`client/src/remote/TouchLink.tsx`), shown only on the
  door's https origin while Issues and Releases is on.
- **What it is:** capture (title, project, type, priority, affected build, what happened, photos and files), the issue
  list, one issue read only, and per project whether a fix is running (only a fresh, observed, verified report says
  "Running"). The user's side: `docs/ISSUES-RELEASES.md`, "The touch view".
- **What it is not.** Not an offline app and not a cloud copy: the page loads from the PC (`no-store`), and saving and
  current data need the PC reachable through the door. A draft and its queued files stay on the device until the PC
  files them, and lists already fetched are shown with when they were fetched. It changes no existing issue (status,
  acceptance and evidence on an existing issue stay in the workspace), and it does not replace the full workspace,
  which the door still serves.
- **Cached private content on the device** (a draft, queued files, the last lists fetched) is cleared when the door answers
  the device as unpaired: by the touch view on any 401 `REMOTE_UNPAIRED`, and by the pairing page (`remote-pair.js`)
  when it finds the device unpaired.
- Tests: `server/__tests__/remote-touch.test.ts` (8 tests: served to a paired device only; the pairing page for an
  unpaired, made-up or revoked device; 404 on the local listener; nothing while the door is off or the Remote door module
  is off; MODULE_OFF through the door with Issues and Releases off; writes attributed to `device:<id>` via `remote`;
  reads, writes and downloads refused for an unpaired or revoked device).

## For agents

Exercise the door only on the stand-in (`qa/fake-server.mjs` on 4872, door on 4874) or in tests. Turning on the owner’s own
door, pairing a device with his app, or changing his Tailscale Serve configuration is his to do (AGENTS.md rules 2
and 6).
