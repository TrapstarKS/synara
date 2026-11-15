# Bots and connected services

Bots are persistent Hub coordinators. They use the existing provider accounts,
shared instructions, memory, worker threads, Library, task board and automation
scheduler. Creating a bot does not start a model call. Open **Bots → Create bot**,
configure its model and instructions, then open its conversation.

## Google, directly

**Bots → Connections**, **Configure → Connections**, and **Settings → Connectors**
open the same connection manager. Gmail, Drive, Calendar, Docs, Sheets, Slides,
Contacts, Chat and Classroom use Google's own MCP endpoints. No Composio account
or key is required.

Google currently labels these servers Developer Preview. Before signing in:

1. Join the [Google Workspace Developer Preview](https://developers.google.com/workspace/preview).
2. Create or select a Google Cloud project and enable the APIs and MCP services
   for the products you need, following [Google's setup guide](https://developers.google.com/workspace/guides/configure-mcp-servers).
3. Configure the OAuth consent screen and add your Google account as a test user
   if the app remains in testing.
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

The connection belongs to the **execution computer**, not the viewing phone or
remote window. In **Configure → Connections**, a bot can use all saved connectors,
only selected connectors, or none. Existing bots keep access to all connectors
until you change this setting. The coordinator and its workers inherit the same
selection. Revoking a connector blocks subsequent proxy requests, including from
running sessions; it does not cancel a request already dispatched upstream.
These permissions cover Synara-managed MCP connectors, not a provider CLI's own
tools or shell access. New connections are included in new provider sessions.
For an existing bot, finish its current
work and use **Configure → General → Restart coordinator** to load the new set;
its native transcript is retained. Remote clients see sanitized connection
metadata, not credentials, and manage sign-in on the owning computer.

Ask the bot to summarize relevant mail, prepare a reply, find a document, or
check your agenda. It uses actual advertised tools. Google's Gmail MCP currently
provides reading, drafts and label operations; it does not advertise a send tool.
Review and send drafts in Gmail. Sensitive operations that require a
server-initiated confirmation are reported as unsupported by the current proxy,
not silently approved. Provider tool approval rules remain in force.

The Classroom endpoint currently advertises no tools in the public preview.
Adding its connection does not guarantee tool availability; Google controls its
preview rollout and the tools exposed to each account.

## Routines and token use

Open **Configure → Routines** to see and pause/resume schedules for the bot and
its member threads. **Create or manage routines** opens the existing Automations
screen, and each schedule opens its detail page. Save a new bot before adding
its routines.

The bot uses Synara Automations for recurring work. A daily agenda or mail digest
can run on a bounded schedule; it should search only new messages, retain cursor
IDs in automation memory, and report only useful changes. Connections and their
catalog do not poll a model or load every email automatically. No idle cache
keepalive requests are added.

## Hosted agentes.chat workspace

The **agentes.chat workspace** card on **Bots** saves the HTTPS address of an
independently hosted installation. On desktop, **Open in Synara** displays the full
application inside Bots, with a separate browser session; web and mobile open it
in the browser. The address is saved on the viewing computer; HTTP is accepted
only for loopback development.
The hosted workspace has its own account, permissions, provider configuration
and database. Synara does not transfer chats, credentials or connector grants.

**Connect to Synara agents** authorizes the workspace’s official `/mcp` endpoint
through the existing connector sign-in flow. Synara agents can then discover
agents and channels, delegate tasks, and read their replies with your workspace
permissions. Approval decisions stay in the hosted application. This does not
merge transcripts or copy provider credentials.

Inside the workspace, **Connect a computer** opens its Devices settings. Pair
each Windows, macOS or Linux computer with the official runner and select who
may use it. Synara remote-control pairing and workspace runner pairing remain
independent. Mobile clients can control connected computers and the VPS.

Enable **Bot notifications** in the desktop workspace header for system notices
and Synara toasts. The desktop reads notification metadata every ten seconds
while Synara is running, including after leaving Bots. The first snapshot is
silent, repeated items are deduplicated, and the active conversation is quiet
while Synara has focus. Sign in once inside Synara’s isolated workspace session;
its cookies are separate from your external browser and agent browser.

Use the hosted application for its native channels, wiki, mailbox workflows,
imports, approvals and other features. This is access to the original product,
not a reimplementation of those features inside Synara. Its Google sign-in is
separate from granting Gmail or Drive access. The original Gmail integration
requires Composio; Synara's direct Google MCP connection remains available
without Composio and requires Google's preview enrollment. A separately hosted
Workspace MCP service can connect standard Google APIs to agentes.chat without
that preview; see [hosting and direct Google setup](hosted-agentes.md).

## Comparison with agentes.chat

The comparison is based on the public [feature list](https://github.com/agentes-chat/agentes-chat)
and revision `eabfe34e263f3a1afc461ba74ebe05261203e761`, inspected on 2026-11-15.
No implementation or artwork from that AGPL project is copied into Synara.

| Capability                                                                | Synara                                                                                              |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Persistent agents, models and account selection                           | Hub coordinators and Bots                                                                           |
| Instructions, memory, corrections                                         | Existing Hub instructions, memory and playbook                                                      |
| Scheduled routines                                                        | Existing Automations; no email-arrival event subscription                                           |
| Files and tasks                                                           | Existing Library, project files, Tasks and Kanban                                                   |
| Browser and connected computers                                           | Existing Synara browser/computer/remote surfaces                                                    |
| Google services                                                           | Direct Google MCP with the user's own OAuth app; preview prerequisites apply                        |
| Other integrations                                                        | Existing hosted, custom HTTP and local MCP connectors                                               |
| Separate permissions for each bot                                         | Selection for Synara-managed MCP connectors; independent of CLI tools and shell access              |
| Human workspace channels, DMs and automatic routing between people/agents | Not equivalent to Synara's task conversations                                                       |
| Gmail/Outlook/IMAP mailboxes with direct send and inbound events          | Not equivalent; Google MCP drafts/read access only, other mail servers require a separate connector |
| Per-agent monthly spending cap                                            | Not implemented; existing usage and task limits are not monthly billing enforcement                 |
| Wiki graph, Obsidian and other bot-app import/export                      | Not implemented as agentes.chat-compatible features                                                 |

The hosted workspace supplies agentes.chat's own feature set separately; native
Synara Bots do not implement every agentes.chat feature.
