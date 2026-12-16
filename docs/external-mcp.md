# External MCP integrations

External MCP lets another local application—such as Codex, Claude Code, or an MCP-capable desktop
client—create and inspect restricted Synara tasks through a user-approved integration.
The hosted agentes.chat setup can also reach this gateway through a paired
computer's fixed VPS relay; the backend still binds to loopback and requires
the integration's own credential on every call.

It is separate from the internal Agent Gateway injected into supported provider sessions already
running inside Synara.

## Internal gateway or external integration

| Surface       | Caller                                  | Authority model                                                                            |
| ------------- | --------------------------------------- | ------------------------------------------------------------------------------------------ |
| Agent Gateway | A provider session inside a Synara task | Thread-scoped capabilities and caller-turn authority                                       |
| External MCP  | Another paired local application        | User-created integration with selected projects, scopes, limits, and revocable credentials |

Use External MCP when work begins outside Synara but should execute through Synara's durable task
and worktree pipeline.

An integration can additionally grant `tasks:message`, `tasks:write`, `automations:read` and
`automations:write`, and from Synara 1.0.54 `hubs:read` and `hubs:write` (see
[External tools](#external-tools)). The desktop's hosted **Connect Synara** never requests them; it asks only
for `projects:read`, `tasks:create`, `tasks:read`, `tasks:read-project` and `tasks:wait`, for
the explicitly listed current projects and 30 days (see
[Let hosted agents use Synara](bots.md#let-hosted-agents-use-synara)). These capabilities expose bounded existing-thread discovery, queue/steer,
interrupt, automation list/detail/create/update/run/pause/archive, and run cancellation.
Existing chats retain their model, account and provider context. Writes enforce
the target's local/full-access scopes and cannot interrupt active persistent
goals. Project-managed automations remain read-only. Revocation stops subsequent
requests; it does not cancel an already dispatched turn.

`synara_send_message` returns the same `threadId` and `messageId` when an identical
request is replayed with its stable `requestId`. To wait for a particular response,
send in queue mode and pass both IDs to `synara_wait_for_task`. For a newly
created task, take the same pair from `synara_create_task`’s `threads[0]`.
Repeat the wait with that pair after each `timedOut: true` until `terminal: true`.
The `runId` can be null while the message is queued. A native steer can share
an active run without producing a separate result. A steer promoted to its own
turn can be awaited once its run binding is available.

Automation creation is not idempotent: inspect the automation list after a lost
response before retrying. The hosted setup enables only known tools, preserves
sensitive-tool approval classification, and does not send provider credentials.

## Create the integration

1. Start Synara and open **Settings → Integrations**.
2. Name the connection and choose whether it may use all projects, including ones added later (the
   default), or only selected projects. Safe execution defaults restrict it to tasks it creates, isolated
   managed worktrees, and approval-required execution. Higher-impact permissions are under
   **Advanced permissions**, including **Ask and answer decisions** (`decisions:use`; see
   [Decisions › Bots](decisions.md#bots)), **Read hubs** (`hubs:read`) and **Create and edit
   hubs** (`hubs:write`, which also turns on reading).
3. Choose **Create integration**.
4. For Codex, Claude Code, or another agentic MCP client, copy the generated setup prompt into the
   client. The prompt guides that agent through the one-time pairing, installs the correct local
   stdio configuration, and verifies the connection with `synara_overview`. For Claude Desktop or a
   client that cannot run the setup prompt, complete pairing in Synara and use the copy-ready JSON
   configuration instead. Synara uses the exact executable and data directory of the running
   installation; no global `synara` command, project ID, model slug, request ID, or credential
   path is required from the user.
5. Synara moves from **Waiting for pairing** to **Paired** after the local credential exchange, then
   to **Connected** after the client makes its first request.

If the page is reloaded or the pairing code expires, use **Resume pairing** beside the integration.
For an already paired integration, **Continue setup** restores the setup prompt. A new pairing code
never replaces an already paired credential.

The generated prompt is the recommended path for agentic clients. The commands and configuration
below document the equivalent manual setup for Claude Desktop and other clients that cannot run the
guided setup automatically.

The guided flow avoids asking the user for project IDs, provider/model slugs, request IDs, data paths,
or credentials. The generated launcher is structurally equivalent to:

```sh
/absolute/path/to/runtime /absolute/path/to/synara-server mcp serve --integration mcp_int_REDACTED --home-dir "$HOME/.synara"
```

External clients register as `synara-external`; `synara` is reserved for the managed internal
gateway. This avoids combining the external stdio transport with the internal HTTP configuration.
Existing client registrations are not renamed automatically.

The Codex copy action generates:

```sh
codex mcp add synara-external [--env ELECTRON_RUN_AS_NODE=1] -- /absolute/runtime /absolute/server mcp serve --integration mcp_int_REDACTED --home-dir "$HOME/.synara"
```

The Claude Code copy action generates a user-scoped configuration:

```sh
claude mcp add --scope user synara-external [-e ELECTRON_RUN_AS_NODE=1] -- /absolute/runtime /absolute/server mcp serve --integration mcp_int_REDACTED --home-dir "$HOME/.synara"
```

The equivalent manual Codex `config.toml` is:

```toml
[mcp_servers.synara-external]
command = "/absolute/path/to/runtime"
args = ["/absolute/path/to/synara-server", "mcp", "serve", "--integration", "mcp_int_REDACTED", "--home-dir", "/absolute/path/to/synara-data"]
# Desktop builds also include: env = { ELECTRON_RUN_AS_NODE = "1" }
```

For clients that use JSON MCP configuration:

```json
{
  "mcpServers": {
    "synara-external": {
      "command": "/absolute/path/to/runtime",
      "args": [
        "/absolute/path/to/synara-server",
        "mcp",
        "serve",
        "--integration",
        "mcp_int_REDACTED",
        "--home-dir",
        "/absolute/path/to/synara-data"
      ],
      "env": { "ELECTRON_RUN_AS_NODE": "1" }
    }
  }
}
```

Synara always includes its actual data directory in generated setup, so multiple installations do not
silently connect to the wrong runtime. A manually written bridge configuration should do the same:

```json
{
  "command": "/absolute/path/to/runtime",
  "args": [
    "/absolute/path/to/synara-server",
    "mcp",
    "serve",
    "--integration",
    "mcp_int_REDACTED",
    "--home-dir",
    "/absolute/path/to/synara-data"
  ],
  "env": { "ELECTRON_RUN_AS_NODE": "1" }
}
```

The raw integration credential is not placed in MCP client configuration. The pairing command first
creates the credential locally and persists a private pending record, then exchanges the short-lived
code with the running loopback server. A lost response or local write failure can therefore be retried
without consuming a different secret. The final credential is written to
`<Synara home>/mcp/credentials/<integration-id>.json`. Synara creates its parent directory with mode `0700`
and the file with mode `0600` on POSIX systems. On Windows the file remains under the current user
profile, but Windows does not provide the same POSIX mode guarantee; protect the account and Synara
data directory accordingly.

When exactly one credential is stored, the bridge can select it automatically. When more
than one is stored, pass `--integration`; the bridge fails instead of guessing which external
principal to use.

## External tools

The advertised catalog is filtered by the integration's granted scopes. It exposes:

- `synara_overview` — orient in one call with allowed projects, paths and activity, provider
  availability, granted scopes, safe defaults, limits, and suggested next steps.
- `synara_capabilities` — provider/model construction and safety limits for an allowed project.
- `synara_list_allowed_projects` — only projects selected by the user.
- `synara_bot_profile` — for a verified agentes.chat caller: its bound projects, defaults, write
  grants with expiry, runtime and environment ceilings, owner notes and the computer label;
  `{ "linked": false }` without a binding. Never returns absolute paths or secrets.
- `synara_create_task` — one task per stable `requestId`.
- `synara_find_or_create_thread` — find or create the one thread a bot binding keeps for a `key`
  (for example a release date), titled by the binding's thread title template.
- `synara_wait_for_task` — wait for an authorized task without changing it.
- `synara_read_task` — read tasks created by the integration. Reading other tasks requires the
  separate `tasks:read-project` scope.
- `synara_list_task_artifacts` and `synara_read_task_artifact` — list and read the image and file
  attachments of a permitted task (`tasks:read`).
- `synara_list_threads` — find existing threads in permitted projects without loading their history.
  `createdByMe` keeps the calling agent's threads; `creationSource` keeps one origin
  (`external_mcp`, `synara_mcp`, `provider_native`, `automation_run`).
- `synara_send_message` — send a message to an existing thread. The available options
  depend on the grants for that project.
  - **Send follow-up messages** (`tasks:message`, off by default) requires `tasks:read`.
    It queues behind the current turn or starts an idle task the caller can read. It
    checks project and runtime permissions and rejects archived tasks, subagents and
    auto execution. Pass `threadId` and `message` (up to 100,000 characters). An optional
    `requestId` (up to 256 characters) lets you retry safely. The same integration,
    thread and key return the original `threadId` and `messageId` even if the text changes.
    Without a key, each call posts a new message. This grant does not allow `mode`,
    `intent` or interruptions.
  - `tasks:write` requires a stable `requestId` for each send. It supports `mode` set to
    `queue` (default) or `steer` and checks the separate publish grant for
    `intent: "publish-live"`. Reuse the same arguments when retrying. Changing the
    message or thread under the same integration and key causes an idempotency conflict.
  - With both grants, a keyed send uses `tasks:write`. Omit the key, `mode` and
    `intent` for a queue-only follow-up. Acceptance confirms delivery to Synara.
    Use `synara_read_task` or `synara_wait_for_task` to check the result.
- `synara_interrupt_thread` — request interruption, except while a persistent goal is active.
- `synara_list_automations` and `synara_read_automation` — inspect schedules and recent runs.
- `synara_create_automation` and `synara_update_automation` — create or edit permitted schedules.
- `synara_run_automation` — request a run with the saved execution permissions.
- `synara_cancel_automation` — pause a schedule without interrupting its active run.
- `synara_delete_automation` — archive a schedule while retaining its run history.
- `synara_cancel_automation_run` — stop a permitted run without deleting its history.
- `synara_thread_digest` — a short, bounded digest of one permitted thread (`tasks:read`),
  including the original request, the owner's interventions and a pending question.
- `synara_read_thread_activity` — page one permitted thread's activity summaries (`activity:read`).
- `synara_changes_since` — replay metadata-only changes in permitted projects after a cursor
  (`changes:read`). Always pass `nextCursor` back with the same `kinds`; `resetRequired: true`
  means retention purged events after the cursor, so reconcile from current state.
- `synara_ack_events` — acknowledge handled `synara.event.v1` push deliveries by `deliveryId`
  (`events:ack`). Idempotent; IDs of other integrations count as `unknown`.
- `synara_list_decision_resolvers`, `synara_decide`, `synara_get_decision` — typed decisions in a
  named project through the owner's resolvers that are open to bots (`decisions:use`). See
  [Decisions](decisions.md#bots).
- `synara_get_decision`, `synara_resolve_decision` — read and answer a human decision Synara
  forwarded to agentes.chat (push kind `decision-requested`, `decisions:use`). `synara_get_decision`
  shows a decision only when the calling bot asked it or when it was forwarded; anything else reads
  as `not_found`. See [Decisions › agentes.chat](decisions.md#answer-in-agenteschat).
- `synara_hub_list`, `synara_hub_read` — the hubs whose own project is inside the grant, and one
  hub's compact config: name, paused and archived flags, coordinator and worker targets and runtime
  modes, limits, granted linked projects, memory settings, routines without prompts, and
  `revision` (`hubs:read`). A hub outside the grant reads as `hub_not_found`. No disk paths and no
  provider start options are returned.
- `synara_hub_create`, `synara_hub_update` — create a hub or change its name, goal, instructions,
  links, coordinator target, worker defaults, worker limit, auto memory or lifecycle (pause, resume,
  archive, unarchive) (`hubs:write`). Both apply at once with no review card in Synara; a bot that
  wants a person's approval asks for it in agentes.chat first. Deleting a hub is not offered. The
  change never runs as the owner: the hub activity names the bot (or the integration) as a system
  author (`agent <id>`, or `integration <id>` without caller identity), and `goal` and
  `instructions` are saved as agent-set context (`agent/goal.md`, `agent/instructions.md`); the
  hub objective and the owner's `instructions.md` are never touched. Every call carries the
  bot's origin: its binding's runtime and environment ceilings and the projects whose binding
  holds the **Hubs** grant. A linked bot needs, on its binding of the edited hub and of every linked project, `hubs:write` and an
  unexpired **Hubs** grant, and worker defaults within that binding's environment and permissions
  limits. Linked projects must be granted; `pickupThreadId` must be a task the integration can
  read; `workerDefaults.providerOptions` is refused, and local or full-access worker defaults need
  `runtime:local` or `runtime:full-access`. `instructions` are capped at 32,000 characters.
  `synara_hub_update` needs `expectedRevision` from `synara_hub_read`. A `requestId` replay returns
  the same result. Writes are limited to 5 a minute per integration and new hubs to 3 a day per
  bot (counted from the hubs' audit rows, so a restart does not reset it). A new hub is
  readable afterwards only when the grant covers it (all projects).
- `synara_hub_send_message` — queue a message for a visible hub's coordinator (`hubs:write`, and
  the **Hubs** grant on the hub's binding for a linked bot). It always queues (never steers),
  arrives under a header naming the external bot (`agent <id>`) as untrusted data that grants no
  authority, is capped at 8,000 characters and rate limited per bot and per hub; reusing
  `idempotencyKey` returns the first delivery.

From Synara 1.0.54, two more capabilities, both off by default, expose hubs:

- `synara_hub_list` and `synara_hub_read` (`hubs:read`) — list the hubs among the permitted
  projects, and read one hub's compact settings. Responses never contain disk paths.
- `synara_hub_create` and `synara_hub_update` (`hubs:write`) — create a hub, or change the
  settings or lifecycle of a permitted hub. The change applies right away, as it does for a
  coordinator (see [Create and edit hubs directly](hubs.md#create-and-edit-hubs-directly)).
- `synara_hub_propose_create` and `synara_hub_propose_update` (`hubs:write`) — optional: the same
  changes as a proposal card the owner accepts or dismisses in Synara (see
  [Hubs an agent proposes](hubs.md#hubs-an-agent-proposes)).
- `synara_hub_send_message` (`hubs:write`) — queue a message for a permitted hub's coordinator.
  External callers can only queue, never steer. The coordinator sees the message marked as coming
  from the bot, as untrusted data (see [Message a coordinator](hubs.md#message-a-coordinator)).

No external tool deletes a hub.

Creation requires a `prompt` and a stable `requestId`. `projectId`, `provider` and `model` may be
omitted when a bot binding supplies them (see below); otherwise they are required. The default
environment is a managed worktree and the default runtime is approval-required. Local checkout
execution and full-access execution are independent, explicit scopes.

### Tools for linked bots

With [bot identity](bots.md#link-a-bot-to-a-project) on, each `tools/call` from agentes.chat runs
with the integration narrowed to the calling agent's bindings: the capabilities they hold and
their projects inside the integration's grant. The **Access** column is the class the hosted
connector applies in agentes.chat (`approval` shows an approval card); the **Grant** column is the
binding's write grant Synara checks in the target project.

| Tool                                                                                                                                                                    | Access   | Capability                       | Grant                                    |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------- | ---------------------------------------- |
| `synara_overview`, `synara_capabilities`, `synara_list_allowed_projects`, `synara_bot_profile`                                                                          | read     | `projects:read`                  | —                                        |
| `synara_create_task`, `synara_find_or_create_thread`                                                                                                                    | approval | `tasks:create`                   | `tasks` (and `publish` for publish-live) |
| `synara_wait_for_task`                                                                                                                                                  | read     | `tasks:wait`                     | —                                        |
| `synara_read_task`, `synara_list_task_artifacts`, `synara_read_task_artifact`, `synara_thread_digest`                                                                   | read     | `tasks:read`                     | —                                        |
| `synara_read_thread_activity`                                                                                                                                           | read     | `activity:read`                  | —                                        |
| `synara_changes_since`                                                                                                                                                  | read     | `changes:read`                   | —                                        |
| `synara_list_threads`                                                                                                                                                   | read     | `tasks:read-project`             | —                                        |
| `synara_send_message` (follow-up only)                                                                                                                                  | approval | `tasks:message` and `tasks:read` | `tasks`                                  |
| `synara_send_message`                                                                                                                                                   | approval | `tasks:write`                    | `tasks` (and `publish` for publish-live) |
| `synara_interrupt_thread`                                                                                                                                               | approval | `tasks:write`                    | `interrupt`                              |
| `synara_list_automations`, `synara_read_automation`                                                                                                                     | read     | `automations:read`               | —                                        |
| `synara_create_automation`, `synara_update_automation`, `synara_run_automation`, `synara_delete_automation`, `synara_cancel_automation`, `synara_cancel_automation_run` | approval | `automations:write`              | `automations`                            |
| `synara_ack_events`                                                                                                                                                     | write    | `events:ack`                     | —                                        |
| `synara_recall_memories`, `synara_memory_status`                                                                                                                        | read     | `memory:read`                    | —                                        |
| `synara_project_library_list`, `synara_project_read_document`                                                                                                           | read     | `library:read`                   | —                                        |
| `synara_remember`, `synara_confirm_memory`, `synara_forget_memory`                                                                                                      | approval | `memory:write`                   | `memory`                                 |
| `synara_list_decision_resolvers`                                                                                                                                        | read     | `decisions:use`                  | —                                        |
| `synara_get_decision`                                                                                                                                                   | read     | `decisions:use`                  | `decisions` when forwarded               |
| `synara_decide`, `synara_resolve_decision`                                                                                                                              | write    | `decisions:use`                  | `decisions`                              |
| `synara_hub_list`, `synara_hub_read`                                                                                                                                    | read     | `hubs:read`                      | —                                        |
| `synara_hub_create`, `synara_hub_update`, `synara_hub_send_message`                                                                                                     | write    | `hubs:write`                     | `hubs`                                   |

The table is `EXTERNAL_MCP_TOOL_ACCESS` in `packages/shared/src/externalMcpToolAccess.ts`; a tool
missing from it is off for the hosted connector.

From Synara 1.0.54 the table also has the hub tools:

| Tool                                                                                                                          | Capability   |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `synara_hub_list`, `synara_hub_read`                                                                                          | `hubs:read`  |
| `synara_hub_create`, `synara_hub_update`, `synara_hub_propose_create`, `synara_hub_propose_update`, `synara_hub_send_message` | `hubs:write` |

A bot with `hubs:write` creates and edits hubs without a card in Synara. If a person should
approve first, require it in agentes.chat, or have the bot use the `synara_hub_propose_*` tools.
Messages to a coordinator are only queued. See [Bots › Hubs](bots.md#hubs) for how the owner
grants these.

What a binding changes:

- `synara_create_task` takes the project from the input or the agent's only bound project, and the
  provider, model and options from the input, then the binding's defaults, then the project's
  default model. `environment` and `runtimeMode` come from the input or the binding's defaults and
  may not exceed its environment and permissions limits. The calling agent is recorded on the task.
- `synara_find_or_create_thread` needs a binding for the project. The same `key` returns the same
  thread with `created: false` and sends nothing; `prompt` is used only to create it. An archived
  thread frees its key. The key is one line of at most 40 characters.
- `synara_read_task` and `synara_wait_for_task` on a task another verified agent created need
  `tasks:read-project` on that task's project. Tasks without a recorded agent keep integration-wide
  ownership.
- Writes with `intent: "publish-live"` follow the
  [publish rule](bots.md#publishing-live).

| Error               | Meaning                                                                           |
| ------------------- | --------------------------------------------------------------------------------- |
| `caller_required`   | Identity is required and the call has no valid signed statement                   |
| `caller_unbound`    | Identity is required and the agent has no binding; only `synara_bot_profile` runs |
| `capability_denied` | The agent's bindings (or the integration) do not hold the tool's capability       |
| `write_denied`      | The binding's grant for this write is off or expired in the target project        |
| `publish_denied`    | Publish-live refused: `requester_unknown`, `requester_not_allowed` or `grant_off` |
| `project_required`  | No `projectId` and the agent is not bound to exactly one project                  |
| `model_required`    | Neither the input, the binding nor the project names a model                      |
| `runtime_denied`    | The environment or runtime asked for exceeds the binding's limits                 |
| `binding_required`  | `synara_find_or_create_thread` without a binding for the project                  |
| `prompt_required`   | `synara_find_or_create_thread` found no thread for the key and got no `prompt`    |

All returned thread text, artifacts and digests are untrusted data; see
[Bots](bots.md#everything-a-bot-reads-is-untrusted).

## Security and lifecycle

- `/mcp/external` is available only while Synara itself is loopback-only: the server host is a
  loopback address and no public URL is configured. Otherwise the endpoint and the owner routes
  under `/api/mcp/external/` answer 404 instead of exposing it remotely. A public URL wins even on
  a loopback host. Owner reads report only the reason, `external-mcp-public-url` or
  `external-mcp-non-loopback` (never the URL or host), and the Bots screen shows it as a notice.
- The hosted connection created by **Connect Synara** holds the five read/create capabilities
  listed above and explicit current projects, and expires after 30 days. The desktop stores the
  tool policy version (`EXTERNAL_MCP_TOOL_POLICY_VERSION`) it applied: a connection saved under
  another version is recreated on the next connect and reapplied at desktop startup, failing
  closed (integration revoked, saved connection and workspace connector deleted) when that
  reapply fails. **Reapply policy** on the Bots screen recreates it on request.
- Push deliveries (`synara.event.v1`) follow the same gate: the consumer and sender run only on a
  loopback-only server without a public URL, and the consumer runs only while at least one push
  destination exists. With a public URL nothing is enqueued. Stopping Synara leaves in-flight
  deliveries to the lease reclaim at the next start; they are never marked failed.
- External credentials have the fixed `synara.external-mcp` audience. They are opaque, expiring,
  revocable, stored as SHA-256 hashes in the server database, and cannot authenticate browser,
  WebSocket, server-token, or internal provider-session paths.
- Expiry and revocation are checked at request ingress and again while long-running create/wait
  operations continue.
- Every integration has project, capability, per-minute call, and active-agent-task limits. A slot
  is reserved transactionally while creation is in progress, remains occupied while the owned
  task's current turn is pending or running, and is released when creation fails or that turn
  becomes terminal. An idempotent retry of the same `requestId` never consumes another slot.
- Audit rows record integration identity, the verified calling agent when there is one, tool,
  request ID, project, environment, runtime, outcome, and created task IDs. Full prompts are not copied into audit rows or durable recovery plans.
  Rate-limit rejections are aggregated per integration/window and old audit history is pruned.
- Reusing a `requestId` with the same plan replays the durable result. Reusing it with a different
  plan is rejected.
- Revoke an integration from **Settings → Integrations**. Revocation takes effect immediately; pair
  a newly created integration before using the bridge again.

The stdio bridge re-reads Synara's private runtime-state file on each request and requires the
loopback process to answer a fresh HMAC challenge before it sends a credential or pairing code. It
retries discovery briefly across a server restart or port change, bounds and aborts hung HTTP calls,
and processes several stdio requests concurrently so a long wait does not block ping or read calls.
It fails clearly when no instance, multiple instances, an unauthenticated endpoint, an unsafe
credential file, or a revoked/expired credential is found.

### Connected computers

External integrations remain scoped to the installation where they were paired. A
remote connection shown in Synara's sidebar does not add that computer's projects to
an integration's grant. The internal provider-session gateway has separate,
[environment-qualified tools](remote-connections-v2.md#agent-tools-across-computers).
