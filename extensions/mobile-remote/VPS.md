# Self-hosted mobile hub

The VPS hub serves the existing Synara PWA and computer picker through one public
HTTPS origin. The phone needs internet access, not Tailscale. Each computer opens
an authenticated outbound Chisel tunnel to the VPS; its repositories, provider
login and running agents stay on that computer. Keep the execution computer awake
with Synara open ([keep it awake](README.md#keep-it-running-on-this-mac)). The gateway can read proxied traffic and holds peer sessions, so
it is part of the trusted controller.

```text
Phone / browser → HTTPS hub.example.com → VPS companion hub
                                             ↓ fixed loopback peer port
                                   outbound Chisel tunnel from computer
                                             ↓
                                   companion → local Synara backend
```

This is separate from the built-in account-based [remote workspace transport](../../docs/remote-connections-v2.md).
The PWA hub uses its own device pairing and does not need WorkOS or the account
API. Native workspace connections retain their own account, pairing and transport
requirements. Existing direct Tailscale access can remain available alongside
the VPS connection.

## VPS services

Use a dedicated DNS name and valid HTTPS certificate for the hub. The deployed
layout is:

| Component              | Location / listener                                              |
| ---------------------- | ---------------------------------------------------------------- |
| Hub application        | `/opt/synara-hub/app/server.mjs` and `cli.mjs`                   |
| Node runtime           | `/opt/synara-hub/runtime/bin/node` (24.13.1)                     |
| Chisel server          | `/opt/synara-hub/chisel` (1.12.0), loopback port `8789`          |
| Hub listener           | `127.0.0.1:8788`                                                 |
| Hub device/peer state  | `/var/lib/synara-hub/state`, owned by `synara-hub`               |
| Operator configuration | `/etc/synara-hub`, private to root                               |
| Tunnel access rules    | `/var/lib/synara-tunnel/users.json`, readable by `synara-tunnel` |
| Services               | `synara-hub.service`, `synara-tunnel.service`                    |
| Nginx site             | `/etc/nginx/sites-available/synara-hub`                          |

Install the application dependencies or deploy the bundled server/CLI. Create the
two service users and their writable directories before running the operator
tool. Run the hub service as `synara-hub`, with working directory
`/opt/synara-hub/app`, `EnvironmentFile=/etc/synara-hub/hub.env`, and:

```ini
ExecStart=/opt/synara-hub/runtime/bin/node /opt/synara-hub/app/server.mjs
Restart=on-failure
```

The tunnel service runs the pinned Chisel server as `synara-tunnel`, allows reverse
forwarding, and reads its access rules from `users.json`. Keep its persistent
server identity across restarts. Save its verified SHA256 fingerprint in
`/etc/synara-hub/fingerprint`; the operator tool copies that fingerprint into each
private connector configuration. A new key requires deliberate re-enrollment.
Neither service needs a public listener of its own.

Nginx terminates HTTPS on port 443 and forwards these routes:

| Public route    | Private destination     |
| --------------- | ----------------------- |
| `/tunnel`       | `http://127.0.0.1:8789` |
| All other paths | `http://127.0.0.1:8788` |

Preserve the public `Host` and browser `Origin`; enable HTTP/1.1 WebSocket upgrades
on both routes. Disable response buffering for application streams, allow the
application's supported upload sizes, and set timeouts longer than the tunnel
and peer heartbeats. Overwrite `X-Forwarded-For` with `$remote_addr` at this single
public edge; do not append untrusted incoming values. Do not forward a supplied
`Tailscale-User-Login`. The hub uses `SYNARA_MOBILE_TRUSTED_PROXY_HOPS=1`; change the
count only when the actual trusted proxy chain changes. Do not expose ports 8788,
8789 or the per-computer reverse ports through the VPS firewall.

## Enroll an execution computer

The following operator commands run from a checkout on the VPS. Replace
`hub.example.com` with the chosen public origin. The example name `laptop` and
port `62001` are placeholders; assign a different name and port to each computer.

```sh
sudo env SYNARA_HUB_ORIGIN=https://hub.example.com \
  /opt/synara-hub/runtime/bin/node \
  extensions/mobile-remote/deploy/manage-hub.mjs add laptop 62001
```

`manage-hub.mjs` requires root. It writes a private host registry, per-host tunnel
access rules, the hub environment file and
`/etc/synara-hub/connector-configs/laptop.json`, then restarts the two services if
they are running. The accepted port range is 62000–62999; the hub supports at most
32 mapped computers. The tool refuses reused names and ports.

The connector file contains `version`, `publicOrigin`, `tunnelUrl`, `fingerprint`,
`auth` and `reversePort`, plus an optional `ssh` object described below. Treat the entire file as a credential. Transfer it over
an approved private channel; never put its contents in a commit, command argument,
chat, screenshot or log. On the execution computer, as the user running Synara:

```sh
node extensions/mobile-remote/cli.mjs vps-import /private/path/laptop.json
node extensions/mobile-remote/cli.mjs vps-status
```

`vps-import -` also accepts the file over stdin. The importer writes
`vps-connection.json` in the selected mobile home with private permissions; it
rejects oversized or invalid configurations and unsafe storage paths. `vps-status`
prints only non-secret connection metadata. Restart Synara after import. The
saved configuration's logical origin takes priority over an old
`SYNARA_MOBILE_ORIGIN` inherited from a Tailscale service.

Importing a VPS connector preserves existing phone pairings. When local
Tailscale is available, the source companion verifies this machine's current
`Self.DNSName` and accepts its HTTPS origin as a secondary route: port 8443 by
default, or the port of an explicit `SYNARA_MOBILE_ORIGIN` naming that same
machine. Its Host and Origin must match; forwarded headers and another
computer's hostname cannot authorize an alias. Existing direct-route cookies
continue working. The companion only reads local Tailscale status: it does not
alter Serve routes or enable automatic peer pairing through the VPS's logical
name. Preserve the existing Serve route to this installation's companion port.
The VPS route starts independently when Tailscale is absent or unavailable.

The logical name, for example `https://laptop.hub.example.com`, identifies the
peer to the hub and companion. It needs neither public DNS nor a separate HTTPS
certificate. Do not open it in the phone browser. The hub maps that exact origin
to the assigned `http://127.0.0.1:62001` tunnel and preserves its Host/Origin on the
private hop. Unmapped origins are rejected instead of resolved on the network.

The operator tool generates these hub settings:

| Variable                           | Purpose                                                        |
| ---------------------------------- | -------------------------------------------------------------- |
| `SYNARA_MOBILE_HUB=1`              | Run without a local desktop, monitor or fake local computer    |
| `SYNARA_MOBILE_ORIGIN`             | Public HTTPS origin used by phones                             |
| `SYNARA_MOBILE_HOME`               | Private hub device and peer state                              |
| `SYNARA_MOBILE_PORT`               | Hub's loopback listener                                        |
| `SYNARA_MOBILE_TRUSTED_PROXY_HOPS` | Exact trusted forwarding depth for rate limits                 |
| `SYNARA_MOBILE_HUB_PEERS`          | JSON map of logical HTTPS origins to fixed loopback HTTP ports |

Now pair the hub as a device of the execution computer. This is separate from
tunnel enrollment. For example, pipe the execution computer's one-use pairing
URL directly to the VPS, without putting it in an argument or printing it:

```sh
node extensions/mobile-remote/cli.mjs pair | \
  ssh operator@vps.example.com \
  'sudo -u synara-hub env SYNARA_MOBILE_HOME=/var/lib/synara-hub/state /opt/synara-hub/runtime/bin/node /opt/synara-hub/app/cli.mjs peer-add Laptop -'
```

Use an SSH identity with the necessary authorized administrative access. The
remote CLI talks to the hub's owner-only admin socket; it never resolves the
logical name directly. Pairing codes expire after 15 minutes and are single-use.
The hub's peer session expires after 90 days; repeat this owner pairing when
required. VPS mode does not automatically enroll or renew devices through
Tailscale.

## Connect a hosted MCP client

A hosted application such as agentes.chat can call one paired computer at
`https://hub.example.com/mcp/hosts/<peer-id>`. Use the peer ID returned by the
hub's existing peer enrollment, not a hostname or an arbitrary upstream URL.
Both the hub and that computer's companion need the hosted MCP relay version.

Create and pair a separate Synara external integration on that computer, then
store its `syn_mcp_v1_…` credential as the hosted client's bearer API key. Its
project and capability grants remain authoritative on the execution computer.
The hub's browser pairing, tunnel credential and desktop startup token do not
grant MCP authority and must not be used as API keys.

This endpoint accepts bounded JSON `POST` requests only. It relays to the fixed
`/mcp/external` route over the configured private tunnel, adds the hub's existing
peer session only on that internal hop, and forwards no browser cookies. It does
not accept target URLs, query overrides, redirects or server-sent event sessions.
The computer verifies each external credential and can revoke it independently;
removing the computer from the hub also stops its in-flight relay requests.

## Open the PWA

Generate a separate phone pairing link on the hub with its CLI `pair` command,
running as `synara-hub` with the same `SYNARA_MOBILE_HOME`. Open the public hub
link in the phone browser, install the PWA, and pair in that installed context.
If another browser already consumed the link, generate a new one. Select a
computer from the existing picker. An empty hub shows an empty picker until a
computer is paired; the VPS does not become an execution computer.

The desktop app no longer has a separate Remote Computers window; its
**Devices** page and thread picker reach paired computers over the
[desktop bridge](README.md#desktop-bridge-between-computers). A tunnel credential
never signs a browser in. Browser state remains on the public hub origin when
switching computers. Push notifications are sent by the hub; alerts created
while a peer link is down are not replayed.

To offer the [separate Mates app](README.md#mates-on-the-iphone-home-screen), update
the hub server and its `public` assets together, then update each desktop companion.
Back up the existing application and private state first. Keep the service environment,
state directory, device pairings and tunnel credentials unchanged. After restarting the
hub, check that `/mates/install` serves the Mates manifest, both computers reconnect
and a test notification opens in the correct app. A desktop update alone cannot
publish these routes on a self-hosted hub.

## Desktop bridge through the hub (opt-in)

The computer-to-computer bridge dials the tailnet first. It uses this hub only
for a computer whose peer record opts in (`hubBridge` with `enabled: true` and
exact HTTPS `hubOrigin` and `computerOrigin`), and only after the tailnet link
failed on the way (no HTTP answer or a `5xx`). A `4xx` from the computer is a
refusal and is never retried through the hub. Without the opt-in, which is the
default, the bridge never touches the hub. The owner turns it on per computer
with the **Hub fallback** switch on that computer's row in the **Devices** page,
or with `node extensions/mobile-remote/cli.mjs peer-hub-bridge <peer-id> on|off`;
the companion fills in this hub's origin and the computer's paired origin.

The hub accepts the bridge only as a WebSocket upgrade to `/mobile/peer/ws` that
carries the `x-synara-peer-target` header naming a mapped logical origin. It
forwards to that computer's fixed `/mobile/peer/ws` over its tunnel, never the
requested path or query, builds the headers from scratch, and passes only the
`synara-bridge` credential, so admin routes and `/mcp/external` stay out of
reach. The computer sees the link with route `hub`. The hub terminates TLS and
can read bridge traffic like any proxied traffic, so opt in only for a hub you
operate.

## Installation isolation and binaries

Use the mobile home belonging to the intended installation for every CLI import,
pairing or status command. Packaged defaults are:

| Installation | Mobile home               | Companion port |
| ------------ | ------------------------- | -------------- |
| Stable       | `~/.synara-mobile`        | 58091          |
| Beta         | `~/.synara-beta/mobile`   | 58092          |
| Remote       | `~/.synara-remote/mobile` | 58093          |
| Canary       | `~/.synara-canary/mobile` | 58094          |
| CUA          | `~/.synara-cua/mobile`    | 58095          |
| Development  | `~/.synara-dev/mobile`    | 58096          |

Custom app homes change the non-Stable mobile directories accordingly; only
Stable honors `SYNARA_MOBILE_HOME`/`SYNARA_MOBILE_PORT` from the desktop. The
desktop bridge refuses a computer on another flavor (`403 flavor-mismatch`). Set
`SYNARA_MOBILE_HOME` when using the source CLI for those installations; do not
copy Stable's device state or connector credentials into Beta. Give each
installation a distinct host enrollment if both will connect. A standalone
`server.mjs` process also needs its own unused `SYNARA_MOBILE_PORT`. The legacy
login service defaults to Stable's directory/port and is not a Beta service.

Desktop artifacts include Chisel **1.12.0**, verified against the pinned archive
SHA256 for their platform. Its executable and license are outside asar under
`Resources/mobile-tunnel` (the Windows executable is `chisel.exe`). The runtime
refuses another Chisel version. A source checkout can provision its binary with:

```sh
node scripts/provision-vps-tunnel.ts --destination extensions/mobile-remote/bin
```

The standalone companion finds `bin/chisel` or `bin/chisel.exe`; an absolute
`SYNARA_MOBILE_CHISEL_PATH` may select a separately provisioned binary. The
companion owns the tunnel runner, restarts failures with bounded backoff and
stops it on shutdown. The tunnel auth value goes through the child environment,
not argv or logs. A tunnel reconnect does not restart Synara's backend or replay
failed user mutations.

### Native OpenSSH alternative

An operator may add `ssh` to the existing connector configuration when the
installed security software blocks Chisel. This selects the operating system's
OpenSSH client; it does not download another binary or require disabling the
security software. The original configuration fields remain required.

The `ssh` object accepts exactly `host` (IPv4/DNS), `port`, `user`, `privateKey`
(an unencrypted OpenSSH PEM, at most 8 KiB), and `hostKey` (the server's complete
`ssh-ed25519` public key). The complete import remains limited to 16 KiB. The
operator must configure a dedicated SSH user/key restricted to that computer's
assigned reverse loopback port, with shell access and other forwarding denied.
`manage-hub.mjs` does not provision SSH accounts or keys.

The companion writes `vps-ssh-key` and `vps-ssh-known-hosts` privately beside the
configuration. It uses `SystemRoot\System32\OpenSSH\ssh.exe` on Windows and
`/usr/bin/ssh` elsewhere; an absolute `SYNARA_MOBILE_SSH_PATH` is an operator
override. The runner verifies OpenSSH, ignores user/system SSH configuration,
requires the supplied host key, disables password prompts, and forwards only
the assigned loopback port. Key contents are never command arguments or child
environment values. The same owner-controlled runner, retry and shutdown path
applies to SSH and Chisel.

## Revoke and maintain

- Lost phone/browser: use the hub CLI `devices`, then `revoke DEVICE_ID`. This
  invalidates its cookie and closes its active WebSockets.
- Remove a computer: use hub CLI `peers` and `peer-remove PEER_ID` (it asks the
  computer to revoke the hub's phone and bridge sessions, then records a
  tombstone so the computer is never re-paired on its own), then run
  `manage-hub.mjs revoke laptop` as root with the same `SYNARA_HUB_ORIGIN`.
  The operator command removes its map and tunnel credential, restarting both
  services to close established tunnels. Other computers reconnect after this
  restart. Retire any old private connector export as well; revocation does not
  delete exported files from either computer.
- For an SSH-enrolled computer, also remove its authorized key or disable its
  dedicated SSH user and terminate that user's established forwarding session.
  Verify the assigned loopback listener closes. Restarting Chisel or reloading
  SSH configuration alone does not revoke an already authenticated SSH tunnel.
- Reissue a computer: revoke the old enrollment before `add`; import its new
  private configuration, restart Synara and repeat owner pairing.
- Disable the VPS connector: stop its companion, remove only that
  installation's `vps-connection.json`, then restart with its intended Tailscale
  settings. Preserve `state.json`, pairing records and Synara's databases.
- `manage-hub.mjs list` prints names/ports without credentials. `sync` rebuilds
  access rules and environment from the private registry and restarts running
  services. It does not start stopped services; use the service manager for that.

Check service status and the non-secret CLI status before changing state. A
working tunnel is not proof the local Synara backend is ready. Acceptance needs
the real phone on cellular without a VPN: pairing, computer switching, a prompt
and reply, an attachment, push with the app closed, reconnect and revocation.
The isolated extension tests do not establish those physical-network results.

A bare `/ws` connection is not a valid backend smoke test. Synara first negotiates
at `/ws/negotiate`, then opens `/ws` with the returned protocol revision and server
generation. Use the flow in `lib/live.test.mjs`; an upstream negotiation refusal
can appear as a proxy 502 even when the tunnel works.

## Desktop computer picker

The main window's computer directory and the sidebar computer picker use a
dedicated Electron session (`persist:synara-remote-computers`). The app now authorizes that session automatically through the local
owner-only admin socket and the configured hub. The hub confirms a short-lived
nonce through the already paired computer; tunnel credentials never become a
browser session. Desktop tickets are one-use, expire after 30 seconds, and do not
replace a pending phone QR code.

The same upstream `ComputerPicker` control is used for VPS peers without treating
them as cloud-account hosts. Offline entries cannot be selected. Web peer changes
save pending editor buffers and start at the chosen computer's root; they do not
reuse a thread/project path from another computer.

Update the hub and independently installed companions together with the desktop
app. An older companion without the owner-confirmation route cannot automatically
pair the desktop app. Phone pairing remains available through the normal
private QR link.

## Mates host

> **Not available yet.** This section is a skeleton for running your
> [Mates](../../docs/mates.md#mates-on-another-computer) on this server around
> the clock. Parts marked **Pending** depend on the SSH server setup
> (BOTN-D04) and on moving Mates between computers (BOTN-D16). Commands named in
> a Pending note do not exist yet; do not run them.

Today this VPS is only a hub: it relays traffic, and agents, repositories and
provider sign-ins stay on your computers. A **Mates host** is different. It runs
a headless Synara server and its own companion on the same VPS, pairs with your
Mac like any other computer, and keeps your Mates working while the Mac sleeps.
The hub keeps doing only its relay job.

### Service user and layout

> **Pending (BOTN-D01, D02, D03).** The headless host mode, the Linux service
> install and the Linux bundle are not released yet. Paths below are the plan.

- Run the host as its own service user, `synara-host`. Do not reuse the hub's
  `synara-hub` user or its `/opt/synara-hub` and `/var/lib/synara-hub` folders.
- Each flavor gets its own folder and port, as in
  [Installation isolation and binaries](#installation-isolation-and-binaries).
  Stable pairs only with Stable, and Remote only with Remote.
- The server listens only on loopback and has no public URL.
- Nothing runs as root.

### systemd units

> **Pending (BOTN-D02).** `service.mjs` installs a background service on macOS
> and Windows only today; Linux support comes with this card.

Two units are planned, one for the headless server and one for the companion.
Both use these protections:

| Setting           | Value                        |
| ----------------- | ---------------------------- |
| `User`            | `synara-host`                |
| `NoNewPrivileges` | `yes`                        |
| `ProtectSystem`   | `strict`                     |
| `ReadWritePaths`  | only the service user's home |
| `PrivateTmp`      | `yes`                        |

An update never restarts a unit that is already running, because a restart would
stop running agents.

### Add the server from your Mac

> **Pending (BOTN-D04, D05).** Planned as **Devices → Add server (SSH)**, with a
> CLI equivalent. There is no command for it yet.

Before you start, run plain `ssh` to the server once (for example
`ssh vps.example.com`) so its host key is in your `known_hosts`. Synara uses your
own OpenSSH with that host key, without agent forwarding or X11, and stops when
the key is unknown. It creates no SSH keys.

Planned steps: copy the checked bundle, start the units, then pair. Pairing uses
the same one-use link as [Enroll an execution computer](#enroll-an-execution-computer)
(`cli.mjs pair`), run on the server and redeemed on your Mac.

### Provider sign-in

Sign in to Claude, Codex or another provider on the server yourself, over SSH,
as the `synara-host` user. Synara never copies a sign-in from your Mac. Which
account you use there is your choice.

> **Pending (BOTN-D05).** The exact command to copy will be shown in the setup
> window.

### Git on the server

Give the server its own deploy key or fine-grained token, limited to the
repositories your Mates need, and store it in the service user's home with
private permissions (`0600`). Synara does not copy your Mac's GitHub sign-in.
Repositories are cloned on the server when Mates move there or when a mate adds
a project.

### Route between your Mac and the host

- If the VPS is on your tailnet, the bridge uses the tailnet.
- If not, turn on **Hub fallback** for the host's row in **Devices**. The hub on
  the same VPS then forwards to the host's companion. See
  [Desktop bridge through the hub](#desktop-bridge-through-the-hub-opt-in).

No new tunnel is needed.

### Let Mates use your Mac

> **Pending (BOTN-D04, D13).** Off by default.

A planned **Allow Mates to use this Mac** option pairs the host back to your
Mac and turns on **Agents may work here** for the Mac on the host. Each task on
the Mac still asks you first.

### Move Mates and handle two hosts

> **Pending (BOTN-D16, D17).**

Moving Mates between your Mac and this server, and what happens when both claim
to host them, are described in
[Move Mates to another computer](../../docs/mates.md#move-mates-to-another-computer)
and [Two Mates hosts](../../docs/mates.md#two-mates-hosts).

### Remove the host

- Remove the host on your Mac in **Devices**, or with
  `node extensions/mobile-remote/cli.mjs peer-remove <peer-id>` (see
  [Revoke and maintain](#revoke-and-maintain)). The host then cannot pair again
  on its own.
- Sign out of the provider on the server, and delete the server's Git key or
  token.
- Stop the host's units and remove its service user when you no longer need it.

> **Pending (BOTN-D05).** A **Forget server** button that does the Mac side in
> one step.
