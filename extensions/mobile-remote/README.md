# Synara Mobile

An optional companion for this fork: the existing Synara UI, installed on Android/Samsung or iPhone, with per-device Web Push preferences. It runs alongside the desktop on Windows or macOS, through either Tailscale or a self-hosted VPS hub. The Windows bridge uses the desktop credential in the private server runtime file. Desktop artifacts bundle the companion and its pinned VPS tunnel executable.

## Architecture

```text
Android / iPhone / another computer
  └─ Tailscale HTTPS :8443 (tailnet only)
       └─ Mobile companion 127.0.0.1:58091
            ├─ pairing, device preferences, Web Push queue
            ├─ authenticated HTTP/WebSocket proxy → live Synara.app backend
            └─ read-only negotiated shell stream → lifecycle notifications
```

The companion serves `/mobile` and injects a manifest, service worker registration, theme-token bridge, and a preferences link into the proxied HTML. On macOS it discovers the installed `Synara.app` process and verifies its listener. On Windows it reads `%USERPROFILE%\.synara\userdata\server-runtime.json`, verifies owner-only ACLs, and challenges the live server with its existing runtime proof before supplying the desktop credential on the local hop. Windows requires a Synara version containing this runtime-file change; older binaries cannot advertise the credential. Port and credential changes are picked up after an app restart. Conversation rendering, sending messages, tool approvals, interruption, and provider behavior remain owned by that same Synara instance.

The installed app opens the original Synara conversation surface. A bell beside the existing sidebar trigger opens mobile preferences; it adopts the trigger's classes and occupies normal header space. The one optional DOM hook is `[data-slot="sidebar-trigger"]`. If upstream removes it, `/mobile` remains directly available. Preferences reuse Synara's official logo/icons, neutral colors, and system UI font. After visiting Synara, the page follows its active color tokens via a local theme snapshot; a first visit follows the OS light/dark preference.

Web Push is the same approach used by Colmeia. The companion sends encrypted notifications to the browser's push service; the phone need not keep the app open. Push delivery needs internet. Opening and controlling a conversation requires the configured Tailscale or VPS connection and an awake computer with Synara running. iPhone users need iOS 16.4 or later and must open the installed Home Screen app to grant notification permission. This is a PWA, not an App Store binary.

On the desktop, threads on a paired computer alert from the main window, using its Synara notification settings. The main window subscribes to each online peer's shell through the [desktop bridge](#desktop-bridge-between-computers); a completed thread or a pending question alerts once, at most three system alerts per peer every 30 seconds, and clicking it opens `/computers/<environmentId>/<threadId>` in the main window. There is no separate remote window; phone notifications continue through Web Push.

## Mates on the iPhone Home Screen

Update both computers and the [hub](VPS.md#open-the-pwa). Enable Mates and check the
[desktop bridge](#desktop-bridge-between-computers) in both directions. Open Mates → All
on either computer to see both teams. Messages and permissions stay on the computer that
owns the mate.

1. In Safari on iOS 16.4 or later, open `https://<your-hub>/mates/install` and choose
   **Share → Add to Home Screen**. Keep the original Synara icon if you use both apps.
2. Launch **Mates** from its icon. If asked, paste a fresh phone pairing link issued by the
   same hub into the installed app. A link consumed in Safari cannot be reused.
3. Enable notifications, allow the iOS prompt and send a test. Tap **Abrir Mates**.
   To change alerts later, open the Mates list with the back arrow and tap the bell.

The Mates app has a separate service worker and push subscription. Turning off its alerts
leaves Synara alerts unchanged. A new unread reply can trigger a generic alert without
message text. Tapping it opens the source computer and mate. Initial history, silent
replies and messages missed while a computer was disconnected do not trigger alerts.

## VPS hub without Tailscale on the phone

The [VPS setup and operator guide](VPS.md) covers HTTPS, outbound Chisel tunnels,
private connector import, computer/device pairing and revocation. The hub reuses
this PWA and computer picker; it does not run a second desktop or move agent work
off its owning computer. Phones use one public HTTPS origin without a VPN. The
built-in native remote workspace feature retains its separate account and
transport requirements.

## Run with Tailscale

Prerequisites: Node 24.13.1+, Synara desktop installed and open, Tailscale on both devices, tailnet HTTPS enabled.

From the repository root:

```sh
npm ci --prefix extensions/mobile-remote
SYNARA_MOBILE_ORIGIN=https://your-mac.your-tailnet.ts.net:8443 \
  node extensions/mobile-remote/server.mjs
tailscale serve --bg --https=8443 http://127.0.0.1:58091
node extensions/mobile-remote/cli.mjs pair
```

Do not replace an existing Tailscale Serve configuration. Check `tailscale serve status` first. A separate HTTPS port preserves Colmeia on port 443. Never enable Funnel for this service.

The printed pairing URL contains a secret valid once for 15 minutes. Open `/mobile` on iPhone Safari, add it to the Home Screen, open the new app, and paste the code from the pairing link. A code consumed in Safari may not carry into the installed app's cookie storage; generate another with `pair` if necessary. Codes are submitted as JSON, never as a query parameter or request-log entry.

Select the notification categories, press **Salvar preferências**, then **Ativar notificações** and **Enviar teste**. Tap a task notification to open its conversation. iOS does not offer the Android-style approval buttons on the notification itself; approve within the opened conversation.

If you installed an earlier preview with the temporary icon/start page, iOS may retain that installation metadata. Re-add the app from Safari for the official icon and conversation start page, and generate a fresh pairing code if its browser storage was cleared.

### Windows (PowerShell)

Run these from the checkout on **each Windows computer**, as the same user who runs Synara:

```powershell
npm ci --prefix extensions/mobile-remote
tailscale serve status
node extensions/mobile-remote/service.mjs install --origin https://your-pc.your-tailnet.ts.net:8443
tailscale serve --bg --https=8443 http://127.0.0.1:58091
node extensions/mobile-remote/service.mjs status
node extensions/mobile-remote/cli.mjs pair
```

Use that computer's actual MagicDNS name. The scheduled task **Synara Mobile Remote** starts immediately and at that user's login, with bounded crash retries. It runs without elevation, does not start/restart Synara, and follows the desktop's port/token after later restarts. Keep Windows awake and logged in with Synara open; locking the screen is fine. If policy requires elevation to register tasks, use PowerShell elevated as the **same user**, not another administrator account. Uninstall stops only the companion task; devices/data and Tailscale configuration remain.

For a foreground run instead of a login task:

```powershell
$env:SYNARA_MOBILE_ORIGIN = 'https://your-pc.your-tailnet.ts.net:8443'
node extensions/mobile-remote/server.mjs
```

Run `cli.mjs pair` from another terminal. The login task uses `%USERPROFILE%\.synara-mobile`; a foreground process can use `SYNARA_MOBILE_HOME`. If your desktop uses another home, set `SYNARA_MOBILE_DESKTOP_HOME` before installation. The Windows bridge rejects shared state directories: keep credentials under your private user profile.

### Install on Samsung / Android

1. Connect the phone to the same Tailscale network and open the pairing link in Chrome or Samsung Internet.
2. Use **Instalar Synara** when offered. Chrome also has **⋮ → Adicionar à tela inicial → Instalar**; Samsung Internet offers its install icon or **☰ → Adicionar página a → Tela inicial** (labels vary by version).
3. Open Synara from its new icon, pair there, and optionally enable/test notifications. If pairing was already consumed in a separate browser context, generate a new link.
4. Open the conversations page to create threads, send prompts, approve tools, interrupt or resume work on that computer.

Each computer has a separate HTTPS origin, pairing and project/thread history. Tailscale connects the devices; the companion does not merge histories or move processes between machines. The computer still needs its provider CLI installed and signed in. Nothing needs a public inbound port or Funnel.

### One app for several computers

Packaged desktop builds ship this companion and start it with the app, so a computer needs only Synara and Tailscale. Without `SYNARA_MOBILE_ORIGIN` the companion uses its own MagicDNS name on `:8443` and adds `tailscale serve --bg --https=8443` only when that port has no route yet; existing Serve routes are never changed. If Tailscale is still starting at login, the desktop retries the companion after 5 seconds, backing off to at most once a minute. Early crashes and temporary lock conflicts are retried too. If a login service already holds `~/.synara-mobile`, the bundled copy backs off while the service keeps serving and can take over once that service exits.

Automatic companions recheck their Serve route every minute, recovering an initially failed setup or a cleared route after reconnect. Peer connections check WebSocket pongs and reconnect when a connection stops responding after sleep. The desktop also probes the companion's unauthenticated loopback status endpoint every 15 seconds, with a five-second request deadline. It allows two minutes for startup and restarts its own companion after three consecutive failed checks once ready or past that startup allowance. A disconnected backend does not fail this check. Recovery requests a graceful shutdown, then stops only the still-owned child if necessary; a replacement starts after the previous child closes. Closing the desktop cancels these checks and uses the same shutdown path. Backend processes and agent sessions are not restarted by companion recovery, and an independently running login service is never terminated by this supervisor.

On Windows, runtime discovery validates the directory and runtime file together using asynchronous PowerShell, before reading credentials. Pending validation no longer blocks HTTP requests or WebSocket heartbeats. Concurrent callers share the in-flight discovery even if the normal cache lifetime has elapsed; validation failures still refuse access, and credential rotation triggers a fresh validation.

The backend also retries private-directory validation when its initial check could not publish the desktop credential. Recovery is limited to the same runtime and directory, preserves the existing ACL requirements, and stops after successful publication. Shutdown cancels recovery before removing the runtime file. A transient PowerShell failure therefore does not require a backend restart merely to restore remote discovery.

Every minute each companion looks for the owner's other online computers in `tailscale status` and asks their companions to pair. The peer records such a request only over Tailscale Serve HTTPS, when the `Tailscale-User-Login` header is its own owner, the caller is one of that owner's online computers, and a callback to the caller's origin confirms the one-time nonce. Such a request is a tokenless pending entry (one per asking computer, at most eight); it is never a paired device by itself. It stays pending until the peer's owner runs `cli.mjs peer-requests` and then `peer-requests accept <id>` (or `decline <id>`) there. An accepted request is held for one hour: the asking computer's next nonce-verified attempt redeems it once and receives its sessions, so no credential waits in `state.json`. The phone then picks the computer in **Celular → Computador**.

Declining a request or removing a computer records a tombstone. Discovery skips tombstoned and already-known computers, a tombstoned origin's pairing request is refused, and a later `401`/`403` never triggers re-pairing. Only a manual pairing link or accepting a new request clears the tombstone. A manual link still works:

```sh
# on the peer (Windows)
node extensions/mobile-remote/cli.mjs pair
# on the hub (Mac)
node extensions/mobile-remote/cli.mjs peer-add Windows "https://your-pc.your-tailnet.ts.net:8443/mobile#pair=…"
node extensions/mobile-remote/cli.mjs peers
```

Pairing a computer issues two sessions on the peer: the phone session (`token`), which the companion uses to proxy phones to that computer, and a bridge-only session of kind `peer` (`bridgeToken`, cookie `synara-bridge`, `Path=/mobile/peer`), which only the [desktop bridge](#desktop-bridge-between-computers) uses. Both count toward the 32-device limit. Computers paired by an older companion have only the phone session until they pair again. When the desktop app supplies an OS-protected key, peer tokens are also sealed at rest; the plaintext fields stay for one release so an older companion can still open `state.json`.

The companion proxies the selected computer's UI and WebSocket through the peer's own companion; the desktop credential never leaves its machine. Peer alerts are relayed to the companion's push subscriptions, prefixed with the peer name, and tapping one switches to that computer. Relay is live only: alerts raised while the link to the peer is down are not replayed. The sessions on the peer expire after 90 days like any device. The peer answers an expired session with `401` and reason `expired`; the computer then shows as expired in `peers`, stops retrying and is never renewed on its own. Run `peer-renew <id>` to send the peer a new pairing request that its owner accepts with `peer-requests accept <id>` (off the tailnet, pair it again with a new link). The computer keeps its id. `peer-remove <id>` first asks the peer to revoke both sessions (`/mobile/api/peer/self-revoke`, bridge credential only) and reports whether that worked; if the peer is unreachable, the tombstone keeps the bridge credential and retries the revocation every minute. Both computers share the phone's browser storage for this origin, so UI drafts or local view state may carry across a switch. Opening each host's own address directly still works.

### Desktop bridge between computers

On a phone, **All devices** includes the computers paired with the selected desktop.
The computer picker lists the hub's own pairings. To see a second computer's chats
without switching, pair it with the selected desktop under **Remote computers**.
The mobile page negotiates and opens the same owner-only relay at
`/ws/peers/<environmentId>/ws` so existing hubs can forward the connection.

The desktop app opens a paired computer's threads in its main window, through this chain:

```text
renderer ── /peers/<environmentId>/ws ──▶ local Synara backend (owner only)
         ── /mobile/bridge/<peerId>/ws ──▶ local companion (loopback, per-launch secret)
         ── /mobile/peer/ws ──▶ peer's companion (bridge credential) ──▶ peer's Synara backend
```

The local backend resolves the computer through the companion's owner-only admin socket and authenticates to the loopback bridge route with the per-launch secret named by `SYNARA_MOBILE_BRIDGE_SECRET_FILE`. Frames are relayed unparsed both ways, with a 16 MiB buffer ceiling (`1013` on backpressure) and explicit close codes; refusals stay HTTP errors before the renderer is upgraded. The renderer never receives a peer credential.

Before relaying, the backend asks the remote for `server.getEnvironment`. A remote on another release channel (flavor), or one that reports none, is refused with `403 flavor-mismatch`. The first contact records the remote's `environmentId` in the companion; a later different id is refused with `409 identity-mismatch` and never overwrites the record. An unreadable answer or unavailable companion is refused with `502`.

On the remote, a bridge connection is a `peer` session with a default-deny method policy (`apps/server/src/peerSessionPolicy.ts`). It may read snapshots, diffs, models and Git status, subscribe to the shell and a thread, and dispatch only `thread.create`, `thread.turn.start`, `thread.turn.interrupt`, `thread.approval.respond`, `thread.user-input.respond` and `thread.interaction-mode.set`. The remote refuses peer-created threads with a working directory, worktree path or non-local environment; strips provider options and computer control; forces approval-required runtime; refuses session-wide approvals and answers for a stale pending request; and records interrupts as the user's. Terminal, files, settings, `computer.*`, `device.*` and coordination methods are denied.

The bridge always dials the computer's tailnet origin first. It falls back to a VPS hub only when that computer opted in (`hubBridge` on its peer record, with exact HTTPS `hubOrigin` and `computerOrigin`; absent by default) and the tailnet link failed on the way, meaning no HTTP answer or a `5xx`. A `4xx` is the computer's own refusal and is never retried through the hub. The hub forwards only a WebSocket upgrade to `/mobile/peer/ws` that carries the `x-synara-peer-target` header naming a mapped computer, rebuilds the headers from scratch and passes only the bridge credential; admin routes and `/mcp/external` stay out of reach. The hub terminates TLS and can read this traffic, so opt in only for a hub you operate. Turn it on per computer with the **Hub fallback** switch on that computer's row in the **Devices** page, or `node extensions/mobile-remote/cli.mjs peer-hub-bridge <peer-id> on|off`. Only the owner can change it, the switch appears only when this computer has a configured hub, and turning it off removes the record; without it the bridge never uses the hub.

### Desktop entry points

**Help (?) → Remote computers** in the sidebar opens the **Devices** page in the main window. It lists this computer and the paired computers with their status, route (Tailnet or Hub) and last contact, adds a computer by pairing code or link, and removes one. The thread picker can start a thread on another computer: it reads that computer's projects and models over the bridge, suggests the project with the same repository only after you confirm, and opens the new thread at `/computers/<environmentId>/<threadId>`. The separate Remote computers window and its **File** menu item were retired.

If a login service installed from an older checkout still holds port 58091, run `service.mjs uninstall` in that checkout so the app's bundled companion takes over. Loopback requests count as desktop only when they carry no `Tailscale-*` or `X-Forwarded-*` headers, so Serve traffic cannot use the loopback Origin.

### Mates host on a server

> **Not available yet (BOTN-D19 skeleton).** A paired server, such as your VPS,
> can be planned as the one computer where all your
> [Mates](../../docs/mates.md#mates-on-another-computer) live, so they keep
> working while your Mac sleeps. Your Mac, phone and agentes.chat then see and
> talk to the Mates there over the bridge above. The setup (service user,
> systemd, provider sign-in, Git per host, Hub fallback, removal) is in
> [Mates host](VPS.md#mates-host). Adding a server over SSH (BOTN-D04) and moving
> Mates between computers (BOTN-D16) are pending.

### Flavors

Each installed app owns its companion, devices and port, and the bridge refuses a computer on another flavor:

| Installation | Companion home            | Port  |
| ------------ | ------------------------- | ----- |
| Stable       | `~/.synara-mobile`        | 58091 |
| Remote       | `~/.synara-remote/mobile` | 58093 |
| Canary       | `~/.synara-canary/mobile` | 58094 |
| CUA          | `~/.synara-cua/mobile`    | 58095 |
| Development  | `~/.synara-dev/mobile`    | 58096 |

Homes other than Stable's follow a custom app home. Only Stable honors `SYNARA_MOBILE_HOME` and `SYNARA_MOBILE_PORT` from the desktop. See [installation isolation](VPS.md#installation-isolation-and-binaries) before importing a connector or running a source CLI for another flavor.

### Keep it running on this Mac

Stop the terminal companion started above, then install the login service:

```sh
node extensions/mobile-remote/service.mjs install --origin https://your-mac.your-tailnet.ts.net:8443
node extensions/mobile-remote/service.mjs status
```

This keeps one companion on port 58091. It starts at login and restarts after a crash while following the canonical `~/.synara` data opened by `Synara.app`; it never starts a second Synara database. If the desktop app is closed, the phone shows a reconnecting page instead of a blank response and resumes when Synara opens. Keep this checkout at the installed path and rerun installation after moving it or changing the Node runtime. The Mac must remain awake, logged in, and online for remote work.

To keep a computer reachable, leave Synara open and turn on **Settings → General → Stay awake for remote access** (desktop app). The desktop then holds a sleep blocker while that setting and remote access are both on and the computer runs on AC power; on battery it pauses until power returns. The separate **Keep computer awake** setting (macOS `caffeinate`) also works. A closed laptop lid or a logged-out session can still make the computer unreachable.

To remove the login services, run `node extensions/mobile-remote/service.mjs uninstall`. Saved data and Tailscale configuration are preserved. Disable only this HTTPS listener with `tailscale serve --https=8443 off` if you also want to remove remote access.

### Keep it running on a Linux host

A Linux computer that should run Synara around the clock gets two systemd units per flavor: the headless server (`--mode web`, loopback only, no public URL) and this companion. Both run as a dedicated unprivileged account, never root, and never as the hub's `synara-hub`/`synara-tunnel` accounts. Create the account once, then install as root:

```sh
sudo useradd --system --create-home --home-dir /var/lib/synara-host --shell /usr/sbin/nologin synara-host
sudo node extensions/mobile-remote/service.mjs install [--flavor remote] [--origin https://HOST] [--node /path/to/node] [--server-entry /path/to/synara/dist/index.mjs]
node extensions/mobile-remote/service.mjs status [--flavor remote]
```

| Flavor | Units                                                                       | Data home          | Companion home            | Server / companion port |
| ------ | --------------------------------------------------------------------------- | ------------------ | ------------------------- | ----------------------- |
| Stable | `synara-host-server.service`, `synara-host-companion.service`               | `~/.synara`        | `~/.synara-mobile`        | 58191 / 58091           |
| Remote | `synara-host-remote-server.service`, `synara-host-remote-companion.service` | `~/.synara-remote` | `~/.synara-remote/mobile` | 58193 / 58093           |

Other flavors follow the same pattern (`-canary`, `-cua`, `-dev`) with the desktop's ports. `~` is the service account's home. The units set `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=tmpfs` with only the service home bound back, `ReadWritePaths` limited to that home, and `PrivateTmp`. The node executable and entry files must be owned by root or the service account and must not be group- or world-writable. Without `--node` and `--server-entry`, the installer uses the node running it and this checkout's built `apps/server/dist/index.mjs`. Without `--origin`, the companion uses an imported `vps-connection.json` or the host's MagicDNS name; a reinstall keeps the previous origin.

A unit that is already running is never restarted, because restarting the server stops its agents. A reinstall that changes a running unit writes the new file and tells you to run `sudo systemctl restart <unit>` when no agent is working. The installer refuses unit files it did not write, units defined elsewhere, and a port held by another process.

Provider logins stay on the host: run `sudo -u synara-host -H claude login` yourself; Synara never copies credentials from another computer. Pair with `sudo -u synara-host -H env SYNARA_MOBILE_HOME=<companion home> node extensions/mobile-remote/cli.mjs pair`. `sudo node extensions/mobile-remote/service.mjs uninstall [--flavor …]` stops and removes the units and keeps the account, its data and its logins.

## Configuration

| Environment variable               | Default                                        | Meaning                                                              |
| ---------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------- |
| `SYNARA_MOBILE_ORIGIN`             | this computer's MagicDNS name on HTTPS `:8443` | Exact HTTPS origin used by the phone.                                |
| `SYNARA_MOBILE_UPSTREAM`           | auto-discovered                                | Explicit loopback origin override for development and tests.         |
| `SYNARA_MOBILE_DESKTOP_HOME`       | `~/.synara`                                    | Desktop data home used for discovery.                                |
| `SYNARA_MOBILE_UPSTREAM_TOKEN`     | unset                                          | Token for an explicit development upstream.                          |
| `SYNARA_MOBILE_PORT`               | `58091`                                        | Companion loopback port.                                             |
| `SYNARA_MOBILE_HOME`               | `~/.synara-mobile`                             | Private keys, sessions, preferences, checkpoint, and pending pushes. |
| `SYNARA_MOBILE_HUB`                | unset                                          | `1` runs the VPS hub without local desktop discovery.                |
| `SYNARA_MOBILE_HUB_PEERS`          | unset                                          | Operator-owned logical HTTPS origin → fixed loopback URL map.        |
| `SYNARA_MOBILE_TRUSTED_PROXY_HOPS` | `0`                                            | Exact trusted forwarding depth for hub rate limits, from `0` to `8`. |
| `SYNARA_MOBILE_CHISEL_PATH`        | bundled/provisioned executable                 | Absolute path to the pinned Chisel 1.12.0 executable.                |

Automatic discovery supports macOS and Windows, plus a headless host on Linux. A headless server started with `synara --host-companion` (or `SYNARA_HOST_COMPANION=1`) runs in web mode on loopback, mints its own local credential in-process (never in the environment, argv or `ps`) and publishes it in its owner-only `<SYNARA_HOME>/userdata/server-runtime.json`. It refuses to start with a non-loopback host, a public URL, `--mode desktop` or an explicit auth token (the desktop backend ignores an inherited `SYNARA_HOST_COMPANION`). Run the companion as the same user with `SYNARA_MOBILE_DESKTOP_HOME` set to that home; discovery checks the file's owner and `0600` mode and challenges the live server before using the credential. The credential changes on every server restart. Running the host as a Linux service is not covered yet. An explicit upstream override must accept the read-only companion connection from loopback; use it only for development or tests. The browser proxy preserves Synara's authentication policy and never sends the desktop credential to the phone.

An imported private `vps-connection.json` takes precedence over
`SYNARA_MOBILE_ORIGIN` for new hub pairing links. The source companion also
preserves direct access through its verified local Tailscale hostname and
existing device cookies, without changing Serve routes or automatically pairing
peers. Tailscale availability does not block the VPS connection. Hub mode
requires an explicit HTTPS origin. Use [the operator guide](VPS.md) for its
trusted proxy and endpoint mapping rules.

## Updating this computer from another one

A paired computer can read this computer's update state, but it can install a Synara or provider update here only with a **may update this machine** grant. Grant it on the computer that will be updated, to the bridge session of the computer that runs the [fleet update](../../docs/core-concepts.md#updating-several-computers):

```sh
node extensions/mobile-remote/cli.mjs devices            # find the computer's session (kind: peer) and its grant
node extensions/mobile-remote/cli.mjs peers grant-maintenance DEVICE_ID
node extensions/mobile-remote/cli.mjs peers revoke-maintenance DEVICE_ID
```

- Only the owner's admin socket grants, revokes or reads a grant; a computer cannot grant itself. Only computer sessions (`kind: peer`) can hold one.
- A grant lasts 30 days. An expired grant counts as none. Revoking the session, removing or declining the computer, or the computer revoking itself also drops it.
- Without a live grant, every update call from that computer is denied and the fleet update shows this computer as **No update permission**.

With a grant, this computer still checks every relayed update call itself:

- Only four methods cross the bridge: the maintenance inventory, desktop update status, desktop update (download or install) and provider update. Classifying a new server method as maintenance does not expose it.
- An install must carry `confirmRestart` and the expected version. The caller's flavor must match this computer's (`flavor_mismatch` otherwise), the version must be newer and on this flavor's release lane (`not_newer`), and a second download or install while one runs is refused (`already_updating`).
- One install per computer every two minutes, whichever computer asks, and six update actions per calling computer per hour. These refusals carry the time to wait. Status and inventory reads are not limited.
- Every update action and refusal is appended to `maintenance-audit.jsonl` in this flavor's server logs directory, with only the time, caller kind, calling computer id, method, action, expected version and result: never payloads, error messages, prompts, paths or project names. The file rotates by size at 1 MiB. A failed audit write does not block the call.
- Before installing, the server writes a [pre-update database backup](../../docs/disk-retention.md#pre-update-backups) and refuses without enough disk space.

## Devices and recovery

```sh
node extensions/mobile-remote/cli.mjs devices
node extensions/mobile-remote/cli.mjs revoke DEVICE_ID
node extensions/mobile-remote/cli.mjs pair
```

Administration uses a private Unix socket on macOS; Windows uses a per-home named pipe plus a bearer credential from the owner-private data store. Sessions expire after 90 days. Revoke a lost phone on its host computer; its browser and sockets lose access. Each device controls its own preferences. Tokens are stored as hashes. Web Push subscriptions and VAPID keys stay in the private data directory; do not commit or share it.

Notification defaults: main task completed/failed, approval needed, user input needed. Subagent completion, stop and failure do not produce lifecycle alerts; subagent requests that need your approval or answer still link to that child conversation. The filter applies to live updates, delayed completions and reconnect recovery, including older checkpoints.

Alerts now show the task title and up to 200 characters of context: the final assistant result, failure reason, approval action or pending question. Common credential formats are redacted and Markdown is reduced to plain text. These previews can appear on the phone's lock screen. An eligible alert makes one read-only `orchestration.getThreadDetailSnapshot` request using the negotiated local connection settings, limited to two seconds and 8 MiB; unavailable/oversized details fall back to the task title and a description of the required action. Full transcripts are not retained by the companion. Its checkpoint retains bounded task titles and lifecycle metadata; the durable push queue retains the short notification preview until delivery or expiry.

Android supports a **Responder**, **Revisar ação** or **Ver conversa** button when the browser offers notification actions. Buttons and notification taps open the conversation; they never approve or execute work directly. Alerts of the same kind for one thread replace their previous notification instead of stacking. Event deduplication and per-device preferences still apply.

Delivery has a one-hour expiry and bounded retries; invalid subscriptions are removed. Web Push is best effort, not a guaranteed paging system.

The monitor negotiates Synara protocol epoch 1, revisions 1-3, and stops on incompatibility instead of guessing a new protocol. First connection establishes a silent baseline. After reconnect it compares known tasks' latest state with a bounded checkpoint, recovering at most 20 recent changes from the last 24 hours. The shell protocol is a state stream, not a full event history: intermediate states, tasks first seen during downtime, or consecutive approval requests with an unchanged boolean flag can be missed. Do not treat a lack of notification as proof no work needs attention.

If a device cannot resolve the `ts.net` name, check `tailscale dns status`. MagicDNS may be disabled locally even while it is enabled for the tailnet. Configure Tailscale DNS on the device used to open the app. Do not bypass a certificate warning.

An online Tailscale device can still return HTTP 502 when its Serve route cannot reach the local companion. This does not prove that the desktop was closed. Update Synara on that computer to receive the bundled recovery fixes. The peer selector refreshes availability every five seconds while visible and checks again when the page or network returns. These status reads preserve unsaved preferences and do not repeatedly renew push subscriptions. Gateway failures during navigation show a page that retries automatically instead of an empty response. Failed uploads and other mutations are never automatically replayed. An independently installed login service must be updated separately, because it owns the companion while running.

## Desktop consumer signature

macOS releases use the persistent ad-hoc `TrapRAM Signing` identity so updates keep the same code-signing identity. Before local publication, verify leaf SHA-1 `0a15f0539b0f02a8d880e637b0c2744f1f0b5dfb`, select the identity explicitly with `CSC_NAME=TrapRAM Signing`, and use `SYNARA_MAC_SIGNING_MODE=adhoc`. The manually dispatched **Release Desktop** workflow uses this same identity from repository secrets, publishes macOS and Windows artifacts, and includes both updater channels. Applying a desktop update replaces its bundled companion; a separately installed login service keeps its existing checkout until updated locally. This certificate is not notarized, so macOS may require `xattr -cr /Applications/Synara.app` once after the first DMG download, just as with TrapRAM.

## Update the fork

### Windows compatibility audit (2026-09-12)

- The Effect Node patch forwards Windows quoting and hidden-process flags. Remote turns use the same orchestration/provider launch path as local turns. The Windows integration test now exercises the shared Effect launcher; actual Win32 execution must be checked on Windows.
- The Legend List scroll patch is browser JavaScript without an OS-specific branch; no Windows-only dependency was found in that patch.
- **The bundled Luna/Fast Codex is not available on Windows.** Its Rust patch is platform-neutral, but the release, updater and desktop bundle only provide `aarch64-apple-darwin`. Windows uses the configured external Codex. Supporting the managed patch there needs a Windows artifact and build/Actions work, intentionally left to the separate build task.
- The mobile companion has Windows discovery, an authenticated admin pipe and a per-user login task. Tests on macOS cover discovery/proof/rotation, proxy authentication, pairing/revocation and Android installation UI. A Windows machine is still required to verify Task Scheduler, ACLs, named pipes and an actual provider turn end to end.

Run the extension suite on Windows with `node --test extensions/mobile-remote/lib/*.test.mjs`. The optional `SYNARA_MOBILE_LIVE_TEST=1` test still expects macOS tools and an existing server build; leave it disabled on Windows. No active Synara instance needs to be restarted to run the default isolated fixtures.

`origin` is your fork; `upstream` is the original Synara repository. Keep `main` as the upstream baseline and this feature on `codex/mobile-remote` until you choose to merge it.

```sh
git fetch upstream
git merge upstream/main
npm ci --prefix extensions/mobile-remote
node --test extensions/mobile-remote/lib/*.test.mjs
```

Companion source lives under `extensions/mobile-remote`; desktop launch/window
integration and artifact staging also have changes in their owning packages.
Protocol and HTML changes still require the adapter/proxy tests and a real
conversation smoke check. If upstream adds the same directory, resolve that
naming collision explicitly.

## Validation

```sh
node --test extensions/mobile-remote/lib/*.test.mjs
```

Tests cover pairing, session revocation, preferences, proxy transport, URL restrictions, lifecycle baseline/deduplication, reconnection, and compatibility failure. A real iPhone acceptance check is still necessary: install, pair, allow push, receive test with the app closed, change categories, and open/respond to a real task from its notification.

These standalone tests do not replace the root repository's required formatting,
lint, typecheck and affected-package checks. See [AGENTS.md](../../AGENTS.md).

## References

- Synara's logo and PNG icons are copied unchanged from `apps/web/public`; the header bell references the upstream-served Central Icons asset instead of redistributing a separate copy. Their original notices and provenance remain with the upstream repository.
- Colmeia (the user's local checkout): reference for PWA, Tailscale Serve, and Web Push architecture; this implementation does not import its runtime.
- [Apple/WebKit: Web Push for iOS Home Screen apps](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)
- [Android installability requirements](https://web.dev/articles/install-criteria)
- [Samsung Internet PWA support](https://developer.samsung.com/internet/android/web-developer-guide.html)
- [Tailscale Serve documentation](https://tailscale.com/docs/reference/tailscale-cli/serve)
