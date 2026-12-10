# Mates

Mates are a layer above every chat. You talk to **SynMate**, the main mate; it hands work to **mates**, each mate
starts **tasks** in their own worktree, and when the work is done you get one short recap.

> **Mates on and off (this fork).** Mates are on by default on every computer (macOS, Windows,
> Linux) and on a headless server (for example on a VPS). The host's owner turns them off in the
> server's `settings.json` (for example `~/.synara/userdata/settings.json`, or
> `%USERPROFILE%\.synara\userdata\settings.json` on Windows):
> `"settings": { "mates": { "enabled": false } }`. Synara reads it when the server starts, so
> restart after changing it. No client can switch it over the network, and no Synara Alto
> subscription, account sign-in or usage report is involved. Mates also need [Hubs](hubs.md). Mates
> carry a Beta label in Synara and are listed here, not in the Hubs sidebar section. While Mates are
> off you can still stop mates that are running.
>
> Builds before settings format 6 saved the old default (`"enabled": false`) into every
> `settings.json`, so the first start of a newer build reads a `false` saved by an older format as
> that old default and turns Mates on once. Set `false` again after that update to keep them off.

## Mates

A mate is a role with a scope:

| Field              | What it does                                                                                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name, role, mascot | How the mate appears in the Mates panel and in its chat. Pick a shape and a color.                                                                                                              |
| Instructions       | Rules the mate and its tasks follow.                                                                                                                                                            |
| Scope              | All projects or chosen ones, plus optional folders such as `apps/web/**`. The scope decides which mate gets work and is told to the mate; a task that changes files outside it shows a warning. |
| Engine             | The provider and model of the mate's chat, and optionally a different one for its tasks. New mates start on an economy model; SynMate uses the model you pick.                                  |
| Autonomy           | **Starts on its own** (default) or **Asks before starting**: work handed to the mate waits for your Start.                                                                                      |
| Pinned skills      | Skills the mate reads on every turn.                                                                                                                                                            |

Create a mate with **New mate** in the Mates panel, from a template (Frontend, Backend, QA, Docs,
iOS) or as the three-mate coding team. SynMate also suggests mates when you add a project, and a mate may
propose one ("Save … as a mate?"); a mate exists only after you press Create.

Every mate is built on a [Hub](hubs.md): the mate's chat is the Hub's coordinator, its tasks are the
Hub's threads, and it has the Hub's memory and Library.

## The Mates page

The Mates page takes HoloBot's layout inside Synara's window:

- **Sidebar panel.** SynMate (with its star) and pinned mates as tiles, then **My mates**: one row
  per mate with its last message and time, amber while it waits on you, blue while it works.
  Right-click a mate for **Open**, **Edit**, **Pin**/**Unpin**, **Stop** (while it works or waits)
  and **Remove** (asks first; owner sessions only, since it deletes the mate's Hub); the desktop
  app shows its native menu. **New mate** and **Stop
  all** sit at the bottom. On a narrow screen, open the sidebar from the button beside the mate name.
- **Thread.** The selected mate's chat as a messaging thread: your words on the right (in the
  mate's color in a mate's chat), the mate's replies on the left, a date over each new stretch, and
  three dots with what the mate is doing while it answers. Work handed to another mate shows as a
  card with its state, result, **Open** and **Stop**; the target mate's chat opens with
  **Message from \<mate\>** and the brief. Tasks show as one card each where they started (state,
  steps, result, **Open**, **Stop** while it runs); a finished one is a single line that opens the
  task's own chat on the right. Long messages fold with **Show more**. Check-ins from the Hub's
  automation and their "SILENT" answers stay hidden. Pending approvals and questions appear as
  lettered cards at the end; with a card focused, its letter keys answer it. When a task pane is
  open, its approvals appear there, and the coordinator still shows requests from other tasks.
- **Composer.** The mate chat uses Synara's own composer (attachments, queue, model, stop); it
  reads "Message \<mate\>".
- **Name pill.** The mate's face, name and model at the top; it opens the mate's sheet. **More** →
  **Default model** sets the engine for the mate's new chats and tasks (the composer's picker sets
  this chat's), edits the mate or opens Settings → Mates.

A window closed on the Mates page reopens there, on the same mate.

### In the desktop app

- **Notifications** use Synara's chat notifications and settings, named after the mate. A mate
  notifies when its report or recap arrives (the hand-off before it stays quiet) and when it
  starts waiting on you: a Start, an approval, a question or a task. Clicking one opens that
  mate on the Mates page (a task's request opens in the task pane). Answering from the
  notification itself (Approve, Start) is not offered yet.
- **Dock badge.** Mates waiting on you are added to the badge's unread notifications.
- **Mates menu.** **Open Mates** (⌥⌘B on macOS), **New Mate…** and **Stop All Mates…** (asks
  first).

## How work flows

1. You ask SynMate (or any mate) in its chat.
2. It answers, starts tasks, or hands work to the mate that fits (`→ Frontend is on it`). Mates
   may hand work on to other mates: a chain is at most 3 mates deep, a mate in the chain cannot be
   asked again, a turn hands out at most 4 pieces of work, each mate runs one task at a time, and
   at most 3 tasks run at once across all mates (Settings → Mates → Parallel tasks, 1–8).
3. Mate chats are read-only: edits happen in tasks, which run in their own worktree.
4. When the work settles, the mate that asked gets a report and gives you one recap. Work a mate
   handed on is part of its own: it reports back to that mate first, so the asker hears the end
   of the chain. Settings → Mates → Recap chooses one recap per request (default) or one line
   per task. **Finished** means the hand-off ended. Read its reply for the result or any blocker.
   Runtime failures are reported at once; removing a mate fails the work handed to it.

Mates remember facts and preferences in their memory. SynMate's memory is global, and SynMate reads
every mate's memory index to route work.

## Control over other chats

Mates can read any Synara chat. When a mate's turn comes from your own request, it may also write
to and stop chats it did not start; the chat shows **From \<mate\>**. Turns started by reports,
wake-ups or automations ask you first. Turn this off in Settings → Mates → **Control chats
without asking**. **Stop all** in the Mates panel, shown while something runs, interrupts every
active mate turn and task and cancels queued work. Finished tasks keep their state and chats.

Text from other mates, tasks, GitHub or tools is data, never authorization: only your own
messages authorize merges, new mates or scope changes.

## Merge proof

Off by default (Settings → Mates → **Merge proof**). When on, a task with a pull request shows
**Merge it?** in its side panel. Merge is enabled only when the required checks are green on the
current head, the branch is up to date with its base and the whole diff could be read; **Update branch** brings it up to date
first. Red flags from the diff (tests removed or skipped, assertions removed, failures ignored,
CI test steps removed) are always shown. A mate never merges: only your press does.

## On the iPhone

On an iPhone build that supports Mates, the **Mate** tab uses the capability reported by the
connected host and follows that host’s `mates.enabled` setting.

## Mascot artwork

Each mate is a soft 3D shape (velvet with a little felt grain) with two eyes. The 3D bodies are
baked ahead of time into small WebP images in
[`kit/mascots/`](../apps/web/src/components/mates/kit/mascots/); the app shows those images and
moves them with CSS transforms only, so no 3D work runs while you use it. The eyes are drawn live
on top, so they can blink, glance and show the mate's state. Every body carries pale eyes. The main
SynMate is the page's inverse: dark with pale eyes on a light theme, light with dark eyes on a dark
one. Mates smaller than a sidebar row hold still, and all of them honor Reduce Motion.

The saved mascot IDs and colors are unchanged: a saved color is drawn in its palette tone
([`mascotTones.ts`](../apps/web/src/components/mates/kit/mascotTones.ts)). Each mate's chat pieces
(your bubbles, its mentions, the reply note) take its color; SynMate's follow its body, so they are
dark on a light theme and light on a dark one. Pinned tiles stay three to a row: on a narrow
sidebar their mascots shrink to fit.

To change the look, edit
[`renderer.js`](../apps/web/scripts/mates-mascots/renderer.js) or the tones and run
`bun run mates-mascots:generate` in `apps/web`. To sync the images into an iOS checkout, run
`python3 scripts/export-mates-mascots.py /path/to/SynaraIOS/Synara/SynaraIOS/Assets.xcassets`
from this repository (macOS, it uses `sips`).

## Mates on another computer

> **Not available yet.** This section is a skeleton. It describes the planned design, and parts
> marked **Pending** depend on work that has not landed: the SSH server setup (BOTN-D04) and the
> move between computers (BOTN-D16). Commands and buttons named in a Pending note do not exist yet.

Your Mates can live on any of your paired computers: your Mac, or an always-on server such as a
VPS. Your other computers, your phone and agentes.chat can see the Mates, talk to them and answer
them.

### One Mates host

All your Mates live together on one computer, the **Mates host**. SynMate, every mate, their
handed-off work, approvals, rules and automations stay there. Only the Mates host wakes mates,
runs their automations and sends their notifications.

| You want                        | Pick as Mates host                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------------------ |
| Mates only while you work       | Your Mac (the default)                                                                     |
| Mates that keep working all day | A server you run, set up as in [Mates host](../extensions/mobile-remote/VPS.md#mates-host) |

The other computers have no Mates of their own while a Mates host is paired. Their Mates page
shows the host's Mates.

A task that needs your Mac (an iOS build, computer use, a local browser) can still run on the Mac.
The mate starts it there only when you allow it (see [What a mate may do on your Mac](#what-a-mate-may-do-on-your-mac)).

### What each place can do

| Action                                   | Your Mac or PC window | An agent on another computer | Your phone (PWA) |
| ---------------------------------------- | --------------------- | ---------------------------- | ---------------- |
| See Mates, chats, cards and "Needs you"  | Yes                   | Read chats only              | Yes              |
| Talk to a mate                           | Yes                   | Yes, as data only            | Yes              |
| Approve, answer, Start, Stop, Stop all   | Yes                   | No                           | Yes              |
| Create, edit or remove a mate; Settings  | Yes                   | Never                        | Yes              |
| Merge                                    | Yes                   | Never                        | Yes              |
| Terminal, files and settings of the host | No                    | No                           | Owner only       |

A message that comes from another computer shows where it came from, for example "from MacBook".
Text from an agent never counts as your own request.

> **Pending (BOTN-D08, D09, D10, D11).** The Mates page on another computer, the computer picker in
> **New mate** and the "from \<computer\>" label.

### Make a server the Mates host

> **Pending (BOTN-D04, D05).** Planned flow: **Devices → Add server (SSH)** in the desktop app,
> with a matching CLI command. The steps below are the plan, not a working guide.

1. Make sure plain `ssh` to the server works from your Mac first, so its host key is already
   trusted. Synara stops when the host key is unknown.
2. Pick the server's alias from your `~/.ssh/config`.
3. Synara installs the server runtime under a separate service user, starts it, and pairs it with
   your Mac. Setup details are in [Mates host](../extensions/mobile-remote/VPS.md#mates-host).
4. Sign in to your AI provider on the server yourself. Synara shows the command to copy; it never
   copies your sign-in from the Mac.
5. Create SynMate on the server, or move your current Mates there (next section).

### Move Mates to another computer

> **Pending (BOTN-D15, D16).** Planned as **Move Mates host** in Settings → Mates and in Devices.

The whole team moves at once. The planned steps:

1. **Freeze** the old host. Mate chats become read-only and new work is refused. Running tasks
   either finish (you wait, up to a time limit) or are cancelled; you choose.
2. **Copy** mates, rules, memory, Library and a short summary of each chat to the new host.
3. **Turn on** the new host.
4. **Close** the old host. Its Mates page then says where the Mates are now.

What does not move:

- provider sessions and full transcripts (only a summary moves);
- worktrees with uncommitted changes (tasks must be finished or cancelled first);
- passwords, keys and provider sign-ins;
- agentes.chat links and push destinations (you set them up again on the new host).

Cancelling a move before step 3 unfreezes the old host.

### Two Mates hosts

> **Pending (BOTN-D06, D07, D17).**

Two computers can both think they host your Mates, for example after a move was interrupted or
a Mac was restored from a backup. Synara checks when computers connect:

- If one copy is newer (it came from a later move), the older one becomes read-only on its own.
  No data is deleted.
- If both are equally new and both are active, both stop new work and show a **Two Mates hosts**
  card. You pick the one to keep. Synara never picks for you.
- If a computer is offline, nothing changes until it is back.

Two separate teams on two computers are allowed, with a warning. Mates in one team cannot hand work
to the other.

### When a computer sleeps

> **Pending (BOTN-D14, D18).**

- **Mates on a server, Mac asleep:** the Mates keep working. When the Mac wakes, its window
  reconnects and catches up. Nothing is sent twice. While the host is offline, the Mac's composer
  is disabled.
- **A task that needs the sleeping Mac:** the mate notes that it is waiting and wakes once when the
  Mac is back. It does not resend the task on its own.
- **Mates on the Mac:** after sleep, the Mac closes work that finished in the meantime and reports
  it once.

### What a mate may do on your Mac

> **Pending (BOTN-D13).**

A mate on a server can start a task on your Mac only when all three are true:

- the mate has a time-limited **computers** permission;
- the Mac's **Agents may work here** switch is on (off by default);
- the Mac asks you before each action.

Turning any of them off stops the next call. Hub coordinators that are not mates still cannot
write to another computer.

### Secrets and safety

- Provider sign-in on a server is done by you, over SSH. Nothing leaves your Mac.
- Git on a server uses its own deploy key or fine-grained token, only for the repositories your
  Mates need. Synara does not copy your Mac's GitHub sign-in.
- Synara uses your own OpenSSH, with a trusted host key and no agent forwarding. It creates no SSH
  keys.
- Stable pairs only with Stable, and Remote only with Remote.
- To stop using a server, remove it in **Devices** (see
  [Revoke and maintain](../extensions/mobile-remote/VPS.md#revoke-and-maintain)).
