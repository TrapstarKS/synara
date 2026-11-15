# Hosted agentes.chat alongside Synara

Synara can open a separately hosted agentes.chat workspace from **Bots →
agentes.chat workspace**. The owner saves its HTTPS address on the execution
computer; paired Remote Control clients receive only that origin automatically.
Bots remains available when the Hubs sidebar section is hidden.
On desktop, **Open in Synara** embeds it using a sandboxed browser session with
no access to Synara’s native bridge. **Connect to Synara agents** adds its official
MCP through OAuth; workspace tasks and replies then become available to Synara
agents. Web, mobile and Remote Control retain an external-browser fallback.
Their overview can read only the configured workspace through an existing MCP
connection; connector authorization and address changes remain owner actions.
Browser logins and notification preferences are not copied between devices.

The two applications keep their own authentication, databases, permissions and
provider configuration. Opening the workspace does not copy Synara sessions or
connectors, and does not start a model request.

## Inside Synara

The Bots overview reads agents, channels and recent tasks through the connected
workspace MCP. It fetches only display metadata, on opening or refreshing the
view; it does not ask a model to generate the dashboard. Select a row to open the
corresponding conversation. The embedded workspace keeps its page alive when
switching between Synara routes. Its Workspace menu opens conversations, tasks,
wiki, files, calendar, routines, approvals, notifications, connections, accounts
and devices. Those features still use agentes.chat’s own permissions.

On desktop, **This computer** pairs an app-managed runner with that workspace.
Choose local commands, Codex and/or Claude Code before enrolling, then approve
the pairing in the workspace. Synara downloads the runner from the chosen HTTPS
origin, stores its hash and checks that hash on subsequent launches. It does not
automatically update downloaded runner code. Each origin gets a separate private
profile and working directory; Synara never copies its provider credentials.
Installed local provider CLIs and separate logins are required to use local AI.
Screen control, browser control and interactive terminals are not supported by
this connection. The upstream runner may let already launched background jobs
finish after the runner stops. Pause stops new work; disconnect revokes pairing.

The connection resumes with Synara if enabled. **Stop** disables startup until
resumed. Windows, macOS and other computers enroll separately; remote-control
pairing and hosted-workspace enrollment are separate connections.

## Hosting boundaries

Run the official agentes.chat application and PostgreSQL in a separate Compose
project. Pin the app image by digest and keep its source revision available from
the app's About screen. Use a private database network and persistent database
and file volumes. Publish the app only on a free loopback port behind the existing
nginx. Keep nginx's existing virtual hosts unchanged.

Set `PUBLIC_URL` to the new host, keep `ALLOW_SIGNUP=false`, and reserve the first
account with an `OWNER_CLAIM_SHA256` token. Store `AGENTES_SECRET`, the database
password and the one-time claim link in files readable only by the operator.
Create the owner before inviting other users. Back up both PostgreSQL and file
storage, along with the encryption secret; a database dump alone cannot recover
encrypted credentials without that secret.

A new nginx virtual host needs WebSocket upgrades, streaming responses without
buffering, sufficiently long proxy timeouts, and the upstream's documented body
limits. Issue a certificate only after DNS resolves to that server. Check
`nginx -t` before a graceful reload, then verify the new health endpoint and the
existing Synara host.

Connected computers use agentes.chat's own runner and enrollment flow. They do
not inherit Synara's remote-control pairing. The workspace header’s **Connect a
computer** opens its Devices page to pair Windows, macOS and Linux runners. Do not give agents unrestricted
commands on a shared production VPS merely to enable the web workspace. Pair a
dedicated computer or isolated runner when computer tools are needed.

## Google without Composio

Google **sign-in** for the workspace only authenticates a human. It does not
authorize an agent to read Gmail or Drive.

Two direct paths are available:

- Native Synara Google connectors use Google's official Workspace MCP servers
  and require its Developer Preview enrollment. See [Bots](bots.md#google-directly).
- A separately hosted
  [Workspace MCP](https://github.com/taylorwilsdon/google_workspace_mcp) server
  calls standard Google APIs with a user-owned OAuth app. Its OAuth 2.1 endpoint
  can be added as a custom MCP connector in agentes.chat, without Composio.
  Follow its [deployment documentation](https://workspacemcp.com/docs/deployment).

For the second path, enable only the Google APIs you need, configure a **Web
application** OAuth client with the service's exact public callback URL, and keep
its JSON credentials on the server outside source control. Use OAuth 2.1 with
persistent encrypted proxy storage and a stable signing key. Limit MCP client
redirects to the consuming workspace's callback when possible. A test-mode
Google app must include the intended account in its test users.

Each agentes.chat connector represents the authorized Google account at the
organization level. Grant its tools only to intended agents and retain approval
for sending, deleting or other sensitive operations. Multiple Google accounts
need separate connector authorizations. A successful OAuth redirect alone is
not proof that Gmail or Drive works: verify a bounded read call with the selected
account before enabling routines or publishing a release.
