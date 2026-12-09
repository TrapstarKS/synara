# Bots and connected services

The **Bots** icon opens the configured agentes.chat workspace directly on desktop.
Synara’s former native Bots dashboard is retired. Existing Hub projects, coordinator
threads, files and schedules remain available through Hubs; opening Bots never deletes
or restarts them.

The hosted page keeps its session and current conversation when switching routes.
Web and Remote Control open the workspace in the browser. **Workspace settings**
contains the workspace address, MCP connection, computer runner, and reverse Synara
connection. Notifications remain available from the embedded header.

## Let hosted agents use Synara

After signing in to agentes.chat inside Synara, open **Workspace settings → Connect
Synara** on each execution computer. The computer must already be connected to the
configured Synara remote service. This installs an HTTPS MCP connection in the current
hosted organization, using a private, revocable integration credential.

The connection grants access to this computer’s current and future projects, existing
threads, task creation and continuation, and automations. Tools can list and read selected
thread history, queue or steer work without switching its model/account, inspect schedules
and run history, create or edit schedules, pause them, request a run and archive them.
Requests preserve the target thread’s context and execution permissions. Sensitive hosted
tools still request approval in agentes.chat; Synara’s provider approvals are unchanged.
Project-managed automations remain read-only to this integration. Active persistent goals
cannot be interrupted by an external agent.

No provider login, desktop owner token, or full transcript is copied during setup. Transcript
reads are bounded and on demand; neither application uses a model to keep the connection
alive. The VPS relays only the fixed external MCP endpoint to a paired computer. A computer
must be online with Synara running. Disconnect revokes the integration immediately.

Each computer gets its own connection label in agentes.chat. The integration does not
convert or import old Synara chats into hosted conversations.

## Google, directly

**Settings → Connectors** opens Synara’s connection manager. Gmail, Drive, Calendar, Docs, Sheets, Slides,
Contacts, Chat and Classroom use Google's own MCP endpoints. No Composio account
or key is required.

Google currently labels these servers Developer Preview. Before signing in:

1. Join the [Google Workspace Developer Preview](https://developers.google.com/workspace/preview).
2. Create or select a Google Cloud project and enable the APIs and MCP services
   for the products you need, following [Google's setup guide](https://developers.google.com/workspace/guides/configure-mcp-servers).
3. Configure the OAuth consent screen and set its publishing status to **In
   production** (an unverified app is fine for personal use) or, for a Workspace
   domain account, **Internal**. An external app left in **Testing** issues
   refresh tokens that Google revokes after 7 days, forcing a weekly reconnect.
   Use a dedicated OAuth client for Synara rather than one shared with other tools.
4. Create a **Web application** OAuth client and select **Use this client for an
   AI-powered agent**.
5. In Synara, select the service. Copy the displayed redirect URL into the
   client's authorized redirect URIs. Enter the client ID and secret in the
   Synara dialog, then complete Google's consent page.

Client secrets and tokens are stored only in this Synara installation's existing
secret store. They are not put in chat, agent configuration or source control.
Google receives its own OAuth credentials directly. Synara uses PKCE and a
single-use state, asks for service-specific scopes, and requests offline access
so a saved connection can refresh without another hourly login. Gmail uses the
`gmail.modify` scope needed for reading, drafts and message labels, without
requesting full-mail access. The desktop's
callback port can change after a restart: update the registered redirect URI
before reconnecting if Google reports `redirect_uri_mismatch`.
If the app was in Testing, publish it and reconnect once to obtain a
long-lived refresh token.

The connection belongs to the **execution computer**, not the viewing phone or
remote window. Provider sessions use the connectors enabled on that computer. Hosted agents use their own
agentes.chat connections; the two credential stores remain separate. Remote clients see
sanitized connection metadata and manage sign-in on the owning computer.

Ask the bot to summarize relevant mail, prepare a reply, find a document, or
check your agenda. It uses actual advertised tools. Google's Gmail MCP currently
provides reading, drafts and label operations; it does not advertise a send tool.
Review and send drafts in Gmail. Sensitive operations that require a
server-initiated confirmation are reported as unsupported by the current proxy,
not silently approved. Provider tool approval rules remain in force.

The Classroom endpoint currently advertises no tools in the public preview.
Adding its connection does not guarantee tool availability; Google controls its
preview rollout and the tools exposed to each account.

## Hosting

See [hosted agentes.chat](hosted-agentes.md) for deployment, isolation, computer enrollment,
notifications and Google without Composio.
