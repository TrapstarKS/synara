// FILE: data/changelog.ts
// Purpose: Curated Synara release notes powering the public /changelog page.
// Layer: static data (server-importable). Mirrors the in-app "What's new"
//        changelog from the Synara desktop app, newest release first.
// Note: To add a release, prepend a new entry. `date` is rendered verbatim,
//       so keep the format consistent (e.g. "Jun 4").

import { archivedRelease, type ChangelogEntry } from "@synara/shared/releaseHistory";

export type { ChangelogEntry, ChangelogFeature } from "@synara/shared/releaseHistory";

export const CHANGELOG_ENTRIES: readonly ChangelogEntry[] = [
  {
    version: "2.2.0",
    date: "Dec 13",
    features: [
      {
        id: "build-a-website-in-chat",
        title: "Build a website in chat",
        description:
          "Ask for a self-contained HTML page, open its thumbnail in the right dock and request changes while you preview it. Anyone can save an HTML copy locally, including people using Synara without an account.",
      },
      {
        id: "turn-a-local-page-into",
        title: "Turn a local page into an Artifact with Alto",
        description:
          "Choose Make public on the card or in the dock to create a private draft. Closing the confirmation leaves it private. Without Alto, Keep local returns to your work and Upgrade to Alto opens plan settings.",
      },
      {
        id: "point-to-the-exact-change",
        title: "Point to the exact change you want",
        description:
          "Ask a supported agent for an HTML or React JSX Artifact. Select an element in the preview and send a comment from the composer. For example, pick a chart legend and ask the agent to move it below the plot.",
      },
      {
        id: "share-one-revision-at-a",
        title: "Share one revision at a time",
        description:
          "Choose Share → Publish page to share the displayed revision. Anyone with the link can interact without signing in. Visitors cannot edit the page or see the chat. Further changes stay private until you choose Update public page, which keeps the link.",
      },
      {
        id: "control-how-long-a-link",
        title: "Control how long a link works",
        description:
          "Revoke link disables the current URL. Publishing again creates a fresh one. Revoke before deleting the chat, since deleting a chat leaves its published page online. Signed-in creators can still revoke links and export HTML after Alto expires.",
      },
      {
        id: "design-for-a-self-contained",
        title: "Design for a self-contained page",
        description:
          "Bundle the data and code your page needs. Published pages block external dependencies and network requests, and visitor changes reset on reload. Hosting pauses after the Alto renewal grace period and resumes on renewal for links you kept.",
      },
      {
        id: "work-directly-with-a-mate",
        title: "Work directly with a Mate",
        description:
          "A Mate can check the linked checkout, inspect the branch and local changes, edit files and run checks in the current chat. It can continue an existing task or delegate work that needs its own workspace. Provider permissions still apply.",
      },
      {
        id: "run-up-to-12-tasks",
        title: "Run up to 12 tasks across Mates",
        description:
          "One Mate can now run several delegated tasks at once. The shared default rises from 3 to 8. A saved value of 3 also becomes 8 on upgrade. Choose 1–12 in Settings → Mates → Parallel tasks to adjust it. Ordinary Hubs keep their limit of 8. Paired clients can read the host’s ceiling.",
      },
      {
        id: "add-context-while-a-task",
        title: "Add context while a task runs",
        description:
          "A Mate or Hub coordinator can pass a correction to a running Codex, Claude or Pi worker in the same task slot. Other engines queue the message. Retrying delivery after the turn ends no longer sends the same instruction twice.",
      },
      {
        id: "keep-cursor-working-through-follow",
        title: "Keep Cursor working through follow-ups",
        description:
          "Send another message while a Cursor Mate starts or works. Messages wait in the composer and go out in order as turns finish, so typing a follow-up no longer restarts the running turn. You can still choose Steer or Stop yourself.",
      },
      {
        id: "follow-a-task-to-completion",
        title: "Follow a task to completion",
        description:
          "See live activity in the Mate chat and get a recap tied to the completed turn. If the recap fails, the Mate can still report observed results and link the task or pull request. An unrelated reply no longer hides the update.",
      },
      {
        id: "reuse-watches-and-catch-delayed",
        title: "Reuse watches and catch delayed reminders",
        description:
          "Asking for the same active schedule again reuses it. If the chat is busy when a one-time check comes due, the check can wait up to an hour for the conversation to free up.",
      },
      {
        id: "state-a-preference-once",
        title: "State a preference once",
        description:
          "An explicit preference in English or Italian can qualify for Mate memory in a single message. Memory settings and filters for credentials and requests to forget still apply.",
      },
      {
        id: "decide-when-to-open-a",
        title: "Decide when to open a pull request",
        description:
          "Review the branch and project on the task card. Yes now opens the PR and Not now leaves it unpublished. Mates reuse existing PRs, preserve draft status and wait until the PR is ready before asking about a merge.",
      },
      {
        id: "create-a-mate-from-scratch",
        title: "Create a Mate from scratch",
        description:
          "New mate starts blank. Set the name, role, appearance, instructions, projects and engine on one screen. Choose “Use a preset” to fill untouched fields. Choose Blank to remove just the preset’s contributions. Create points out any missing fields.",
      },
      {
        id: "open-connectors-from-the-mates",
        title: "Open Connectors from the Mates sidebar",
        description:
          "The footer reads MCP connected when at least one connector is connected. Select it to manage connectors on this computer. Stop all remains in the app menu and each Mate’s menu.",
      },
      {
        id: "open-images-below-a-mate",
        title: "Open images below a Mate reply",
        description:
          "Attachments, Markdown images and local image links appear together under the message. Click a preview or press Enter to open the viewer. If a preview is unavailable, the original link remains usable.",
      },
      {
        id: "reopen-a-delegated-task-in",
        title: "Reopen a delegated task in its project",
        description:
          "Opening Synara on a delegated Mate thread keeps the sidebar in the right project without briefly switching to Hubs or listing the task twice. In WebKit, mascot eyes follow the curved face while idle and working, respecting reduced motion.",
      },
      {
        id: "keep-mate-conversations-in-synara",
        title: "Keep Mate conversations in Synara’s Codex history",
        description:
          "SynMate and custom Mate coordinator chats resume in Synara’s private Codex store. Existing chats carry context into a private thread on the next turn. Earlier Codex entries stay untouched. Ordinary chats, Hubs and delegated tasks keep their usual history.",
      },
      {
        id: "play-a-local-video-directly",
        title: "Play a local video directly in a reply",
        description:
          "Supported video links and file references in assistant replies now include a player. Playback starts when you choose it. The filename still opens the file and its menu, and hosts without streaming support offer a download.",
      },
      {
        id: "seek-through-a-render-while",
        title: "Seek through a render while work continues",
        description:
          "If a render replaces a video while you watch, Synara checks that each requested range belongs to the same file revision. This prevents a seek from stitching together frames from different exports, including over a remote connection.",
      },
      {
        id: "archive-finished-child-threads-together",
        title: "Archive finished child threads together",
        description:
          "With Nest agent-created threads enabled, archive a parent from the sidebar to include its finished nested work. Restore it to bring back just the threads archived with it. Drafts, pinned or snoozed threads, active work and tasks waiting for input or usage recovery stay separate.",
      },
      {
        id: "clear-activity-in-one-click",
        title: "Clear Activity in one click",
        description:
          "Use the double check mark beside the Activity filters to mark everything as read. It applies across projects even when a project filter is active. The same action remains in the menu.",
      },
      {
        id: "see-progress-on-a-slow",
        title: "See progress on a slow launch",
        description:
          "A progress indicator appears below the logo after 1.5 seconds. On macOS, Synara reuses memory while checking the database backup after an update. Recovery reads the affected threads first and can fall back to the full history.",
      },
      {
        id: "recover-from-a-temporary-alto",
        title: "Recover from a temporary Alto check failure",
        description:
          "Mates, Hubs and Inbox distinguish an unavailable check from a confirmed refusal. A previously verified account keeps its existing paid period and offline grace while Synara retries. Mates and Inbox can refresh without reconnecting the whole session or repeating your actions.",
      },
      {
        id: "track-costs-across-model-switches",
        title: "Track costs across model switches",
        description:
          "Usage now assigns reported costs to the turn and provider that produced them, reconciles Claude response blocks and estimates uncovered requests individually. Long-prompt rates apply only when request size is known. Consented daily reports group trends by provider and model, with custom names grouped under Other.",
      },
      {
        id: "resume-codex-conversations-more-reliably",
        title: "Resume Codex conversations more reliably",
        description:
          "When two sessions try to continue the same conversation, Synara now records ownership before making the lock visible. A second session can no longer mistake a lock still being created for an abandoned one.",
      },
      {
        id: "check-the-current-idle-provider",
        title: "Check the current idle provider defaults",
        description:
          "The provider guide now reflects the existing behavior. By default Synara keeps at most one idle provider process warm and stops it after 90 seconds of inactivity.",
      },
      {
        id: "reduce-background-subscription-checks",
        title: "Reduce background subscription checks",
        description:
          "Desktop refreshes now ask only for access status. Opening Settings still fetches the full plan catalog, and checkout checks remain independent. Overlapping refreshes can share a successful lookup after checking the account again.",
      },
      {
        id: "keep-live-activity-updates-in",
        title: "Keep Live Activity updates in sync",
        description:
          "The account service now reads watched turns and completion preview recipients together. Both lists reflect the same moment in time. Polling frequency and notification delivery stay the same.",
      },
      {
        id: "store-published-pages-in-a",
        title: "Store published pages in a private R2 bucket",
        description:
          "Operators can opt into private object storage without changing share links. Synara checks access on each view and verifies copied pages before switching storage. SQL-only deployments remain supported. Back up both stores before migrating.",
      },
      {
        id: "check-artifact-limits-in-the",
        title: "Check Artifact limits in the web build",
        description:
          "A new build check verifies that the web app reads the same Artifact size limit as the shared contracts. This catches packaging mistakes before they reach a release.",
      },
      {
        id: "read-usage-summaries-with-fewer",
        title: "Read usage summaries with fewer queries",
        description:
          "The account API can now fetch your usage summary in two database queries. The activity grid still covers 366 days, while lifetime totals include older activity. Existing databases retain their secondary index until operators verify the new queries.",
      },
    ],
  },
  {
    version: "2.1.0",
    date: "Dec 12",
    features: [
      {
        id: "stay-in-the-conversation-while",
        title: "Stay in the conversation while Mates work",
        description:
          "A Mate can send short updates before starting a task, asking a teammate or setting a watch. When its task ends, look in the same chat for the branch, pull request and checks it ran.",
      },
      {
        id: "pick-an-engine-once",
        title: "Pick an engine once",
        description:
          "Choose a provider and model from an idle Mate chat. The choice carries over to future sessions and scheduled check-ins. If saving fails, the chat tells you.",
      },
      {
        id: "follow-a-handoff-in-either",
        title: "Follow a handoff in either chat",
        description:
          "The receiving Mate gets a message with the brief and runs its own tasks. The sender shows who took the work and summarizes the outcome without repeating the other conversation.",
      },
      {
        id: "review-a-pull-request-in",
        title: "Review a pull request in chat",
        description:
          "A finished task can ask whether to merge its PR. Choose Yes, merge to approve that exact revision or Not now to dismiss the request. GitHub restrictions and any enabled merge proof still apply.",
      },
      {
        id: "watch-for-changes-and-share",
        title: "Watch for changes and share project notes",
        description:
          "Mates can watch PR checks, a branch tip or a URL and wake when the result changes. They can capture project facts from new messages and share notes across the team.",
      },
      {
        id: "know-which-mate-needs-you",
        title: "Know which Mate needs you",
        description:
          "Notifications identify the sender. A late result from a superseded turn stays quiet, and stopping work no longer produces a success recap. Working mascots glance around while keeping their heads still.",
      },
      {
        id: "start-a-hub-in-one",
        title: "Start a Hub in one step",
        description:
          "Retry an interrupted setup and open the coordinator chat directly. Activity brings decisions, workers and tasks together. Context keeps the Library, memory and linked repositories in one place.",
      },
      {
        id: "switch-hubs-without-losing-your",
        title: "Switch Hubs without losing your place",
        description:
          "Late responses no longer replace the current Hub or a newer document revision. Search the Library one page at a time. Restoring a Hub leaves chats you had already archived alone.",
      },
      {
        id: "pair-a-phone-with-a",
        title: "Pair a phone with a headless host",
        description:
          "Run synara remote code on a linked server to get a single-use code and a terminal QR code. The CLI waits for the device and prints approval instructions when needed. Headless Linux is in early access.",
      },
      {
        id: "manage-connectors-from-a-paired",
        title: "Manage connectors from a paired device",
        description:
          "On a compatible iPhone or iPad, add a remote connector by URL or from the catalog, reconnect it or remove it. This requires a loopback sign-in redirect. Servers without sign-in connect immediately without desktop confirmation. Stdio and proposals stay on the computer.",
      },
      {
        id: "reconnect-after-a-network-interruption",
        title: "Reconnect after a network interruption",
        description:
          "The host frees connection slots held by phones that stopped responding. Stream renewal keeps the old stream until a replacement is ready, and an abnormal disconnect can trigger a fresh connection.",
      },
      {
        id: "type-an-ssh-destination-directly",
        title: "Type an SSH destination directly",
        description:
          "Add Host accepts user@host and user@IPv4 alongside existing OpenSSH aliases. You can connect without creating an alias first.",
      },
      {
        id: "steer-without-splitting-the-conversation",
        title: "Steer without splitting the conversation",
        description:
          "Messages sent during a response stay with the live turn. Queued and steering messages appear once, including when a split pane changes width. Older saved conversations keep their original grouping.",
      },
      {
        id: "fix-a-failed-prompt-in",
        title: "Fix a failed prompt in place",
        description:
          "If a turn fails before producing output, edit and resend its original request. A completed conversation can also move to another provider while its old session restarts.",
      },
      {
        id: "see-what-a-script-actually",
        title: "See what a script actually called",
        description:
          "Code Mode shows the MCP tools invoked inside an execute step and updates them as work progresses. File chips ignore multiline tool output, and links containing several file URLs open the first target.",
      },
      {
        id: "bring-a-terminal-beside-the",
        title: "Bring a terminal beside the chat",
        description:
          "Press ⌘⌥J on macOS or Ctrl+Alt+J on Windows and Linux to open the right terminal or hide it again. Bind rightDock.toggle to reopen the last pane. Closing the final tab collapses the dock.",
      },
      {
        id: "toggle-the-sidebar-with-s",
        title: "Toggle the sidebar with ⌘S or Ctrl+S",
        description:
          "The editor still saves while its controls have focus. Windows and Linux terminals keep Ctrl+S for the shell. The model picker also closes reliably on Escape, navigation and outside clicks.",
      },
      {
        id: "more-room-around-the-conversation",
        title: "More room around the conversation",
        description:
          "Move the floating browser into the bottom corner beside the composer when space allows. The scrollbar appears on hover or scroll. Updated sidebar contrast and spacing separate work summaries from answers, and chat stays mounted as split view loads.",
      },
      {
        id: "copy-designs-and-refresh-browser",
        title: "Copy designs and refresh browser permissions",
        description:
          "Copy as PNG keeps the clipboard action tied to your click or shortcut. Refreshing browser sources clears stale consent so an earlier choice cannot carry into a different session.",
      },
      {
        id: "sign-in-to-antigravity-and",
        title: "Sign in to Antigravity and track usage",
        description:
          "Start Google sign-in from Synara. Account checks and agent launches use the same home. Analytics reads per-request token and model data from local conversations, including outside sessions in This Mac.",
      },
      {
        id: "restore-codex-writing-tools",
        title: "Restore Codex writing tools",
        description:
          "Titles, commit messages and other generated text work with the stricter configuration checks in Codex CLI 0.177.1. Agents can also rename their own chat.",
      },
      {
        id: "recover-a-missing-claude-transcript",
        title: "Recover a missing Claude transcript",
        description:
          "Synara checks for a missing local conversation before sending the next turn. Eligible Claude chats and writing helpers now identify Synara as their client while keeping the selected model, effort and approvals.",
      },
      {
        id: "retry-a-failed-start-and",
        title: "Retry a failed start and stop busy agents",
        description:
          "A failed provider start no longer permanently blocks the thread. OpenCode sends the main stop request alongside subagent requests on shared servers. Pi waits for its model list before deciding a model is unavailable.",
      },
      {
        id: "more-predictable-git-operations",
        title: "More predictable Git operations",
        description:
          "Pull avoids racing a separate upstream fetch. A failed Git check reports the error, and Synara recognizes a plain folder even when Git prints messages in another language.",
      },
      {
        id: "less-repeated-work-in-long",
        title: "Less repeated work in long chats",
        description:
          "Synara reuses completed transcript rows while the live response grows, limits retained detail and reuses unchanged workspace snapshots. Repairs and relevant session changes invalidate cached data.",
      },
      {
        id: "release-memory-between-bursts-of",
        title: "Release memory between bursts of work",
        description:
          "The desktop backend can return unused heap memory after activity settles. Smaller caches and less frequent idle polling reduce background work while keeping stall detection active.",
      },
      {
        id: "start-safely-after-an-update",
        title: "Start safely after an update",
        description:
          "On supported Macs, Synara can clone the database before migration and compress the backup later. If cloning is unsafe it uses the usual snapshot. Low disk space gets a clear explanation, and interrupted replay resumes where it stopped.",
      },
      {
        id: "quit-with-a-clear-picture",
        title: "Quit with a clear picture of active work",
        description:
          "Quit immediately when the local backend reports no active work. If new work starts before you confirm, the list refreshes. Background tasks are listed separately. Closing a Mac window keeps work running.",
      },
      {
        id: "desktop-details-across-platforms",
        title: "Desktop details across platforms",
        description:
          "macOS fullscreen gives the sidebar controls their space back. Voice recording follows the latest microphone choice. Hyprland window controls work through the compositor, and Linux terminals do less work during launch and resize.",
      },
      {
        id: "more-reliable-tool-and-session",
        title: "More reliable tool and session setup",
        description:
          "Computer Paste uses a schema compatible with stricter tool validators. Provider launches filter environment keys consistently across letter cases, and ACP session replay uses one clock to decide when loading has settled.",
      },
    ],
  },
  {
    version: "1.1.1-beta.1",
    date: "Nov 2",
    features: [
      {
        id: "beta-languages",
        title: "Spanish and Simplified Chinese in Beta",
        description:
          "Choose English, Spanish, Simplified Chinese or System for the interface and native menus.",
        details:
          "User messages, code and provider output remain unchanged. Stable supports English and Spanish; an already loaded editor may need the offered guarded reload.",
      },
      {
        id: "recovery",
        title: "Keep work moving after interruptions",
        description:
          "Ordinary running chats can continue after an unexpected server shutdown. Queued messages and subagent work recover more reliably.",
        details:
          "Recovery checks saved work before repeating operations. Approvals, unanswered questions, native subagents and managed tasks keep their own recovery rules. Claude Stop reports success only after verified runtime retirement.",
      },
      {
        id: "usage-limits",
        title: "Resume after usage limits",
        description:
          "An optional provider setting lets supported Codex and Claude tasks continue after a verified usage-limit reset.",
        details:
          "Off by default. The execution computer must be running, and the same account and model must remain available. Stop, manual sends and account changes cancel the wait; unknown or ambiguous limits stay manual.",
      },
      {
        id: "chat-workspace",
        title: "Clearer chats and remembered panels",
        description:
          "Agent narration reads as prose, tool rows stay compact, and subagent rows show their model and effort. Each chat remembers its right-panel width.",
        details:
          "The new-chat action remains available without open tabs. Completed background work groups correctly, resumed timers stay accurate, and editor folders can be dragged into the composer.",
      },
      {
        id: "attachments",
        title: "Safer attachment recovery",
        description:
          "Failed photo preparation preserves your draft, private inline images recover safely, and desktop attachment uploads reach the correct server route.",
        details:
          "Unsupported native-review attachments are rejected without discarding work already accepted by the provider.",
      },
      {
        id: "providers-performance",
        title: "Provider fixes and lighter runtime state",
        description:
          "Pi supports current OpenAI sign-in while preserving existing SDK integrations. Cursor usage reads support safe-storage tokens. Runtime work retains less state and copies fewer computer frames.",
        details:
          "These are targeted reductions, not a whole-app memory or battery benchmark. Provider authentication and account isolation remain in force.",
      },
      {
        id: "offline-compaction",
        title: "Reclaim legacy database space offline",
        description:
          "The installed synara-compact-database command can compact a closed legacy database after verifying a private copy.",
        details:
          "Close every client first and supply the correct absolute database path. Scratch space is required; the command preserves retained rows and migration backups and never selects another app channel automatically.",
      },
      {
        id: "beta-catchup",
        title: "Catch up on workspace and recovery improvements",
        description:
          "Since the previous Beta: local project logos, visible first-goal startup, isolated OpenCode sign-in and compressed migration backups.",
        details:
          "Mac packages and update feeds enforce macOS 13. Native editing and MCP Connectors were already available in Beta. Beta retains its own identity, data home, diagnostics policy and update feed.",
      },
    ],
  },
  archivedRelease("1.1.0"),
  archivedRelease("1.0.9"),
  archivedRelease("1.0.8"),
  {
    version: "0.9.20",
    date: "Sep 30",
    features: [
      {
        id: "folder-link-destinations",
        title: "Folder links open in the explorer",
        description:
          "Folder links now open the appropriate explorer, including paths without a trailing slash, Windows shared folders and symbolic links. Files without a preview also offer a file-manager action alongside Download.",
      },
    ],
  },
  {
    version: "0.9.19",
    date: "Sep 30",
    features: [
      {
        id: "local-image-paths",
        title: "Local images open reliably",
        description:
          "Generated images preserve Windows and macOS paths, including spaces, parentheses and percent signs. Older Windows image messages recover their original paths for preview, expansion and download.",
      },
      {
        id: "official-codex-runtime",
        title: "Back to the official Codex installation",
        description:
          "Synara now uses your normal Codex installation and home directory. The Luna Max Fast runtime is removed, saved account and model choices are preserved, and older conversation files remain available.",
      },
    ],
  },
  {
    version: "0.9.17",
    date: "Sep 28",
    features: [
      {
        id: "claude-compact-background",
        title: "Compact while subagents run",
        description:
          "Claude now compacts at 200k by default, and /compact works while background tasks and subagents keep running.",
      },
    ],
  },
  {
    version: "0.9.16",
    date: "Sep 26",
    features: [
      {
        id: "windows-file-links",
        title: "Reliable local file links",
        description:
          "Chat links and images for Windows paths like /C:/... now open, even with spaces in folder names.",
      },
    ],
  },
  {
    version: "0.9.15",
    date: "Sep 26",
    features: [
      {
        id: "claude-mcp-tools",
        title: "MCP management for Claude",
        description:
          "Claude sessions can now list, add, connect, disconnect and restart MCP servers through Synara, just like Codex.",
      },
    ],
  },
  {
    version: "0.9.14",
    date: "Sep 25",
    features: [
      {
        id: "reliable-file-drops",
        title: "Dropped files always get mentioned",
        description:
          "Files and folders dragged onto the chat now always land in the composer, including drops while Synara is focused and files dragged from editors that share them as links.",
      },
      {
        id: "upstream-0-9-2",
        title: "Upstream 0.9.2 improvements",
        description:
          "Provider model catalogs survive restarts, Computer asks before bringing a Mac app forward, and task recovery and transports are more reliable.",
      },
    ],
  },
  {
    version: "0.9.13",
    date: "Sep 24",
    features: [
      {
        id: "goal-first-prompt",
        title: "/goal works as the first message",
        description:
          "Starting a new chat with /goal now activates the goal immediately, with its timer and pause, edit, and delete controls.",
      },
    ],
  },
  {
    version: "0.9.12",
    date: "Sep 24",
    features: [
      {
        id: "images-tab-tool-images",
        title: "Images tab works with Claude",
        description:
          "Images that Claude and other tools save to disk, like generated images and browser screenshots, now appear in the Images tab.",
      },
    ],
  },
  {
    version: "0.9.11",
    date: "Sep 24",
    features: [
      {
        id: "bounded-disk-usage",
        title: "Synara keeps its disk usage in check",
        description:
          "Old migration backups, streamed-message history and idle Codex profile sessions are now cleaned up automatically, and the database shrinks afterwards.",
        details:
          "The first launch after updating may take about a minute longer while the database is compacted once.",
      },
    ],
  },
  {
    version: "0.9.10",
    date: "Sep 24",
    features: [
      {
        id: "attention-dot-over-spinner",
        title: "See work continue while you're needed",
        description:
          "When a thread waits for your approval or answer but is still running, the sidebar now shows the colored dot on top of the working spinner.",
        details:
          'Also fixed: stuck "Bash · No activity" rows during long Claude commands, and the phone companion showing "Computador indisponível".',
      },
    ],
  },
  {
    version: "0.9.9",
    date: "Sep 24",
    features: [
      {
        id: "claude-in-chrome",
        title: "/chrome for Claude",
        description:
          "Type /chrome or /claude-in-chrome in a Claude thread to give Claude the Claude in Chrome browser tools, or to take them away.",
        details:
          "The switch also lives in Settings → Providers → Claude. Open threads pick it up on their next message. Needs the Claude in Chrome extension.",
      },
    ],
  },
  {
    version: "0.9.7",
    date: "Sep 24",
    features: [
      {
        id: "claude-mcp-panel",
        title: "/mcp for Claude",
        description:
          "Claude sessions now use Synara's MCP panel: see each server's status and tools, enable, disable, restart or add one.",
        details:
          "Servers added from the panel last for the current Claude session. The panel also opens again for Codex.",
      },
    ],
  },
  {
    version: "0.9.6",
    date: "Sep 24",
    features: [
      {
        id: "mobile-multi-computer",
        title: "One phone app for all your computers",
        description:
          "The desktop app now runs the Synara Mobile companion itself, and your computers on the same Tailscale account pair with each other automatically.",
        details:
          "Pick the computer in Celular → Computador; alerts from every computer arrive on the phone and open on the right one.",
      },
    ],
  },
  {
    version: "0.9.5",
    date: "Sep 22",
    features: [
      {
        id: "opencode-running-tools",
        title: "OpenCode task turns stay active",
        description:
          "Synara keeps an OpenCode turn active until its running task tools finish, even when the parent session reports idle first.",
        details:
          "Progress and stop controls remain attached to the task while OpenCode's child-session work completes.",
      },
    ],
  },
  {
    version: "0.9.4",
    date: "Sep 22",
    features: [
      {
        id: "claude-opus-5-5",
        title: "Claude Opus 5.5",
        description:
          "Select Claude Opus 5.5 with the right model name and effort controls; the Opus alias now resolves to 5.5.",
        details:
          "The Claude Code runtime and your account determine availability. Existing explicit model choices remain unchanged.",
      },
      {
        id: "gpt-6-sol-luna",
        title: "GPT-6 Sol & Luna",
        description: "Choose GPT-6 Sol or Luna in Codex with model-specific reasoning options.",
        details:
          "Sol offers Low through Ultra effort; Luna offers Low through Max. GPT-6 Astra remains the default for chat, and GPT-6 Luna is the default for Git writing. Your installed Codex runtime and account determine which models are available.",
      },
      {
        id: "codex-context-cache",
        title: "See Codex context cache activity",
        description:
          "The context meter shows cache reads and writes for the latest request and session when Codex reports them.",
        details: "Cache recency is an estimate and does not guarantee a later cache hit.",
      },
      {
        id: "environment-tasks",
        title: "Find tasks created from an environment",
        description:
          "The Environment panel now shows tasks created from it, with direct navigation and clearer status.",
      },
      {
        id: "computer-control",
        title: "Clearer Computer control",
        description:
          "Computer previews and settings better explain which window is targeted and when control is available.",
      },
      {
        id: "opencode-recovery",
        title: "More reliable OpenCode startup",
        description:
          "Synara finds OpenCode across common installation paths, explains when a CLI lacks the managed-session tools it needs, and keeps active tasks attached to their turn.",
      },
      {
        id: "release-performance",
        title: "Less repeated work",
        description:
          "Streaming, sidebar, Git, simulator and provider paths avoid redundant reads or rendering; release builds reuse verified artifacts where possible.",
        details: "These are targeted optimizations, not a universal speed or battery-life claim.",
      },
      {
        id: "small-fixes",
        title: "Polish across longer sessions",
        description:
          "Long durations include days, model favorites behave more predictably, and deleting active tasks handles cleanup more safely.",
      },
    ],
  },
  archivedRelease("0.9.0"),
  archivedRelease("0.8.4"),
  archivedRelease("0.8.3"),
  archivedRelease("0.8.2"),
  archivedRelease("0.8.1"),
  archivedRelease("0.8.0"),
  archivedRelease("0.7.3"),
  archivedRelease("0.7.2"),
  archivedRelease("0.7.1"),
  {
    version: "0.7.0",
    date: "Aug 5",
    features: [
      {
        id: "analytics-configuration-removed",
        title:
          "A review of the Synara codebase found an analytics configuration that came from the original T3 Code codebase when Synara was created as a clone in March.",
        description:
          "We did not add it, and we have no access to the PostHog project receiving the events.",
        details:
          "The configuration has been removed. Synara no longer sends remote product analytics. The events did not include prompts, source code, filenames, or file contents. We're sorry this wasn't caught earlier.",
      },
    ],
  },
  archivedRelease("0.6.7"),
  archivedRelease("0.6.6"),
  archivedRelease("0.6.5"),
  archivedRelease("0.6.4"),
  archivedRelease("0.6.3"),
  archivedRelease("0.6.2"),
  archivedRelease("0.6.1"),
  archivedRelease("0.6.0"),
  archivedRelease("0.5.5"),
  archivedRelease("0.5.4"),
  archivedRelease("0.5.3"),
  archivedRelease("0.5.2"),
  archivedRelease("0.5.0"),
  archivedRelease("0.4.2"),
  archivedRelease("0.4.1"),
  archivedRelease("0.4.0"),
  archivedRelease("0.3.9"),
  archivedRelease("0.3.8"),
  archivedRelease("0.3.7"),
  {
    version: "0.3.6",
    date: "Jun 30",
    features: [
      {
        id: "sonnet-5-support",
        title: "Sonnet 5 is here",
        description:
          "Synara now surfaces Sonnet 5 variants in the model picker, so Claude workflows can jump to the newest Sonnet generation right from the app.",
        details:
          "The release adds Sonnet 5 model variant metadata and keeps the new choices aligned with the existing provider/model catalog, including sidebar status and model-picker presentation polish.",
      },
      {
        id: "cursor-launch-fallbacks",
        title: "Cursor launch fallback is much sturdier",
        description:
          "Synara now finds Cursor agent commands across more install layouts, including bundled sibling shims and legacy shim locations, while rejecting unsafe fallbacks.",
        details:
          "Cursor ACP command discovery now resolves safer CLI paths, honors bundled sibling launchers, preserves legacy shim coverage, and avoids falling back to paths that do not match the expected Cursor agent shape.",
      },
      {
        id: "muxy-open-in",
        title: "Muxy can open from Synara",
        description:
          "Open-in support now recognizes Muxy, so editor/open buttons can hand files to the right desktop target when Muxy is part of your workflow.",
        details:
          "Editor metadata, open-route handling, and focused coverage were extended so Muxy is treated as a supported external app alongside the existing editor launch targets.",
      },
      {
        id: "live-message-trail",
        title: "Live chats leave a clearer message trail",
        description:
          "Active replies now expose a calmer live trail through the transcript, making long-running turns easier to follow while new work arrives.",
        details:
          "The transcript gained MessageTrail rendering, shared message-trail logic, browser coverage, and timeline integration so live assistant activity can stay visible without fighting the normal message rows.",
      },
      {
        id: "clipboard-image-sharing",
        title: "Image sharing works better on desktop",
        description:
          "Share cards and exported profile visuals can now use the desktop clipboard image path, making it easier to paste polished snapshots elsewhere.",
        details:
          "The web share-card export path now cooperates with desktop clipboard IPC, including preload contracts and browser-side helpers for copying generated image blobs.",
      },
      {
        id: "claude-credential-keepalive",
        title: "Claude credentials stay fresh longer",
        description:
          "Synara refreshes Claude credential freshness on macOS so long sessions are less likely to hit the familiar stale-token sign-in failure.",
        details:
          "A Claude credential keepalive helper, adapter integration, and focused tests now keep the OAuth token file active enough to avoid the roughly eight-hour stale credential path.",
      },
      {
        id: "model-and-sidebar-polish",
        title: "Command rows and status icons got a polish pass",
        description:
          "Sidebar status icons, branded command rows, chat bubble padding, and tool labels were tightened for a more readable daily workspace.",
        details:
          "The release refines sidebar status presentation, brands command/tool rows more clearly, and trims chat typography spacing in dense transcript areas.",
      },
    ],
  },
  archivedRelease("0.3.5"),
  archivedRelease("0.3.4"),
  archivedRelease("0.3.3"),
  archivedRelease("0.3.2"),
  {
    version: "0.3.1",
    date: "Jun 26",
    features: [
      {
        id: "tool-call-details",
        title: "Tool calls are easier to inspect",
        description:
          "Transcript tool calls now expose clearer detail dialogs for shell commands, patches, file changes, and tool output, so review-heavy chats are easier to audit.",
        details:
          "Synara now formats tool command transcripts, normalizes patch/change output, labels more tool kinds consistently, preserves structured work metadata through the timeline, and adds focused coverage for tool-call labels and formatting.",
      },
      {
        id: "transcript-flow",
        title: "Long chats stay calmer while work is running",
        description:
          "Transcript grouping and scroll behavior were refined so live assistant text, collapsed work rows, sidechat panes, and tool-only activity behave more predictably.",
        details:
          "This release tightens message timeline derivation, keeps real assistant text separate from tool/work rows, improves collapsed-turn signatures, preserves assistant selection actions, and adds focused tests for timeline rows and ChatView state.",
      },
      {
        id: "multi-pane-navigation",
        title: "Multi-pane work is quicker to navigate",
        description:
          "Recent views, split chats, pinned threads, hover cards, and project sidebar actions received a round of smaller navigation polish.",
        details:
          "Recent view switching, sidebar hover-card anchors, thread/project hover content, pin toggles, chat header actions, project shortcut targets, and split/sidechat affordances now share more predictable state and keyboard routing.",
      },
      {
        id: "keybindings",
        title: "Keyboard shortcuts got stricter",
        description:
          "Shortcut defaults and migrations are now safer, with better handling for chat creation, terminal actions, navigation, and stale keybinding rows.",
        details:
          "Server and web keybinding logic now validates persisted bindings more carefully, avoids carrying conflicting defaults forward, improves new-chat/new-terminal command resolution, and has expanded regression coverage.",
      },
      {
        id: "provider-runtime-reliability",
        title: "Providers recover from more edge cases",
        description:
          "Codex, Grok, Cursor, OpenCode, and provider health paths are sturdier around runtime events, discovery, process cleanup, and idle sessions.",
        details:
          "Provider runtime ingestion now handles more canonical event shapes, provider service behavior has broader coverage, idle runtime cleanup was tightened, process runner handling is safer, and Codex review/compaction progress is easier to reconcile.",
      },
      {
        id: "automation-approval-safety",
        title: "Automation setup asks for the right approval",
        description:
          "Automation creation and updates now separate setup prompts, update-only flows, approval fallbacks, and risk acknowledgement more carefully.",
        details:
          "This release hardens conversational automation setup, preserves update-only approval paths, restores the approval fallback, strips carried setup filler from prompts, and keeps the risk acknowledgement gate attached to dispatch.",
      },
      {
        id: "desktop-update-hardening",
        title: "Desktop updates and startup are quieter",
        description:
          "The desktop shell now suppresses noisy Node warnings in more places and hardens electron-updater command handling on Windows.",
        details:
          "Desktop startup applies safer warning handling, voice transcription edge cases were tightened, and electron updater command construction now has dedicated security coverage around Windows process spawning.",
      },
      {
        id: "icons-and-ui-polish",
        title: "The interface has more useful visual signals",
        description:
          "Provider icons, central icon assets, model pickers, composer controls, automation banners, Kanban cards, preview cards, and tooltips were cleaned up in small but visible ways.",
        details:
          "Synara now ships a curated central-icons set, improves provider/model picker presentation, refines composer picker and automation banners, adds better project/thread hover details, and keeps repeated UI surfaces closer to the same visual language.",
      },
    ],
  },
  archivedRelease("0.3.0"),
  archivedRelease("0.2.41"),
  archivedRelease("0.2.4"),
  archivedRelease("0.2.3"),
  archivedRelease("0.2.2"),
  archivedRelease("0.2.1"),
  archivedRelease("0.2.0"),
  {
    version: "0.1.9",
    date: "Jun 12",
    features: [
      {
        id: "chat-workspace-folders",
        title: "Chats get Codex-style workspace folders",
        description:
          "Project chats now keep their generated files in clearer chat-specific workspace folders, making it easier to understand what belongs to each conversation.",
        details:
          "This release adds Codex-like workspace folder creation, associated worktree metadata handling, file-only workspace search, settings search deep links, and more defensive provider probing so workspace state stays more predictable across chat and editor surfaces.",
      },
      {
        id: "transcript-turn-stability",
        title: "Transcript turns collapse more reliably",
        description:
          "Long-running assistant work, collapsed turn rows, and transcript tail-follow behavior are steadier during active output and after reconnects.",
        details:
          "The timeline now falls back to the latest turn when visible turn ids are empty, fixes collapsed-turn and tail-jitter edge cases, and keeps scroll-follow logic scoped to real transcript messages instead of tool-only churn.",
      },
      {
        id: "browser-and-copy-flow",
        title: "Browser sessions and copy links feel smoother",
        description:
          "In-app browser sessions recover better, and copy-link flows now have cleaner behavior when moving between browser and chat contexts.",
        details:
          "Browser session handling, copy-link actions, local image preview state, and shared error-card behavior were tightened so browsing, previewing, and moving references into prompts produce fewer stale or duplicated states.",
      },
      {
        id: "settings-and-density",
        title: "Settings open faster and density is easier to tune",
        description:
          "Settings navigation, sidebar search, and UI density controls picked up polish so repeated configuration work feels lighter.",
        details:
          "Settings page open avoids extra streaming-tick re-renders, sidebar search deep links can jump directly to matching settings, UI density follow-ups refine sidebar and composer spacing, and shared project menus replace older bespoke editor picker code.",
      },
      {
        id: "editor-and-kanban-polish",
        title: "Editor and kanban workflows are cleaner",
        description:
          "Editor mode feedback, project picker reuse, kanban composer menus, and image preview handling all received focused follow-ups.",
        details:
          "This release fixes editor-mode production feedback, shares project menu picker behavior, splits kanban composer menu discovery from editor logic, and consolidates local image preview state across chat and editor views.",
      },
      {
        id: "soccer-physics-playground",
        title: "A World Cup soccer ball playground landed",
        description:
          "There is now a playful soccer-ball physics view for experimenting with motion and interaction inside Synara.",
        details:
          "The new World Cup soccer ball physics playground adds a self-contained visual interaction surface, with follow-up formatting and server typecheck cleanup landed on main before the release.",
      },
    ],
  },
  archivedRelease("0.1.8"),
  {
    version: "0.1.7",
    date: "Jun 10",
    features: [
      {
        id: "claude-fable-5",
        title: "Claude Fable 5 available to Claude and Cursor",
        description:
          "Claude Fable 5 now appears across the Claude and Cursor model paths, so you can pick the new model without hand-editing provider settings.",
        details:
          "The shared model contract, Cursor variant list, keybinding metadata, provider discovery invalidation, and model-picker coverage were updated so Claude and Cursor stay in sync when new supported models land.",
      },
      {
        id: "cursor-acp-discovery",
        title: "Cursor model discovery is smarter",
        description:
          "Cursor-backed sessions now discover ACP model support more reliably, refresh stale model lists, and recover better when the provider reports partial or invalid state.",
        details:
          "Cursor ACP support now has stronger parsing, refresh, health, and adapter handling, with tests for discovery fallbacks, stale cache invalidation, and provider health behavior.",
      },
      {
        id: "provider-usage-panels",
        title: "Provider usage is visible where you work",
        description:
          "Usage limits and pace now show up in the chat environment, settings, and compact controls for Codex, Claude, and Cursor.",
        details:
          "Synara now reads provider credentials and usage data through shared server parsers, normalizes snapshots, stores cached values in SQLite, and renders reusable usage rows, progress tracks, line lists, and settings panels in the web app.",
      },
      {
        id: "composer-picker-polish",
        title: "Composer controls are easier to scan",
        description:
          "Model and options pickers are split more cleanly, empty threads keep the focused picker layout, and stacked composer panels have steadier sizing.",
        details:
          "The composer stack now uses shared panel content and sizing helpers, refreshed trait-picker behavior, tighter queued/live-change headers, and extra browser/unit coverage for compact controls and panel styles.",
      },
      {
        id: "windows-titlebar-and-packaging",
        title: "Desktop chrome and installers got sturdier",
        description:
          "Windows desktop builds now use a more reliable custom titlebar path, and Linux download metadata matches the current AppImage asset naming.",
        details:
          "The desktop app gained centralized Windows caption controls, top-bar gutter handling, preload IPC support, font-family cleanup, and backend Node option tests, while the marketing download page now points at the `-x64` AppImage naming used by current releases.",
      },
      {
        id: "stream-recovery-and-memory",
        title: "Long-running sessions recover under pressure",
        description:
          "Backend memory diagnostics, WebSocket backpressure handling, and live stream recovery were tightened so heavy sessions stay predictable.",
        details:
          "This release adds memory diagnostics, stream backpressure guards, buffered provider-runtime ingestion coverage, and Codex app-server recovery fixes to keep partial streams and reconnects from leaving the UI stale.",
      },
      {
        id: "message-and-sidebar-fixes",
        title: "Small UI fixes landed across chat and navigation",
        description:
          "Plugin mention icons stay correct after sending, sidebars and search palettes have sharper state, and chat/task rows picked up focused polish.",
        details:
          "Mention-chip icon logic, composer mention parsing, sidebar route metadata, search palette tests, active task cards, right-dock layout, root route chrome, and settings navigation all received focused fixes.",
      },
    ],
  },
  archivedRelease("0.1.6"),
  archivedRelease("0.1.5"),
  {
    version: "0.1.4",
    date: "Jun 7",
    features: [
      {
        id: "workspace-pinning-depth",
        title: "Important work can stay pinned",
        description:
          "Projects, threads, and specific transcript messages can now be pinned so the context you keep returning to stays close at hand across sessions.",
        details:
          "Pin state is now projected through the orchestration model, stored in dedicated persistence columns, reconciled for older databases, and shared with focused client stores so sidebar ordering, project rows, and thread detail all agree after reloads.",
      },
      {
        id: "environment-memory",
        title: "Thread context has a memory shelf",
        description:
          "The environment panel now carries pinned messages and editable notes, giving long-running chats a durable place for decisions, constraints, and useful references.",
        details:
          "Pinned message actions round-trip through server commands and snapshots, while thread notes autosave through the same projected thread detail path. This keeps the side panel useful without turning the transcript itself into a scratchpad.",
      },
      {
        id: "recent-view-switcher",
        title: "Jump between recent views faster",
        description:
          "A new recent-view switcher lets you move through recent chats, terminals, and workspace surfaces with keyboard-first navigation and visible keycap hints.",
        details:
          "Recent views are tracked in a dedicated store, activated through shared route logic, and covered by browser and unit tests so switching does not lose terminal/workspace state or collide with existing global shortcuts.",
      },
      {
        id: "composer-mentions-drafts",
        title: "Composer references behave better",
        description:
          "Mention chips, draft restoration, queued composer headers, picker sizing, and empty-chat controls were cleaned up so references stay readable while you build prompts.",
        details:
          "Mention parsing now has shared helpers and tests, composer drafts keep stronger thread/project references, and compact controls use consistent iconography across the empty state and active chat surface.",
      },
      {
        id: "resumable-desktop-updates",
        title: "Desktop updates can resume",
        description:
          "The desktop updater now has resumable download infrastructure with coverage for partial files, retries, checksum-style state, and release browser test fixes.",
        details:
          "The update downloader writes through a dedicated resumable path, validates persisted metadata, handles interrupted ranges, and is tested separately from the Electron main process wiring so future updater changes have a sturdier base.",
      },
      {
        id: "git-action-guardrails",
        title: "Git actions know when pull is available",
        description:
          "Git action controls now surface pull availability more accurately and avoid offering branch actions that cannot safely run for the current repository state.",
        details:
          "The Git core contract, broadcaster, React query helpers, and UI control logic now carry pull availability together, so action buttons line up with upstream/behind checks instead of guessing locally in the component.",
      },
      {
        id: "claude-terminal-reliability",
        title: "Runtime failures are easier to survive",
        description:
          "External Claude shutdowns, terminal cleanup, websocket RPC errors, and provider session recovery picked up extra guards for reconnects and interrupted work.",
        details:
          "Claude SIGTERM from outside Synara is treated as a benign suspend path, terminal process cleanup has stronger tests, and websocket RPC failure handling is less likely to leave the UI believing a request is still in flight.",
      },
      {
        id: "migration-and-release-hardening",
        title: "Migrations and release checks got sharper",
        description:
          "Pinned-state migrations, snapshot projection tests, browser release tests, shortcut tests, and shared pinning logic were expanded to keep this deeper state model predictable.",
        details:
          "New migrations cover pinned messages, thread notes, and project pins; legacy pinned-thread reconciliation was tightened; and the release suite now exercises the new state through contracts, server projection, shared helpers, and web UI logic.",
      },
    ],
  },
  archivedRelease("0.1.3"),
  archivedRelease("0.1.2"),
  {
    version: "0.1.1",
    date: "Jun 4",
    features: [
      {
        id: "opencode-provider-depth",
        title: "OpenCode support is much deeper",
        description:
          "OpenCode startup, model discovery, command discovery, server connection options, and experimental WebSocket mode now flow through the same settings and runtime paths as the rest of Synara.",
      },
      {
        id: "opencode-command-discovery-settings",
        title: "Slash commands respect your OpenCode setup",
        description:
          "Composer slash-command discovery now uses the configured OpenCode binary, server URL, password state, and WebSocket mode, so command lists match the runtime you actually selected.",
      },
      {
        id: "desktop-update-recovery",
        title: "Desktop updates are harder to get stuck",
        description:
          "The updater now caches GitHub release metadata, preserves actionable update state across transient failures, detects stalled downloads, and clears stale same-version update payloads more deliberately.",
      },
      {
        id: "chat-chrome-refresh",
        title: "The chat surface feels tighter",
        description:
          "Composer padding, button spacing, picker sizing, panel headers, banners, dock surfaces, and chat chrome were tuned so the main workspace reads cleaner without losing controls.",
      },
      {
        id: "desktop-window-polish",
        title: "Desktop chrome fits the OS better",
        description:
          "macOS traffic-light spacing, sidebar seams, Electron card borders, motion, and titlebar controls were refined so the app frame feels more native on desktop.",
      },
      {
        id: "markdown-and-transcript-performance",
        title: "Large chats do less unnecessary work",
        description:
          "Markdown parsing is deferred more carefully, pending-interaction state is derived in one place, and transcript/session rendering avoids extra churn during busy or long-running chats.",
      },
      {
        id: "settings-back-navigation",
        title: "Settings back navigation lands in the right place",
        description:
          "The Settings sidebar back button now restores the last valid chat route, falls back to the newest live thread when needed, and drops stale split-view routes before navigating.",
      },
      {
        id: "sidebar-section-toggles",
        title: "Chats and Workspace can be hidden",
        description:
          "New sidebar section toggles let you hide the standalone Chats footer list or the Workspace tab while keeping Threads always available.",
      },
      {
        id: "legacy-database-repairs",
        title: "Imported legacy databases recover missing columns",
        description:
          "Fresh repair migrations reconcile older imported migration trackers that skipped Synara's sidechat-source or pinned-thread columns, preventing startup crashes in those upgraded histories.",
      },
      {
        id: "opencode-visual-polish",
        title: "OpenCode looks better in dark mode",
        description:
          "The OpenCode provider icon now switches to a clearer reversed asset in dark mode, with sidebar and provider picker styling adjusted around it.",
      },
      {
        id: "settings-surface-cleanup",
        title: "Settings are easier to scan",
        description:
          "Repeated boolean settings were consolidated into a shared row pattern, provider install rows got cleaner reset behavior, and OpenCode-specific controls sit with the rest of provider tools.",
      },
    ],
  },
  {
    version: "0.1.0",
    date: "Jun 3",
    features: [
      {
        id: "synara-home-migration",
        title: "Synara is now the default home",
        description:
          "The app now starts from `~/.synara`, carries the Synara environment variables through the desktop and server runtime, and safely imports existing legacy data on first launch.",
      },
      {
        id: "desktop-platform-polish",
        title: "Desktop startup feels more native",
        description:
          "Windows now hydrates the desktop environment from the registry so provider CLIs are found reliably, macOS keeps Liquid Glass styling only where it belongs, and older Macs get a rounded dock icon without breaking Tahoe.",
      },
      {
        id: "dock-state-recovery",
        title: "Right dock and saved UI state are sturdier",
        description:
          "Recovered browser, dock, sidechat, split-view, and panel state is now validated before use, preventing stale or corrupted localStorage from crashing the workspace.",
      },
      {
        id: "composer-picker-refresh",
        title: "Composer pickers are cleaner",
        description:
          "The traits picker and shared menu styling were refreshed with a tighter layout, clearer selection states, and a calmer feel across model and composer controls.",
      },
      {
        id: "provider-runtime-fixes",
        title: "Provider runtime noise is reduced",
        description:
          "Claude thinking-token telemetry no longer floods the timeline, provider task warnings are deduplicated more carefully, and Codex home overlays avoid stale SQLite sidecar files during startup.",
      },
      {
        id: "daily-polish",
        title: "Small workflow details got sharper",
        description:
          "Context meter labels, edit actions, completion separators, Git controls, diff routing, desktop update retry state, and shortcut handling all picked up focused fixes for smoother day-to-day sessions.",
      },
    ],
  },
  archivedRelease("0.0.50"),
  archivedRelease("0.0.49"),
  archivedRelease("0.0.48"),
  archivedRelease("0.0.47"),
  {
    version: "0.0.46",
    date: "May 13",
    features: [
      {
        id: "attachment-previews-stay-visible",
        title: "Image attachments stay visible after sending",
        description:
          "Persisted image previews now load through the same reliable byte-serving path as local generated images, fixing the brief preview flash followed by broken attachment thumbnails.",
      },
      {
        id: "kilo-code-provider",
        title: "Kilo Code joins the provider lineup",
        description:
          "Synara can now launch and monitor Kilo Code sessions alongside Codex, Claude, Cursor, and OpenCode, with health checks, settings, mentions, handoff, and model compatibility wired through the app.",
      },
      {
        id: "provider-ordering",
        title: "Provider order is now yours to arrange",
        description:
          "The settings screen now lets you drag providers into the order that fits your workflow, and the composer, sidebar, search palette, and plugin surfaces follow the same custom ordering.",
      },
      {
        id: "opencode-snapshot-cleanup",
        title: "Cleaner OpenCode and Kilo transcript updates",
        description:
          "Synthetic snapshot progress is filtered more carefully, so restored or refreshed provider output avoids repeating internal progress text while keeping real assistant activity intact.",
      },
      {
        id: "diff-header-totals",
        title: "Diff totals are easier to trust at a glance",
        description:
          "The chat header now owns unified diff totals, keeping added and removed line counts consistent between the header and diff panel as content refreshes.",
      },
    ],
  },
  archivedRelease("0.0.45"),
  {
    version: "0.0.44",
    date: "May 10",
    features: [
      {
        id: "codex-generated-images",
        title: "Codex image generation now renders in chat",
        description:
          "Generated images from Codex are captured as local artifacts, rendered inline in assistant messages, and include expand and download controls without dragging bulky base64 payloads through the transcript.",
      },
      {
        id: "secure-local-image-route",
        title: "Generated images use a safer local route",
        description:
          "Synara now serves generated files through a dedicated local-image endpoint with MIME checks, workspace-aware path resolution, and Codex generated_images allowlists for both the normal home and desktop overlay home.",
      },
      {
        id: "provider-favorites",
        title: "Provider favorites are quicker to manage",
        description:
          "The provider model picker gained native favorite toggles and cleaner context-menu separators, making large Codex, Cursor, and OpenCode model lists easier to shape around the models you actually use.",
      },
      {
        id: "thread-retention-cleanup",
        title: "Old inactive threads clean up after seven days",
        description:
          "A safer retention job now removes stale inactive threads in batches, publishes maintenance progress, protects running work and approvals, and compacts SQLite when enough space can be reclaimed.",
      },
      {
        id: "websocket-and-server-polish",
        title: "Transport and server edges are steadier",
        description:
          "WebSocket HTTP URL helpers, lifecycle events, provider runtime ingestion, and chat-route plumbing were tightened so generated artifacts and cleanup events move through the app more predictably.",
      },
    ],
  },
  archivedRelease("0.0.43"),
  archivedRelease("0.0.41"),
  {
    version: "0.0.40",
    date: "Apr 29",
    features: [
      {
        id: "visible-browser-use-webview",
        title: "Browser-use now drives the visible browser",
        description:
          "The desktop browser and browser-use tools now share the same visible webview, so automation, screenshots, navigation, and manual browsing stay in sync instead of racing separate hidden pages.",
      },
      {
        id: "browser-panel-polish",
        title: "The browser panel is steadier",
        description:
          "Browser resizing, overlay handling, tab controls, screenshot actions, and browser-use panel requests were tightened while keeping the browser from reopening by default.",
      },
      {
        id: "plan-markdown-actions",
        title: "Plans are easier to export",
        description:
          "Proposed plans now share one compact action set for copying markdown, saving into a `.plan` workspace folder, or exporting a markdown file through the desktop save dialog.",
      },
      {
        id: "split-pane-maximize",
        title: "Split panes expand predictably",
        description:
          "Expanding a chat pane now opens that selected chat as the single full-screen surface, closing the rest of the split layout.",
      },
      {
        id: "git-branch-pr-flow",
        title: "Git flows are smoother",
        description:
          "The Git menu now includes branch creation with Synara-style names, and PR creation can recover from GitHub duplicate-PR responses by reusing the existing open pull request.",
      },
      {
        id: "legacy-import-recovery",
        title: "Legacy imports heal themselves",
        description:
          "A new migration reconciles older imported legacy databases whose migration history skipped Synara schema changes, preventing missing-column crashes after import.",
      },
      {
        id: "runtime-idle-cleanup",
        title: "Idle sessions clean up after themselves",
        description:
          "Provider runtimes and Codex discovery sessions now stop after idle periods, while active turns and pending approvals remain protected from premature shutdown.",
      },
      {
        id: "assistant-stream-stability",
        title: "Streaming output lands in the right message",
        description:
          "Assistant turn ingestion now prefers existing completed item IDs when possible, reducing placeholder duplication and keeping streamed assistant text attached to the intended message.",
      },
      {
        id: "diff-copy-and-thread-details",
        title: "Small workflow polish landed",
        description:
          "Diff views can copy the full patch directly, terminal-started chats get a clearer header icon, sidebar titles truncate more cleanly, and long transcripts cap normalized messages for lighter rendering.",
      },
    ],
  },
  archivedRelease("0.0.39"),
  archivedRelease("0.0.38"),
  archivedRelease("0.0.37"),
  archivedRelease("0.0.36"),
  archivedRelease("0.0.35"),
  archivedRelease("0.0.34"),
  archivedRelease("0.0.33"),
  archivedRelease("0.0.32"),
  {
    version: "0.0.31",
    date: "Apr 19",
    features: [
      {
        id: "provider-support",
        title: "Provider support is here",
        description:
          "Use multiple coding agents with provider-aware models and handoff support built into the app.",
      },
      {
        id: "custom-provider-binaries",
        title: "🛠️ Custom binary paths for every provider",
        description:
          "Point Synara at your own Codex or Claude binary when your setup lives outside the default install path.",
      },
      {
        id: "assistant-selections-as-context",
        title: "📎 Reuse assistant replies as attachments",
        description:
          "Select parts of an assistant response and send them back as structured context in your next prompt.",
      },
      {
        id: "stronger-thread-continuity",
        title: "🧵 Better thread continuity",
        description:
          "The app now remembers your last open thread, carries pull request context into draft threads, and keeps sidebar state more stable.",
      },
      {
        id: "stability-and-update-polish",
        title: "🩹 Smoother recovery and update checks",
        description:
          "Project creation recovery, foreground update checks, and a few rough edges around long messages and download state have been tightened up.",
      },
    ],
  },
  archivedRelease("0.0.30"),
  archivedRelease("0.0.29"),
];
