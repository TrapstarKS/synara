# Hosted agentes.chat alongside Synara

Synara can open a separately hosted agentes.chat workspace from **Bots →
agentes.chat workspace**. Enter its HTTPS URL once on each viewing computer.
On desktop, **Open in Synara** embeds it using a sandboxed browser session with
no access to Synara’s native bridge. **Connect to Synara agents** adds its official
MCP through OAuth; workspace tasks and replies then become available to Synara
agents. Web and mobile retain an external-browser fallback.

The two applications keep their own authentication, databases, permissions and
provider configuration. Opening the workspace does not copy Synara sessions or
connectors, and does not start a model request.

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
