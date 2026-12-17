# Core concepts

Synara becomes much easier to use once its ownership model is clear: **each task owns one body of
work** — its conversation, provider session, working environment, tool activity, and Git changes.

## The hierarchy

| Concept          | Meaning                                                             |
| ---------------- | ------------------------------------------------------------------- |
| Workspace        | The complete Synara application and the projects available in it    |
| Project          | A folder on its execution computer, preferably a Git repository     |
| Task             | One durable unit of work inside a project                           |
| Goal             | An explicit persistent objective attached to one task               |
| Turn             | One user instruction followed by the provider's work and response   |
| Provider session | The coding-agent session attached to the task                       |
| Environment      | The local checkout or isolated Git worktree where the task operates |

A project can contain many tasks. Each task has its own transcript and provider lifecycle. Tasks
using separate worktrees also have separate working directories and branches.

New thread (⌘N on macOS, Ctrl+N elsewhere) reopens an unsent draft. Once a send is in progress,
including worktree preparation, it opens another draft while the original send continues.
The task appears in the sidebar before Git preparation finishes, with a **Preparing worktree**
indicator. Its provider session starts only after the worktree is ready. If preparation fails or
is cancelled, the task and its prompt remain available for retry. Pressing Send again while a
message for the same task is still being sent shows a notice and keeps the new text in the
composer; it is not sent twice.

Empty chats show an animated ASCII background by default. Turn it off in **Settings →
Appearance → ASCII background**. With reduced motion enabled, the field stays still; deliberate
clicks can still trigger a ripple. The composer keeps its own surface over the pattern. The
decoration pauses while its chat is hidden.

## The main surfaces

- **Sidebar** — projects, spaces, tasks, and activity requiring attention. The rail
  is a fixed column of icon tabs for Home, Spaces, Tasks, Code review, Canvas, Automations, Hubs, and
  Settings, with the thread panel beside it and the route shown as a card inset from the window.
  The Activity view (the bell, `mod+alt+u`) leads with **Priority**: every chat waiting on an
  answer, then unseen finished or failed work, then running chats, with no cap. Rows keep their
  place while you work through them, and read rows stay until **Clear read from Priority** in
  the Activity options or until the view reopens. Other chats follow under Today, Yesterday,
  and Earlier.
  The **All devices** view (the computer button beside the bell) lists the chats of this
  computer and of every paired one in a single list: **Needs you** (an approval, a question or
  an unseen failure), **Working** (newest start first, with how long it has run), **Recent**
  (pinned, unread, then the latest others, up to eight), and a folded **Settled** with the rest.
  Each row reads project and status or time, then the title, then the computer and provider. A
  computer that is away keeps its rows with their last state, dimmed, and names its link state.
  Choose a computer to see its chats and Hubs together. The computer filter survives reloads.
  Search by title, project, branch, provider or computer, and narrow results by activity.
  Search includes folded chats and older Hubs. Clearing the search restores the previous
  sections. Clearing a notification keeps that occurrence dismissed across restarts. A new
  failure in the same chat can alert you again.
  In the sidebar, right-click a project or Hub and choose **Clear notifications** to dismiss
  current results, errors, plans and reminders together. This includes the Hub coordinator,
  linked members and collapsed children. Pending questions and approvals stay visible.
  All devices and Activity share the project list. Turning one on turns the other off, and
  Synara remembers that choice across reloads.
  Open saved threads appear as tabs across the top of the chat. Unsent drafts stay out of
  the tab strip until they become saved threads on the first send. Saved tabs remain
  available to return to while an unsent draft is on screen, including in the editor view.
  The command palette searches titles, project metadata, and settled user/assistant messages
  across saved chats, including chats not recently opened. Archived, deleted, and subagent
  chats stay out of message results. Every search word must match the message body;
  the server returns at most 50 hits with short excerpts. Message matching ignores ASCII letter case.
  Archiving the open thread or marking it **Done** opens the most recently used unfinished chat
  in the active Space, ordered by its last human message (or creation time). The **Chats** list
  and a Hub's own folder belong to no Space, so their chats count in every Space. A Hub thread in
  a linked repository follows that repository's Space. With **Void** selected, only projects not
  filed in any Space count. If none remains, New thread reopens an unsent draft.
  Actions on other threads keep the current chat open.
  Both Archive and Done offer an **Undo** toast; undoing an action on the open thread returns to it.
  Connected-computer rows expose **Pin**, **Archive**, and **Done/Undo** on hover or keyboard focus,
  including in Priority. The controls replace the remote badge while visible and always act on
  that chat’s owning computer; disconnected rows cannot make changes.
- **Code review** — pull requests and issues from the GitHub repositories of your projects, with a
  detail pane and three actions on every item (see [Code review](#code-review))
- **Tasks** — a to-do list for anything you need to do, with or without
  a project. Select a to-do to open its floating card, then hand it to an agent with **Start**: pick the
  provider, model, and effort, the project or folder it works in, and a new or existing chat. The
  agent receives the to-do's current title and note. The to-do then follows the chat's status — Running, Needs you, Review when the agent finishes, or
  Failed — and its details show the agent's recent activity, let you approve a pending request
  without opening the chat, and show the agent's latest reply for review before you mark it done. A
  List / Kanban switch in the header opens the Kanban board instead, and the Tasks entry remembers
  the view you picked. An agent can also keep the list from a chat: ask it to note something for
  later and it adds a to-do with `synara_create_todo`, filed under the chat's project unless the
  to-do is unrelated to it. `synara_list_todos` reads the list and `synara_update_todo` edits a
  to-do or marks it done. Adding a to-do starts no agent work; handing a to-do to a chat and
  deleting it stay in the Tasks view.
  See [Missions and to-do results](#missions-and-to-do-results) for grouped to-dos and the
  result a delegated chat leaves on its to-do.
- **Kanban** — the Attention view groups chat cards into Draft, In Progress, Awaiting you,
  and Done; Classic keeps the three-column layout. Approval/input requests, failures, and
  stalled work surface in Awaiting you. Needs review requires a live-confirmed open PR in a
  dedicated worktree. Drafts can be sent as persistent goals. Kanban and Tasks reuse the
  same draft dispatcher, preserving provider-instance selection and edits made while sending.
  The `synara_*_kanban_*` gateway tools read and drive durable cards within the caller's
  ordinary project; local composer drafts remain client-only. Gateway draft creation uses
  the local checkout; isolated worktree callers can create a task instead. These tools do
  not change the Tasks to-do records; the `synara_*_todo` tools do.
- **Inbox** — chats needing attention, running and finished work, review
  requests, and the day’s agent recap, starting at 4am. Inbox also shows today’s due and overdue
  to-dos: add one due today, or select it to edit and delegate through the same card as Tasks.
  **All tasks** opens the complete backlog.
- **Conversation** — user messages, agent responses, plans, tools, approvals, and subagent activity.
  The composer strip shows the live turn's subagents. The Environment panel's **Subagents** row
  summarizes all of them (running, queued, and done); clicking it opens the full list in the right dock,
  where finished subagents stay one click away after the strip hides. In split view, the list
  stays beside the chat in its pane when opening a child or returning to its parent. Failed
  Stop or background requests report an error so the run is not mistaken for stopped.
  In a split view, dragging the divider resizes both chats continuously; releasing it saves the layout.
  A definitive provider failure leaves a **Task interrupted** notice attached to its turn,
  including when no final assistant reply arrives. The notice survives reopening and session
  recovery; a ready connection does not mean the task finished or is being retried. An explicitly
  announced provider retry remains active and shows **Provider retrying**. **Continue task** starts
  a new turn in the same conversation that asks the agent to verify prior operations and resume
  remaining work; that instruction goes to the provider only, so the chat gains no message.
  **Change model** opens the existing composer picker before continuing. Earlier failure notices
  stay in the transcript after later turns. User cancellation keeps its interrupted meaning.
  After an interruption (Stop, quitting the app, a crash, or a restart), an empty composer's send
  button becomes **Resume task** (filled play icon), and Enter does the same. It continues the
  interrupted turn the same way, or sends the newest message again as written when it never
  reached the provider (for example after **Unblock** abandoned a failed send). A resent message
  keeps the plan it implements and its `/computer` access; the click counts as fresh consent, so
  Resume from a remote device resends without computer access. A Stop double-click cannot
  trigger it.
- **Composer** — objectives, attachments, provider selection, model selection, and task controls
- **Terminal** — a real shell opened in the task's working directory
- **Browser** — a shared live page surface for previews, semantic automation, and page-declared
  WebMCP tools
- **Diff and Git views** — the changes produced in the environment and the path toward committing or
  opening a PR

You do not need every surface open at once. Bring each one in when it answers a question: what is
running, what changed, whether the UI works, or whether the task is safe to ship.

Desktop quit asks while a chat is running, and only while "Ask before quitting" is on: the
question offers to turn that off, and Settings → Advanced turns it back on. It also asks, even with
the question turned off, when the local backend cannot report what is running; confirming then
quits without stopping anything, and the next launch recovers any interrupted turn. With nothing running it quits
straight away. ⌘Q while the question is open confirms it through the same interrupt and resume
path as the Quit button, and ↩ presses the focused Quit button. On macOS, ⌘Q quits the application
after that confirmation. Cmd/Ctrl+W closes the focused terminal or workspace view, or the active
open chat tab when available. On macOS, closing the window then hides it: the application and its
running chats stay active, and the Dock icon brings the window back. On Windows and Linux, closing
the window quits after the same question, and closing it again while the question is open
confirms it. If no page can show the question, Synara skips it and
quits; it never falls back to a native alert. The quit dialog lists work running on this desktop
and offers to resume eligible turns on the next launch. Background-only tasks are listed but do
not resume automatically. Synara verifies the work against its local backend and asks again if
new work appeared before you confirmed. Work on a remote computer keeps running, and chats you
explicitly stopped stay stopped. A resume claim that still has not dispatched a day later is
dropped rather than retried on every launch. On macOS and Linux, a SIGINT or SIGTERM from a
terminal or a script, such as `bun run canary:stop`, shuts the app down without asking.

After an unexpected server shutdown, Synara automatically continues ordinary chats that
were actively running, using their saved conversation and provider selection. The continuation
asks the agent to verify existing operations before repeating them. It goes to the provider
only, without a chat message; chats resumed after a confirmed quit continue the same way. Chats waiting for approval
or an answer, chats still starting, archived chats, native subagents, delegated tasks, goals,
and managed Hub or automation work are excluded from this fallback; their existing recovery or manual controls
still apply. This starts a guarded continuation, not a replay of an in-flight tool call.

**Settings → Usage → Continue threads after restart** (on by default) covers other turns that a
server restart or update cut mid-run. After restart reconciliation, Synara sends those threads the
same hidden continuation in the background, so startup is not delayed. A thread that the quit or
crash fallback above already resumes is skipped, so no thread is resumed twice in one boot.
Archived, deleted, settled or stopped threads are excluded, as are turns you stopped, threads
waiting for an approval or an answer, sidechats, and provider-native subagents. To stop a crash
loop, one chat continues at most **3 times in a row**. After that, it shows "Synara restarted N
times in a row while this chat was running, so it stopped continuing on its own. Send a message
to continue." The count resets once a turn completes or you send a message. Turning the setting
off stops new continuations; it does not touch turns already resumed.

To keep working on another provider account, add and sign in to it under **Settings → Providers**,
then use **Hand off thread → Continue in a new thread** and select that account. The new thread
carries the conversation history and uses the destination account's own credentials. A started
thread's model picker cannot change its account in place.

## Projects

A project is the folder Synara works with. When remote connections are available, **Create project**
lets you name it, choose a computer, and browse a source folder on that computer. A new chat's
**Run on** picker chooses its computer; the project picker then shows that computer's folders.
Existing chats and drafts keep their original computer when you open work elsewhere.

Connected computers share the same Projects, Chats, Pinned, and Activity lists. A remote row names
its computer; opening it changes the selected chat without switching the whole app. Empty remote
folders stay in the project picker until they have a chat, are pinned, or are the active new project.
Projects with the same name or path on different computers remain separate physical folders.

The selected computer also owns chat creation from keyboard shortcuts and search, and terminal
creation from the desktop menu. If that connection is unavailable, these actions ask you to
reconnect instead of creating work locally. Window appearance, zoom, and app keybindings belong
to the controlling app; project-script shortcuts stay with the project on its computer. Opening
Keybindings from a remote chat takes you to the controlling app's settings.

Wherever a project appears (sidebar rows, pinned rail shortcuts, hover cards, search, pickers, and the
Edit project preview), its glyph is the project's local favicon when one is available, with a folder
as the fallback. An emoji, icon, or folder color chosen in Edit project takes priority over the
detected favicon. The folder opens and closes with its sidebar row; a pinned row, or a row showing
any other glyph, adds a chevron for that state. Detected logos must be image files inside the project;
links to files outside it are ignored, and logo documents cannot run scripts.

The project picker shows registered projects and local folders. Creating a task worktree does not
add another project entry. If the current draft already uses an unregistered folder, the picker keeps
that folder visible with its path.

Git repositories unlock the complete delivery workflow:

- Branches
- Worktrees
- Diffs
- Commits
- Pushes
- Pull requests

Non-Git folders can still be useful for simpler work, but they do not provide the same isolation and
review guarantees.

When adding a project, type a source path, a **Clone into** destination, or an additional
folder path on the selected computer to see matching folders. Tab completes a unique folder
or the shared prefix; Shift+Tab moves focus back.
In the host folder picker, Tab and **Go** resolve relative paths from the displayed folder.
When available, **New folder** creates a child there. Creating that folder does not add a
project until you confirm the project dialog. Paths that start or end with whitespace cannot
be registered as project folders.
The **GitHub** source clones and registers a project on the selected computer, using
GitHub access configured there. An unavailable computer or a server without clone
support shows an explanation instead of silently cloning on another computer.
Cancellation recovery keeps an already registered project available; it does not open a chat.

A project can also span several folders, such as a frontend, an API, and a shared package that
change together. Add them under **Source folders** when you create the project, or later from
**Edit project**. One folder is the primary folder: it is the project's working directory and keeps
every single-folder behavior. The agent can read and edit the other folders too.

Multi-folder projects have these limits for now:

- Worktree mode isolates only the primary folder. The chat works in a worktree of the primary
  folder, while the other folders are edited directly.
- Codex, Claude and Antigravity can be granted the extra folders. Other providers refuse the chat instead
  of silently working without them.
- **Edit project** adds and removes the other folders; the primary folder moves only with
  **Change project path**. A running chat picks up the new folder set on its next turn.

Git actions, checkpoint diffs, and file undo cover only the primary folder. Edits in additional
folders must be reviewed and recovered in those folders separately.

## Tasks and turns

A task is the durable container for one objective.

A turn is one cycle inside that task:

1. You send an instruction.
2. The provider plans or acts.
3. Tools and approvals appear in the transcript.
4. The provider completes, fails, or is interrupted.
5. You review the result and decide what happens next.

A long task can contain many turns. Keep follow-ups connected to the same objective; create another
task when the work needs a different owner, branch, or review boundary.

Finished work folds into a compact **Worked for** disclosure above the final answer. Expand it
to read the tools and full narration; turning off finished-turn folding keeps the work visible.
Active turns show **Working for** with a live duration. The running call sits in the working
indicator, while the rest of the current run stays in the transcript as a summary you can expand
to read its commands, reasoning, and details. These labels use the chat font size and
keep the divider below the label, without model badges or completion icons.
**Stopped by you** requires a request explicitly marked as user Stop, followed by an interrupted
outcome for that turn. Agent, automatic, steering, and historical interruptions without that actor
say **Interrupted**; provider failures retain their reason even after Stop intent. Background commands
keep one row as they run and settle; a completion that wakes the provider starts a separate **Resumed**
response with its own live and settled duration, even when the provider reuses the launch's turn ID.
For Claude tasks, a terminal task report wins over late progress and background snapshots. The task
becomes live again only when Claude explicitly starts or resumes it; a new user message does not
require stopping genuinely independent background work.

**Stop** settles the turn once the provider accepts the interrupt and no provider turn is still
running, even if the provider had already finished and its final events are still arriving.
Output that arrives after a turn ended is added to its message without marking it as streaming
again. An assistant item that ends without any text does not add an empty response row.

Chat code blocks above 250,000 characters display their complete source as plain text,
using the same highlighting limit as file previews. Find, Copy code, and soft wrap remain available.

### Composer predictions

Composer predictions show one predicted next message after a turn
settles in the main chat view. The suggestion contains at most 320 characters of
dimmed text in the empty composer. The composer grows to fit the preview and scrolls
when it reaches the same height limit as a draft. On phones and touch screens, tap **Use**
beside the suggestion. With a keyboard, press Tab or Right Arrow in the focused, empty
composer. Both insert the full suggestion as an editable draft with the cursor at the end.
Enter in the editor never accepts it. Sending takes a separate action. Typing hides the
suggestion until the composer is empty again for the same turn. A request still running
when the user starts typing keeps running. Accepting it, or a new turn, ends it.
**Settings → Chat behavior → Show suggestions** (on by default) turns it off. The
`server.generateComposerPrediction` RPC takes only the thread and turn ids and derives
everything else from the read model: it reads the latest few exchanges of visible user and
assistant text and generates through the isolated text-generation path on the chat's own
provider instance. A Git-writing model on that instance takes precedence. Otherwise, Claude
uses Sonnet 5.5 and Codex uses the default Git text-generation model. Other providers with
text generation use the chat's model. The prediction uses the chosen model's lowest catalog
effort. A chat without a stored provider instance id uses its provider's default instance, on
the server and in the client.
The result's `outcome` is `suggested`, `none` (the model had no suggestion), `unavailable`
(a busy or moved-on thread or no usable route before generation), or `generation-unavailable`
(generation may already have run without returning a usable result). The server logs one
content-free reason code per miss. While the composer can show the suggestion, the client
retries pre-generation misses after 2, 5, and 15 seconds. If generation may have run, a
response was lost, or an older server omitted `outcome`, only the first request can be
retried after 2 seconds. Unanswered turns can try again when the chat is reopened.
Suggestions live in memory only. The window's session storage remembers when a suggestion
was accepted or the model had none. Older session data also treated failed attempts as
settled, so the new storage starts fresh. This can also make previously accepted turns eligible again.
The local server advertises support through `capabilities.composerPredictions`. For a chat
on a paired computer, the window instead checks `supportsComposerPredictions` in that
computer's composer catalog. Only a paired human session can request suggestions there.
The computer running the chat generates the suggestion on its own account. While it is
offline or running an older version without this capability, suggestions stay off for
that chat.

### Message trail sound

Message trail sound is opt-in under **Settings → Chat → Message trail sound**
on macOS desktop. It follows system audio (macOS 14.2+),
the microphone, or both. The desktop IPC handler refuses other platforms,
and the web hides the selector on hosts without a supported desktop bridge.
Only loudness levels are sent to the trail, and the reader stops when the
visible trail no longer subscribes. First use can request macOS audio access.

### Artifacts

Ask a provider with Synara thread tools to “make a local website from this
report, with tabs for results and methods.” A local HTML website is available
without Alto. **Open** on the chat card previews the page in the right dock on
desktop. Ask for changes in chat or use **Export HTML** to save a file. The
agent can show a self-contained HTML page with `synara_show_visual` and
`website=local`, then retrieve that copy with `synara_read_website`. Ordinary
inline charts and workspace files keep their normal behavior.

**Make public** opens a sharing confirmation for Alto subscribers. Synara
creates a private Artifact from the selected local page. Only **Publish page**
uploads it. Closing the confirmation leaves the draft private. You can also
ask “Turn this website into an artifact so I can publish it.” A provider can
pass the local page’s ID to `synara_write_artifact` as
`localVisualId`. Conversion preserves the original and never publishes. Without
Alto, **Make public** opens a dialog with **Keep local** and **Upgrade to Alto**.
Neither action converts the page or uploads its contents. An explicit
request to share without Alto can show the same local-only explanation with
`website=share`.

For a new Artifact, ask for a shareable report directly. The page opens in
the desktop chat’s right dock. **Open** brings back its latest revision.
Select **Comment on an element**, click the part you want to change, and choose
**Add to chat**. The comment appears in the composer for you to review and send.

The agent creates a private draft using `synara_write_artifact`. It can read the
current revision with `synara_read_artifact` and supply that revision when editing.
Drafts belong to the chat, workspace and execution host. The fork’s desktop
build with local features enabled supports creating, converting, editing and
commenting on private drafts without Alto. Signed-out drafts stay in the local
profile and are visible again when you sign out. Each signed-in account has
its own separate drafts. Publishing always requires a signed-in Alto account.

Use a single self-contained HTML file with inline CSS and scripts, or JSX
defining `App` with the supplied React runtime. External assets, packages and
network requests are blocked. The draft limit is 256 KiB including JSON escaping.

**Share → Publish page** uploads the displayed revision to the
[account service](../apps/api/README.md#artifact-publications). Hosted links use
`https://artifacts.trysynara.com/a/<uuid>`. Anyone with the link can view its content, inspect the embedded data and interact with controls
without signing in. Each visit starts with fresh state. Only the creator can
publish changes. Review all embedded data before publishing. The chat and
element comments stay private unless you include them in the page itself.

Edits stay private until you choose **Update public page**, which keeps the link.
**Revoke link** disables future visits. Publishing again creates a fresh link.
Revoke before deleting the chat, since deleting a local draft leaves the public
snapshot online and removes the chat’s sharing controls.

On a paired iPhone, **Open** shows the local website full screen. A local
pairing can preview websites without Alto. Managing private Artifacts and
links requires a verified Remote connection for the creator’s account.
The computer checks the current account and subscription before publishing.
**Comment** adds a proposed edit to the composer for review.

For development, choose **Preview website** in the chat menu or tap an HTTP
localhost link with an explicit port. The paired computer must be online and
the listener must run inside the chat’s project or worktree. This preview
supports read-only HTTP requests for the selected server, up to 3 MiB per
resource. Use **Reload** after edits. Redirects, cookies, external assets,
WebSockets and form submissions are unavailable. A live server is never
published. To share a result, ask for a self-contained website in chat.

If Alto expires, signed-in creators can still open and export their local copy
and revoke a link. Outside the fork’s local desktop build, editing and commenting
require Alto. Public hosting pauses after the renewal grace period and resumes
when the account regains access, unless the creator revoked the link.

### Inline visuals

In Synara, an agent can answer with a visual inside its reply: headline numbers, a bar or
line chart, a table, a side-by-side comparison, a checklist or step list, a note, a small
calculator, follow-up choices, or tabs that combine them. Ask for one ("show this as a chart") and
the agent calls the `synara_show_visual` tool, then places the visual in its answer like a
paragraph, with text before and after it. This works with every provider that has Synara's thread
tools (see [Providers](providers.md)).

Most visuals are component specs: the agent sends data, and Synara draws it with its own
components, so a visual matches the app, the current light or dark theme, custom theme colors, and
the chat font size. Data in a visual sits in one panel under its title, with an optional subtitle and
a source line at the bottom; **Copy data** copies it as Markdown tables and **Expand** opens it
larger. One headline number can lead the panel. Bar charts can compare before and after on each
row, with the change in percent colored when the agent says whether lower or higher is better.
Table cells can show status labels. Tables sort when you click a column header and fold after ten
rows; wide tables stack each row into a card in a narrow chat.
Calculators recompute as you move a slider or type a value. Checklists can be ticked. Clicking a
follow-up choice sends it as your next message, or adds it to the composer for review if it already holds text, attachments, or context. What you change in a visual is kept while you scroll. Anything the components cannot draw,
such as a diagram, the agent sends as a self-contained HTML page instead; the rest of this section
covers those pages.

While a turn runs, a visual its answer has not placed yet waits for that answer, so the reply
does not jump. A visual the agent never places appears above the answer, under **Worked for**,
when the turn settles. Expanding or collapsing **Worked for**, or the turn settling, never
reloads a visual.

An HTML page has no border, caption, or card of its own. It sits on the chat background, spans the
reply column, and lines up with the reply text; its title is the name screen readers announce.
Plain headings, tables, buttons, inputs, and selects inside a page already look like Synara,
with a visible keyboard focus ring. The tool also tells agents to draw at natural size: text that
never scales with the column, SVG at its own size, and charts sized to their data. That guidance
shapes the page; Synara does not rewrite it. Pages follow theme and font size changes without
reloading.

Scripts in a visual run in a sandboxed frame with its own origin. They cannot read Synara's
pages, your session, or your files, or open windows or dialogs, and the page's fetches and remote
scripts, fonts, and images are blocked. WebRTC entry points are removed before page scripts.
A visual that tries to navigate
stops and offers **Reload**: the desktop app refuses the navigation before the request. HTML
execution also works in connected-computer chats inside the desktop app: the owning computer
supplies the document, and the desktop controller's navigation guard protects its frame.
Execution is disabled in plain browsers, including browser-hosted connected-computer chats;
use native component specs there instead. HTML pages
cannot open external links through the host. Hover
a page to copy its source or reload it. Each page is limited to 256 KiB and each component spec to
64 KiB, and a turn can show at most six visuals. A turn you stop after it showed a visual ends with the stop line below that
visual.

The transcript keeps following the end while a visual grows if you were at the end; scrolling
up, including over a visual, leaves you where you are. A visual that is no longer available
(for example after its thread was deleted) shows **Visual unavailable.** Deleting a thread
deletes its visuals, and undoing a turn removes that turn's visuals from the conversation.
Visuals are not included in thread exports; an exported answer shows the `synara-visual` block
that placed one. Far-off HTML pages are unloaded as you scroll, so an interactive page restarts
when you come back to it.

If a connection drops while sending, Synara shows **Checking message delivery…** while it checks the original
command's durable receipt. An accepted message is retained without resending it to the provider.
If it was not accepted, Synara records a rejection that also blocks a delayed copy, then restores
the draft for retry. This recovery requires a server advertising `orchestration.turn-dispatch-settlement`;
older servers retain their existing error handling. If recovery reaches a server without that capability,
Synara reports that delivery is still unknown; reconnect to an updated server and check the conversation
before sending again. Socket recovery restores active subscriptions
and reports the connection as open only after the feature socket answers.
Recovery snapshots include the last projected rollback or revert, so messages removed while a
client was disconnected do not reappear. Ordinary refreshes still preserve newer streamed text.

Thread runtime errors appear above the transcript. Use **Show details** to read the full error
or **Copy error** to copy every line. **Unblock thread** is available for provider-delivery
quarantine; it abandons the ambiguous delivery rather than resending it. The error banner does
not offer a generic Retry because an error message alone cannot prove that resending is safe.
A Stop that was still being delivered when the server exited does not block the thread: the
provider session it was sent to belonged to that server process, so the next start settles the
Stop without resending it and clears a block an earlier version left for that reason.

Messages queued above the composer while a turn runs are sent one by one after it completes.
If you press Stop, or the turn fails or hits a usage limit, the queue pauses instead: it
stays visible with **Queue paused** and the reason. **Resume** sends the queue in order;
if the provider session stopped, it starts the session again once the server connection is open.
**Edit** moves the next queued message back into the composer. Sending a new message
yourself goes first, and the queue resumes once that turn completes. The pause is per
thread and survives a reload. A message already shown in the conversation was accepted by
the server rather than queued here, and the server still sends it after a Stop.

Send waits for selected images to finish preparing. If preparation fails while a send is waiting,
the message stays unsent and its text and successfully prepared attachments remain in the composer.
Select a readable image before retrying; a failed intake does not block later valid sends.

Turn off **Settings → General → Move sent messages to top** to keep new messages at the bottom
of the conversation and follow replies as they stream.

**Settings → Providers → Resume after usage limits** is off by default. When enabled, a supported provider's definitive failed turn with a known future reset can schedule a server-owned continuation in the same task. The failed turn remains in the transcript. The task shows its reset time, and **Stop** cancels that recovery episode. The owning computer must be running; desktop, web, and iOS clients can disconnect. A restarted host restores pending waits. It cannot wake a sleeping or powered-off computer. A Stop issued while a send is still being accepted also prevents that send from scheduling a recovery later.

The continuation checks the saved conversation and workspace before repeating operations. Already accepted user messages take priority. Manual sends, Stop, pause, archive/delete, goal changes, model/account/route changes, or disabling the setting cancel the pending recovery; re-enabling does not restore cancelled waits. Unknown resets, an uncertain delivery, and providers still performing their own retry remain under existing manual or native recovery controls. Unsent composer drafts stay on their client.

For work that should continue across several turns, set a deliberate
[thread goal](https://www.trysynara.com/docs/features/thread-goals). A goal can continue after a
clean turn, but queued user work, approvals, questions, failures, explicit stops, and pause rules
remain in control. If Synara interrupts a turn only to promote newer queued guidance, the promoted
turn keeps the active goal instead of treating that internal replacement as a user stop.
Agent-reported blockers use a durable circuit breaker: Synara refuses the first seven consecutive
blocked-turn stop requests, pauses on the eighth, and resets the streak after a clean goal turn that
does not report the blocker. Once a thread owns an active goal, another agent cannot edit, complete,
block, interrupt, or indirectly archive that goal on its behalf.

Live provider ownership and recorded assistant/tool activity keep long turns active; the
reconciler does not interrupt a live turn after 45 minutes. If it repairs an orphaned turn as
interrupted, an eligible goal that already started can continue through the normal goal path.
Recovery belongs to that exact turn and goal pursuit, so delayed repairs cannot restart a newer
turn or a paused goal. Stopping a session pauses its goal before provider teardown begins.

Every active goal turn carries the same autonomy and completion instructions, including the first
turn and later user guidance. The agent resolves routine and reversible choices from available
evidence, states material assumptions, and continues through verification. Questions are reserved
for indispensable information, consequential user decisions, or missing authorization; independent
authorized work should finish before waiting. Goals do not add permissions or auto-answer approvals.

Hosts advertise `orchestration.thread-goal-visible-start` when they accept
`goalStartBehavior: "start-with-message"`. Native clients use it only for a new,
idle goal outside Plan mode, so the visible message and first turn request are
committed together. Older hosts keep the existing goal path; this optional capability does
not change the required protocol revision or require re-pairing.

Use a [thread fork](https://www.trysynara.com/docs/workflows/forks) when a new task should inherit
the conversation or split from one exact turn. Use a
[handoff](https://www.trysynara.com/docs/workflows/handoffs) when another provider should continue
the same task and ownership boundary.

Use **Snooze** in a thread's context menu to return to it in 30 minutes, 1 hour,
2 hours, or tomorrow at 9am. It moves to **Snoozed** and leaves ordinary thread lists
and attention badges until the reminder is due. **Return now** cancels the snooze;
choosing another time reschedules it. Snoozing preserves any running agent work.
Sending a new message also returns the thread to the list.

When due, the thread returns to recent activity and Synara shows a reminder using
your notification settings. If Synara and its server are closed, the overdue
reminder is recovered when they start again.

**Auto-fix CI** in the Environment panel's pull request menu watches open PRs
for this chat, including other PRs in its stack. One chat can own the active watch for a
PR. A paused watch releases ownership; resuming it requires that no other chat owns it.
The server checks every minute and starts at most one fix turn for each failing commit,
using the chat's permissions. It waits for active turns, background tasks, approvals,
questions, and Plan mode. Switching to another PR requires a clean working tree; the fix
request names the canonical GitHub PR and asks the agent to verify its commit before
editing and restore the original checkout afterwards. A failure streak allows three
attempts. Green checks reset the attempt budget even after a rerun on the same commit.
After a turn finishes, the watcher allows a minute for GitHub to report a pushed head.
If the head still has not changed and CI is not green, or a request has no accepted durable
command receipt after restart, it pauses with a transcript notice. Turn it
on again to resume. Turning it off cancels pending watch decisions. Stable does not start
this watcher or accept its RPC operations.

The same read also wakes the chat, with one queued turn, when someone else submits a review
or changes request, comments on the PR conversation, or a merge conflict appears. The first
read only records what is already there, and each review, comment and conflict wakes the
chat once. Your own comments, CI and deploy bot comments, drafts, dismissed reviews and
bare approvals are ignored. After ten comment-only wakes, comments stop waking the chat
until the next push. The wake names counts and authors and tells the agent to read the
remarks with `gh`, never quoting them. When the PR is merged or closed, the watch stops and
the chat gets one notice asking for a brief reply without new work.

Starting a Side chat copies the source chat’s completed user and assistant messages on the host,
including attachment references and messages outside the current chat window.

Sidechats keep the source chat's project, folder, branch, and Local/Worktree environment. Their
empty view shows the composer without the new-chat welcome screen or independent project, folder,
branch, Local/Worktree, or Temporary controls.

Sidechats inherit the source chat's selected permissions, including Full access. Approve for me
is preserved when the selected provider and model support it; otherwise the sidechat uses Ask for
approval. You can change a sidechat's permissions independently after creating it.

A sidechat can also stand alone, with no source chat: **Ask** on a Code review item opens one about
that pull request or issue. It has no transcript to import and no permissions to inherit, so it
starts in Ask for approval, runs in the project's own checkout without switching branches, and
is told to treat the item's text as untrusted reference data. Like any sidechat it stays out of
the thread list and expires after the inactivity window set in Settings → Conversation
(1 hour by default, 24 hours, or never). Its empty view likewise shows only the
composer and keeps the workspace assigned by Code review.

## Code review

Code review lists the open or closed pull requests and issues of the GitHub repositories behind
your projects: each project contributes the repository of its current branch remote (or
`remote.pushDefault`, then `origin`), and **Include fork upstreams** in Settings adds its other
GitHub remotes. Two projects on one repository share one list. Filters (kind, projects, state,
involvement, labels) stay local and are remembered; GitHub is refreshed about every five minutes
while the page is visible, on window focus, and with the refresh button.

**Merged** narrows the loaded closed list to merged pull requests. Its counts reflect matching
loaded rows, and its refresh uses the same closed cache. The first-50 cap applies to closed
pull requests before this local filter, so it does not fetch a separate page of 50 merged items.

Every item offers three actions:

- **Send to agent** opens a new draft thread in the item's project with the item attached as a
  card. A pull request card passes its URL to the agent, without copying its description or
  discussion into the prompt. Synara reuses an existing worktree for its branch. Otherwise it
  checks out the branch using the project's Local/Worktree preference, falling back to
  **Settings → General → New threads**. If that branch name belongs to a known different
  fork's worktree, Local reports the conflict; choose Worktree to keep the two separate.
  A progress notification shows checkout preparation and chat opening; background Git
  refreshes do not delay the prepared draft. You write the instructions and send; nothing
  starts on its own. When the repository belongs to several projects, you pick the project.

- **Ask** opens a standalone sidechat about the item in a dock beside it, so you never leave
  Code review. Asking again reopens the item's live sidechat; `mod+alt+s` toggles it and Escape closes
  it. In a chat thread's pull request panel, Ask uses that thread's own sidechat instead.
- **Open on GitHub**.

Projects whose preferred remote is on GitLab also list that project's issues, read-only, through
the GitLab CLI (`glab`) and its saved login for the remote's host. Use
`glab auth login --hostname <host>` to configure the login. A remote counts as GitLab on GitLab.com,
on a host named after GitLab (`gitlab.example.com`), or on any other host `glab auth status` is
signed in to. A GitLab issue shows its title, description, labels, and an **Open in GitLab** link.
Comments stay in GitLab, and pinning is available for GitHub items. If a repository is unavailable,
the inbox warns about it and continues to show available items. Use `gh auth login` to configure the
GitHub CLI. GitLab merge requests remain in GitLab.

## Environments

A task runs in one of two common environments.

| Environment    | Use it when                                                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Local checkout | One task owns the repository and you intentionally want it to edit the currently checked-out working tree                                     |
| Git worktree   | Another task may touch the repository, you want an isolated branch, or you want to discard an experiment without disturbing the main checkout |

A worktree is another working directory attached to the same Git repository. It shares repository
history while keeping files and branch state separate.

New worktrees start from the base branch you last picked for that project. Until you pick one, or if
that branch no longer exists, they start from the branch checked out in the project folder.

Before creating a chat's worktree, Synara fetches that base branch from its remote. If your local branch
has no commits of its own, the worktree starts from the newest remote commit; your local branch does not
move. If it has unpushed commits, or you copy uncommitted changes into the worktree, it starts from your
local commit. When the remote does not answer within 5 seconds, Synara uses the last version it fetched.
Turn off **Fetch before creating worktrees** in **Settings → Worktrees** to always start from the local
branch as it is.

When a managed worktree copies changes from an existing checkout, untracked nested repositories and
linked worktrees stay in the source checkout. Relative symbolic links remain relative in the new
checkout.

Read the [Git worktrees guide](https://www.trysynara.com/docs/workflows/worktrees) before starting
several tasks in the same repository.

### Cleaning up worktrees

**Settings → Storage** shows disk usage and offers a reviewed cleanup of old, unused
managed worktrees, rotated logs and generated icon caches. It keeps conversation
history, active work, local changes and branches. Choose an inactivity window and
review the selected items before confirming; see [storage settings](disk-retention.md#storage-settings).

Deleting a task offers to delete its worktree when no other task uses it. Turn on **Delete worktree
on archive** in **Settings → General** to remove a finished task's clean checkout after its Undo
period ends. If another task still refers to the checkout, the session has not stopped, or Git finds
uncommitted changes, the checkout stays. Automatic archive cleanup preserves its branch so commits
remain recoverable. Restoring an archived task later restores its conversation, but a removed
checkout must be recreated from that branch before work resumes. **Settings → Managed worktrees**
lists managed worktrees for explicit removal. Those removals also delete the temporary `synara/*`
branch, its empty managed folder, and recovery
snapshots cached for that path. Automatic retention keeps the 15 most recently archived worktrees
and snapshots older ones before removing them; those snapshots expire after 30 days.

See [disk retention](disk-retention.md) for database backup, Codex rollout/image, journal, and log
retention policies, including which resume and recovery data is preserved.

![Delete worktree on archive setting](assets/worktree-cleanup/1-setting-delete-worktree-on-archive.png)

## Providers, models, and sessions

A provider is the coding-agent runtime Synara operates, such as Claude Code, Codex, OpenCode, Cursor,
or another supported integration.

The provider supplies:

- Its authentication
- Its available models
- Its own tools and permissions
- Its provider-specific session behavior

Synara supplies the shared workspace around it:

- Durable tasks
- Conversation and activity presentation
- Terminals, browser, files, and diffs
- Git environments
- Approvals and user input
- Handoffs and orchestration

Each task owns a provider session. Available models and controls can differ because Synara discovers
capabilities from the installed runtime and account. Claude also offers an **Auto** model that
picks the model and effort per turn, and a per-model auto-compact window; see
[Claude Auto model](providers.md#claude-auto-model) and
[per-model windows](providers.md#claude-auto-compact-window-per-model).

Provider quota warnings live under **Environment → Usage**, on the active account's row. Approaching
limits update that row and mark the Environment toggle. Editor and embedded chats keep the composer
warning when they have no Environment panel. The rate-limit warning setting applies to both
surfaces. Blocking limits remain visible near the composer and in activity history. New allowed
updates and elapsed reset times clear the current warning.

Codex's opt-in unstable-feature startup notice stays in native diagnostics. Actionable runtime and
configuration errors remain visible.

### TrapFast mode

TrapFast is a per-thread mode, off by default and separate from a provider's paid Fast mode. Turn
it on or off from the **TrapFast** row in the composer's **+** panel; the row appears only when the
server announces the capability and the thread exists on the server. While it is on, the composer
footer shows a read-only **TrapFast** indicator.

The mode only adds instruction text to the provider prompt. It never changes the model, effort,
service tier, or permission mode. With the mode on, the agent is asked to verify work in three
levels:

- **Per change:** only the cheapest check that proves it (touched tests, format and lint on changed
  files, a type check of the touched package); no build, full suite, or watch mode.
- **Final pass:** once on the final tree, the checks the user asked for plus the repository's
  required checks. A check that passed on an unchanged tree is not rerun.
- **Expensive checks:** a full suite, builds, browser suite, or platform checks only when the change
  class needs them; live provider runs only when the user asks.

Reports list each check as ran, failed, notRun, or skippedOptional. Only checks run on the final tree
count as verified. See [TrapFast mode and the loop guard](providers.md#trapfast-mode-and-the-loop-guard)
for how each provider receives the text and which runtime guards apply. Synara makes no claim
that the mode makes turns faster.

## Handoffs

A [provider handoff](https://www.trysynara.com/docs/workflows/handoffs) lets another supported
provider continue the same task and working environment using the context Synara passes to it.

Use a handoff when:

- Another provider is better suited to the next phase
- You want an independent implementation or review
- The current provider is unavailable or rate-limited
- You want to continue without manually rebuilding the task context

A handoff does not remove the need to inspect the diff or verify the new provider's work.

## Git, checkpoints, and review

Synara treats Git as the durable review and recovery layer.

The intended loop is:

1. Begin from a known state.
2. Let the task change the environment.
3. Inspect the diff.
4. Run verification.
5. Commit only the intended changes.
6. Push and open a pull request when appropriate.

Create PR can include uncommitted changes and create a feature branch from the default branch.
When you supply a PR title, Synara also uses it as the commit message unless a separate commit
message was supplied. Providing both the title and description skips text generation for this flow.

By default, the description of a pull request Synara creates ends with a "Created with Synara"
link. Turn this off with **Add Synara attribution** in Settings. Synara never adds it twice and
never edits an existing pull request; commits and branch names are not changed.

Failed commit, push, and PR actions show the failed step and a copyable error until dismissed.
Each action keeps its own error details when you switch workspaces and start another action.
Codex text generation stops on a terminal `ERROR: ... 401 Unauthorized` diagnostic; transport
fallback warnings remain recoverable. Cleanup preserves a recognized authentication error even
when its grace period extends past the request deadline, and reports termination failures. Check
the selected account or provider credentials in Settings before retrying. A failed PR step can
follow a successful commit or push, so inspect the current branch before retrying.

Synara's checkpoint and revert controls can help recover task work, but committed Git history remains
the strongest boundary for important changes.

For providers whose live changes Synara captures from Git, an individual **Turn** diff can show
its latest completed file-tool snapshot before the turn finishes. It updates when the next snapshot
is published, survives reconnects, preserves Ignore whitespace, and switches to the final checkpoint
after capture succeeds, including interrupted turns with a captured exact baseline. A failed terminal
capture retains the last preview; later events cannot recapture work for the settled turn.
It does not read uncaptured worktree edits on demand. Codex cumulative turn patches can also appear
before completion: Synara applies the exact journal revision to its captured turn-start baseline in
a private Git index, preserving Ignore whitespace without reading later checkout edits. A missing
baseline, mismatched patch, compacted payload or older event without integrity metadata remains
unavailable until a fresh complete update or final checkpoint. **All turns** still uses completed
checkpoints; a live preview is not proof that a turn finished.

Turn and thread diffs, their changed-file lists and file Undo leave out history the task only moved
onto: a merged, pulled, rebased or checked-out branch, or a reset to an existing commit. Synara
records `HEAD` and a worktree reflog anchor on each checkpoint. It omits a path only when it was
clean at both ends and its final content matches a change brought in by existing history. When a
merge or rebase produces new commits, its incoming branch must have changed that path since the
common ancestor. Local edits, conflict resolutions, commits made during the turn and uncommitted
work a reset discarded stay visible. If Git history between the anchors is unavailable or
ambiguous, Synara keeps the full diff and refuses file Undo when the patch overlaps changes
between the recorded HEADs. Older checkpoints without a recorded HEAD keep the full diff.

File Undo and thread revert refuse to change a workspace while another thread has an active or
pending turn in that same Git checkout. Symlinks and nested folders share this protection;
separate Git worktrees remain independent. Stop the active turn before retrying Undo.

Pre-turn checkpoint and Hub output baselines share a five-second preparation budget, including
queued work. Operators can set `SYNARA_PRE_TURN_BASELINE_TIMEOUT_MS` from 1,000 to 30,000 milliseconds;
invalid values use the default and positive values are clamped to that range. When preparation fails
or the combined budget expires, Synara reports unavailable baselines and preserves independently
completed results. The Hub output worker reports completed, not-applicable and failed preparation separately;
failed or inapplicable preparation is never presented as a preserved baseline. The provider starts
after cancellation cleanup finishes, which can extend beyond the preparation budget; an absolute process-cleanup bound has not been verified. A bounded exact-ref
check after cleanup recognizes a checkpoint published just before cancellation. Initial and later
baseline notices share one message or turn identity. A stored initial notice suppresses redundant
later notices; concurrently published native notices may retain the latest owner's detail in that row.
Missing-baseline status stays on
Environment's Changes row for the latest turn instead of repeating among tool calls; actual capture
and revert failures remain in the transcript. The stored diagnostic and missing-checkpoint state
are preserved.

Synara never reconstructs the initial state from files the provider may already have changed.
Native provider turns, including native child turns, may begin without Synara's pre-send preparation;
Synara never takes a replacement capture. Expected missing-baseline notices for native children are
suppressed when they have no independent send, while failures of their own sends and actual capture
errors remain visible. Diff and file undo that require an exact initial checkpoint remain unavailable,
and Hub output discovery is unavailable for turns without a prepared Hub baseline. File Undo
also refuses an earlier turn when a later managed checkpoint has no initial baseline, before changing
files or checkpoint refs. The worker is named `HubOutputReactor`; legacy `studio.*` RPC and
activity keys remain unchanged for client and persisted-history compatibility.

Automatic workspace checkpoints omit the repository-root `Artifacts/` tree regardless of letter
case. Generated artifact-folder variants are also omitted when they contain no versioned code.
Projects can specify additional literal paths with `synara.checkpointExcludePath` in their local Git
configuration. Exclusions are recorded with the checkpoint and remain protected during restore and
Undo, even after the current configuration changes. See [checkpoint exclusions](checkpoints.md).

### Linked pull requests

A chat keeps a list of the pull requests linked to it, each with where the link came from:

- **Created**: the Create PR action (linked by the server, so a closed window cannot drop it), or
  an agent's `gh pr create` that Synara recognized in the command output.
- **Agent**: the agent called `synara_set_thread_pull_request` for a PR it created, took over, or
  pushed to. Agents link every PR of a stack and do not link PRs they only read or review.
- **User**: you linked it from the Environment panel, or pushed to its branch with a git action.
- **Checkout**: the chat was started from a checked-out PR, or from another chat's workspace
  together with that chat's current PR.
- **Branch**: Synara found a PR on the chat's branch at the end of a turn.

Linking adds to the list; it never replaces another PR. Branch discovery only manages its own
links, so a PR linked any other way stays with the chat after the branch changes, and the
sidebar badge keeps showing it. The current PR is the open one (the most recently linked open
PR for a stack), otherwise the most recently linked one. The server refreshes the state of open
linked PRs (every few minutes, faster for active chats) and stops once a PR is merged or closed;
a failed refresh keeps the last known state.

The Environment panel's pull request section shows the current PR and lists the other linked
PRs. **Link pull request…** links a PR by URL or number, and **Unlink from this chat** removes a
link without closing or changing the PR on GitHub. An unlinked PR is not re-added automatically
by branch discovery or command recognition.

## Your other computers

Each computer runs its own Synara and its bundled mobile companion. **Help (?) → Remote
computers** opens the **Devices** page, which lists this computer and the paired ones with their
status and route (Tailnet or Hub), adds one by pairing code or link, and removes one. A build
without built-in remote access (Stable) shows the same management under **Settings → Devices**:
pending requests, the computers with rename, remove, **Agents may work here** and the hub
fallback, Bots, and the pairing-code field. The rail has no Devices item; the sidebar's
**All devices** view lists every computer's chats. A thread on another computer opens in the main
window at `/computers/<environmentId>/<threadId>` and still runs on that computer, with its
repositories and provider login.

When the companion cannot relay a computer's chats, its row offers **Pair again**. That first
asks the companion to renew the pairing (`peers.renew`); the computer's owner accepts the request
there. Only when the computer cannot be reached, or the companion refuses, does it lead to the
pairing-code field for a new code.

- **Bridge.** The main window reaches a paired computer through the local backend and companion,
  which relay to the other computer's companion with a bridge-only credential. The renderer never
  holds that credential. The bridge refuses a computer on another release channel (flavor) or one
  whose identity changed since the first contact.
- **Peer scope.** On the receiving computer, a bridge connection is a `peer` session: it can read
  threads, start a thread, send a follow-up, answer approvals and questions, and stop a turn.
  Threads it starts run with approvals required, without provider options or computer control,
  and without a chosen folder or worktree. Terminal, files and settings are not available.
- **Mates.** Open Mates to choose a computer above the list. An amber dot means a Mate
  on that computer needs you. The number shortcuts follow the visible list. Search finds
  Mates across connected computers. If the same computer shares Mates through a workspace
  and the companion, it appears once. A companion connection opens the Mate's chat on
  its own computer. Use that computer to edit, pin or remove the Mate.
- **Reconnects.** Compatible computers resume the sidebar from its last update. A restart,
  missing history or a manual **Retry updates** requests a fresh snapshot. Read indicators
  travel separately and never advance the sidebar cursor.
- **Account switches.** The picker in a paired chat lists accounts on the computer running the
  chat. To switch between two Codex accounts or two Claude accounts, finish or stop the turn,
  resolve any pending requests, pick the account and send or resume. The host must confirm the
  switch before it receives the message. If it cannot switch, the draft stays in the composer.
  Update both computers to use this feature. Earlier queued messages keep following the chat.
- **Pending requests.** Computers on the same tailnet find each other, but a pairing request stays
  pending until the receiving computer's owner accepts it (`cli.mjs peer-requests accept <id>`).
  An expired computer stays expired until its owner renews it.
- **Tombstones.** Declining a request or removing a computer records a tombstone, so it never
  re-pairs on its own. Pairing it again by hand clears the tombstone.
- **Hub opt-in.** The bridge always tries the tailnet first. It goes through a self-hosted VPS hub
  only for a computer that opted in, and only when the tailnet link failed. The owner opts a
  computer in with the **Hub fallback** switch on its row in the **Devices** page.
- **Flavors.** Stable, Beta, Remote, Canary, CUA and development builds each keep their own
  companion, paired devices and port; one never reads another's data.
- **Stay awake.** A computer is reachable only while it is awake, logged in, online and running
  Synara. **Settings → General → Stay awake for remote access** prevents sleep while remote access
  is on and the computer is plugged in.

The [mobile companion guide](../extensions/mobile-remote/README.md) covers pairing, the bridge
and recovery; the [VPS hub guide](../extensions/mobile-remote/VPS.md) covers the hub.

## Hubs

**Bots** opens the configured agentes.chat workspace. Its workspace settings connect
hosted agents to this computer's Synara threads and automations through scoped MCP
access. Existing Hub coordinators, instructions, memory and schedules remain available
in Hubs and Automations; replacing the Bots dashboard does not remove their data.

A hub is a coordinated home for related work. You talk to one coordinator conversation, and it
answers directly or starts threads (tasks) that run in parallel — in the hub's own folder or in
linked repositories. Every thread in the hub receives the hub's instructions and memory, and
files the threads deliver collect in a Git-versioned Library. A hub needs no repository, so it
also suits non-code work. Delegations preserve the original request and attachments, and durable
task cards show their queue state and progress under the request. New Hubs run up to three workers
at once by default; the General settings allow one to eight. Agents can propose a new hub, a
settings change, or moving queued work to another hub, but only you apply it, from the proposal
card in the thread. Read the [Hubs guide](./hubs.md) to set one up.

A thread that waits on other threads (a coordinator, or any agent using `synara_await_threads`)
keeps its wait when you write to it or start another turn. Only Stop, archive, delete, rollback,
revert, edit-and-resend or a provider handoff end the wait, and the agent is told once when that
happens. A wait that runs past its 30-minute deadline only tells the agent once; it is not
stopped. Synara resumes one thread on its own at most 3 times per hour (updates about the
threads it created have a separate limit of 30 per hour), and never two levels down a delegation
chain. [Waiting on other threads](./hubs.md#waiting-on-other-threads) has the full
list. A wait card lists each thread once: a follow-up, re-delegation or requeue to a thread
already in the wait replaces its older, unfinished pin, and a thread still unfinished shows only
on the card that is still waiting for it. A collapsed wait card stays collapsed when you leave
the thread and come back or reload; the choice is remembered per thread and wait, and forgotten
once the wait settles.

## Decisions

An agent can hand a typed choice — an option, a yes or no, a split, a ranking, a number or a
small JSON answer — to a resolver you register in **Settings › Decisions**: Jev or Clef,
OpenAI Decisions, your own signed HTTP endpoint, a seeded rule, or you. API resolvers answer within
seconds; when you answer, a card appears in the asking thread and the result returns to the
agent as a message. The answer is data and never grants a permission. Read the
[Decisions guide](./decisions.md) for types, grants, fallback, costs, privacy and the custom
HTTP contract.

## Orchestra mode

Orchestra mode pairs a thread's own model (the orchestrator) with one worker target that it can
hand bounded tasks to. It is off until you pick a worker.

**Choosing a worker.** The **Worker** picker sits beside the model picker in the composer. Pick a
provider, model and effort, or **Off**. The choice is stored per thread, and the last choice also
becomes the default for new chats; **Settings → General → New chats → Orchestra worker** shows and
changes that default. Rows whose provider cannot run under the thread's access mode are disabled
with the reason. The picker is hidden when the server does not offer Orchestra mode.

Orchestra mode is active only when the thread has a worker and its provider has Synara's
thread-scoped tools (Codex, Claude, Antigravity, Cursor, Grok, Droid, Devin, OpenCode, Pi and OMP).
Otherwise the thread works normally and records that Orchestra mode needs Synara tools.

**Delegating.** While the mode is active, the orchestrator receives a short instruction block and
the `synara_delegate` tool:

| Argument    | Meaning                                                                                |
| ----------- | -------------------------------------------------------------------------------------- |
| `requestId` | Idempotency key for the delegation                                                     |
| `task`      | The brief. The worker receives only this text, never the conversation or attachments   |
| `title`     | Optional child thread title                                                            |
| `isolation` | `shared` (default, the orchestrator's checkout) or `worktree` (a new managed worktree) |
| `wait`      | Wait inline for the result; `timeoutMs` defaults to 30 seconds, at most 45 seconds     |

Each call creates one child thread on the selected worker target exactly as chosen. If that
provider, model, option or access mode is unavailable, the call fails with the reason; Synara
never substitutes another provider or model. The tool is listed only for an active orchestrator
and is refused for any other caller.

**Native subagents or delegated workers.**

| Situation                                                                | Use                              |
| ------------------------------------------------------------------------ | -------------------------------- |
| You asked for a native subagent                                          | Provider-native subagent         |
| The worker is exactly the orchestrator's provider, model and effort      | Either; native subagents allowed |
| The worker is a different provider, model or effort                      | `synara_delegate`                |
| Orchestra mode is off                                                    | Native subagents or Synara tasks |
| The task needs this conversation's context, or is small enough to do now | The orchestrator works directly  |

**Limits and permissions.**

- At most 2 workers run at once per orchestrator, and at most 4 delegations follow each of your
  messages (automatic continuations count). Over a limit, the call is refused with the count.
- A worker runs in the orchestrator's exact access mode, never wider, and its interaction mode is
  never wider than a planning orchestrator's. Antigravity workers need a **Full access**
  orchestrator; under other modes they are disabled in the picker and refused on the server.
- Workers cannot create threads, delegate or start subagents.
- The orchestrator never approves for a worker. A worker that waits for an approval or an answer
  notifies the orchestrator once with its link, and you answer it in the worker thread.

**Results.** A worker that finishes inside the wait window returns inline; otherwise Synara
resumes the orchestrator with the result when the worker ends, and each result is delivered once.
Results arrive as untrusted data in a fixed block, up to 16,000 bytes per delivery, with a
`synara_read_thread` pointer for the rest. An inline result also names the worker's provider, model
and effort and, when the provider reported it, the turn's token usage and cost; missing usage is
omitted, not estimated.

A worker ends in one typed state: `completed`, `failed`, `interrupted` (you stopped it) or
`cancelled` (an agent, system or server stop, a deleted task, or a stop before the provider
started). Partial output is kept and marked, and a completed worker without a final message is
flagged as unverified. Stopping or deleting the orchestrator interrupts its running workers;
stopping a worker does not affect the orchestrator.

Worker rows in the composer strip show the worker's provider icon, model and effort, with the same
tooltip as subagent rows. Orchestra mode does not promise better results or lower cost: the orchestrator
still verifies and integrates the work, and each worker's usage stays on its own thread and provider.

## Missions and to-do results

A mission groups related to-dos under one title. The Tasks list shows each mission as its own
section below the open to-dos, with a header that counts finished to-dos against the total (for
example `2/3`). Selecting the header folds or unfolds the mission's to-dos: open missions start
unfolded and finished ones folded, and your choice is kept for each mission. A to-do whose mission
the list does not know stays in the ordinary status sections.

Missions live in their own table. Deleting a mission detaches its to-dos and keeps them; a to-do
can only join a mission that exists. Missions are created and changed through the
`todo.missionCreate`, `todo.missionUpdate`, and `todo.missionDelete` RPCs, which sit behind the
same gate as Tasks. The Tasks menus and the `synara_*_todo` agent tools do not create missions or
move a to-do into one yet.

When a to-do is delegated to a chat, Synara records that chat's final reply as the to-do's
**Result** once the turn has completed and been fully ingested. Only turns newer than the
delegation count, a newer turn replaces an older result, and a result already stored for the same
turn is kept. The text is capped at 4,000 characters. The to-do's card shows it under **Result**
with the date it was recorded; while the to-do is in Review the chat's own latest reply is shown
instead, so the same text does not appear twice. The result is model output: it renders as plain
text only, never as Markdown, links, or HTML.

## Desktop updates and running agents

In the desktop app, installing a downloaded update first asks the server whether agents are
running. If any are, the update button changes to **Update waits for N agents to finish** and
offers **Restart now**; when the count cannot be read it says **Update waits for running agents to
finish**. The update installs by itself once no local chat is running and a fresh check confirms
the server is idle. If that check fails, Synara keeps waiting rather than installing. The waiting
intent is held in memory, so reloading the window drops it.

**Restart now** is always an explicit choice. With chats still running, it first records them for
resume through the same preparation as the quit dialog and then installs. That preparation is
limited to 1.5 seconds; if it fails or runs late, Synara logs a console warning and installs
anyway. An update requested from iOS still refuses while the host is busy, unless that request
explicitly asks to interrupt running work.

## Parallel work

Parallelism is useful only when ownership is clear.

Good parallel tasks:

- Touch independent files or subsystems
- Use separate worktrees
- Have explicit objectives
- Produce independently reviewable results

Risky parallel tasks:

- Modify the same files
- Share one local checkout
- Depend on unstated assumptions from another task
- All attempt to "finish the feature" without distinct ownership

Read the [parallel agents guide](https://www.trysynara.com/docs/workflows/parallel-agents) before
scaling beyond one task.

## Useful shortcuts

`mod` means Command on macOS and Ctrl on Windows or Linux.

- `mod+n` — create a task
- `mod+j` — toggle the terminal panel
- `mod+d` — toggle the diff view
- `mod+shift+b` — toggle the browser
- `mod+\` — split the current view
- `mod+1` through `mod+9` — open a numbered sidebar thread. Hold `mod` to show the
  default numbers in the classic and Activity views.
- `mod+alt+a` — open the next chat that needs you: one waiting on an answer first, then
  unseen work. Repeated presses advance through that urgency order and wrap after the last
  actionable chat, independently of Priority's held row order.

Every split chat has an **X** in its header to close it. Closing an ordinary pane keeps
the remaining chats and preserves focus on a surviving chat. Closing a forked Side
returns to its source; a standalone Side in a non-source pane returns to the split’s
source. Split headers keep the diff panel toggle without showing change totals,
and omit expand and replace controls.

Check the [keyboard reference](https://www.trysynara.com/docs/reference/keyboard-shortcuts) for the
complete current list.

> **The rule that matters most:** a task is complete only after you understand and verify its result
> — not when the provider reports that it is finished.

## Canvas

Open **Canvas** from the sidebar to browse named works, folders and Archive. Works
exist independently of chats and can optionally reference a project. Each work has
ordered pages, its own saved camera and a native chat panel. Continue an associated
chat or start another; the normal composer, approvals and provider lifecycle apply.

Ask an agent to **use Synara Design** to find or create a work. Agents publish HTML/CSS
views and update individual child layers by persistent ID. Users edit them with a
design editor (layers, inspector, comments, export) beside the chat. Changing a
heading does not replace its siblings or reset frame placement. Designs are static and
isolated from the host.

Synara Design is part of Synara Alto (Pro), in Stable and Beta. Without Pro the Synara Design entry
stays and opens **Upgrade to Alto (Pro)**; saved works are kept and return with Pro.

The work stays on its execution computer and uses that app's separate Stable or Beta
state home. Documents from the earlier canvas format are not migrated. See
[Synara Design](design-canvas.md) for ownership, tools, persistence and verification.

## File previews

File and explorer panels can expand across the chat area. Restore returns to the
split layout; closing the last maximized panel returns to the chat. Closing the
last panel in the ordinary split layout keeps the panel launcher open.

Local links are inspected on the active server before opening. Workspace folders
open in the chat's Explorer even without a trailing slash or when their names
have file extensions. External folders, Git metadata directories and non-file
objects open in the host's file manager. Folder links in the full editor and
Cmd/Ctrl-clicked folder links also use the file manager, preserving the current
edit buffer. Symbolic links are resolved before choosing a workspace destination.
Files retain their previews and line references; unsupported binary previews
offer both a file-manager action and a download. A later click or chat switch
cancels an earlier pending open.

Editable workspace files autosave after a 400 ms pause in typing. Save or
Cmd/Ctrl+S saves immediately. The file editor, diff editor, and explorer share
the same buffer and writer for an open file. Successful saves update Unstaged
changes; they do not stage the file. Switching files, navigating to another
page, and sending a prompt wait for pending editor saves.

If a write fails or the file has changed on disk, autosave stops and keeps the
draft. Save errors stay visible until resolved. Retry Save after fixing the cause,
or use Reload from disk and confirm discarding the draft before leaving or sending. Reload
discards the draft; an explicit Overwrite action in the full editor bypasses the
version check. Drafts retained after a panel closes live only in the current app
session, so they are not crash recovery backups.

Markdown previews support basic workspace Wiki links: `[[notes/design]]` opens
`notes/design.md` from the workspace root, and `[[notes/design|Design notes]]`
uses an alias. Include the extension for other files, such as `[[guide.pdf]]`.
Regular Markdown links remain relative to the document directory. Code, escaped
Wiki syntax, embeds, and heading/block links are left literal; this is basic file
navigation rather than full Obsidian support.

### Sending files to a connected computer

A photo or file is uploaded to the computer that owns the conversation before
its message is sent. The message references that managed upload; a path on the
controlling device is not a path on the destination computer. Changing the
selected computer does not retarget an upload or its cancellation.

Desktop remote workspaces use the controlling window for authenticated file
transfers. Workspace frames receive only the requested resource bytes, without
native credentials or a broader filesystem grant. Image previews load near the
viewport and release their temporary bytes after scrolling away.

### Images in chat replies

Images stay at their original positions in the reply. When a completed reply
references an eligible local image, the host can retain a private attachment
snapshot with that message. This snapshot remains available after the original
file or worktree is removed; it uses the conversation's computer and attachment
storage, rather than uploading the image to a public service.

Local references without a retained snapshot still need their original file.
Relative paths are resolved on the conversation's host, using its workspace and
registered Git worktrees. Recovery grants access to one canonical file, not its
parent directory. Symlinks cannot widen the relative-reference boundary.

Use **Retry** on a failed image preview after the file becomes available or the
host reconnects. Retrying renews an expired file grant when needed. Image previews
do not poll in the background. A missing original cannot be recovered when no
snapshot was retained; older replies may therefore still need the original file.

### Terminal panels

Each chat has one main-view terminal panel and can have multiple independent
terminal tabs in its right dock. Every **+ → Terminal** creates a new dock tab
with its own shell session. Switching tabs preserves their sessions; closing or
exiting one terminal leaves the others running. Dock tabs and session identities
are restored after reload. Terminals have no nested tabs, groups, splits, or bottom
drawer. Opening the main-view terminal again focuses its existing session.
The right dock remembers its resized width per chat across thread switches,
panel tab changes, closing and reopening the dock, and reloads. Closing the last
tab collapses the dock. When a smaller window cannot fit that width beside the
composer, the dock temporarily uses its opening width and restores the saved
resize when space returns.
Project actions open a fresh session in the right dock with the requested working
directory and environment, keeping the center chat unchanged, including in split
chats. They replace only the selected idle dock terminal; its busy command must
be stopped before another action runs there. Other dock sessions remain running.
On upgrade, the last active terminal is retained. Retired nested sessions are closed only when the
server verifies they are idle, preserving their saved history. Busy sessions or
sessions whose activity cannot be checked remain pending for the next mount.
Project actions use the same server check, including after reloading the app.
Opening a workspace path verifies on the server that the shell is idle before sending navigation input.
A failed explicit close keeps the terminal visible and usable. Reopening after close or shell exit uses a new session identity so delayed cleanup cannot terminate the new shell.

## Updating several computers

When this app has paired computers (see the [companion's peer setup](../extensions/mobile-remote/README.md#one-app-for-several-computers)) or a one-click provider update, the rail's update button opens an **Update N computers?** dialog instead of installing only this app. Without either, it keeps the single-app update.

The dialog reads this app, every online paired computer through its relay, and the hub's hosts, with an eight-second limit per source; slower sources show **Checking more…**. Everything another computer reports is treated as data: it can remove a computer from the plan, never add an action.

| Skip reason                  | When                                                                                                                                                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Offline**                  | The computer did not answer or its inventory was unreadable.                                                                                                                                                         |
| **No update permission**     | The computer has not granted this one [may update this machine](../extensions/mobile-remote/README.md#updating-this-computer-from-another-one).                                                                      |
| **Other channel**            | It runs another flavor (Stable vs Beta), or its pending version is outside this app's release lane. Stable never updates Beta or the reverse, and the target refuses a mismatched caller with `flavor_mismatch` too. |
| **Already updating**         | An update is already in progress there.                                                                                                                                                                              |
| **Last update didn't apply** | The last install of that exact version did not take, and no newer release replaced it.                                                                                                                               |
| **Can't update from here**   | It cannot be updated remotely, for example a packaged Windows build without the [update signing key](release.md#desktop-auto-update-notes).                                                                          |
| **No Synara, hub only**      | A hub host that runs no Synara.                                                                                                                                                                                      |

Computers that are already current are not listed. Each target installs the version it resolved in its own feed; the caller never chooses a version.

The run follows a fixed order:

1. In parallel: this app's download, every remote computer's download (`prepare`) and the provider updates of every computer.
2. Then each remote computer installs, one at a time. A failed download never installs, and one computer's failure does not stop the others.
3. Each remote install waits up to 32 minutes for that computer to restart and report the new version.
4. This app installs last, after a five-second countdown that **Later** cancels (the download is kept), and only when no remote computer is still installing.

**Update** waits on each computer until no thread is running there, re-reading it with backoff up to once a minute and without a time limit. **Update now** sends `interruptRunning`: running threads are recorded for resume, with a short continuation prompt, before the restart. The button counts the threads it interrupts and how many of them run on computers with **Continue threads after restart** on. If a computer cannot save its running threads, it does not restart. The dialog offers **Update now** only when the caller is the owner; the rail entry does not offer it. Each row can be left out of the run.

While the run lasts, a progress capsule shows **Updating X of N**, a computer that has stayed on one step for more than three minutes, and failures with **Retry**. The run is saved in this browser's storage just before this app restarts; the new app keeps following computers that were still installing and then shows a summary toast with the updated, failed, not applied and unconfirmed counts. A retry plans again from each computer's current state. The saved run holds only machine ids, versions, phases, provider instance ids and short reason codes.

Before each desktop install, the target checks free disk space and writes a [pre-update database backup](disk-retention.md#pre-update-backups); without space it refuses before anything is interrupted. Each target also enforces its own [rate limits and audit](../extensions/mobile-remote/README.md#updating-this-computer-from-another-one).
