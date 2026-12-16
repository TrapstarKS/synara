import type { EnvironmentId, Mate } from "@synara/contracts";

import { appHistory } from "~/appNavigation";
import { parsePeerThreadRoutePath, peerThreadRoutePath } from "~/lib/peers/peerSidebar";
import type { WorkspaceMateSummary } from "~/lib/hosts/workspaceFrame";
import { openWorkspacePath } from "~/lib/hosts/workspaceCommands";
import type { WorkspaceSession } from "~/lib/hosts/workspaceSessions";

import { matesPageSearch } from "./matesNotifications.logic";
import { isMatesPagePath, mateNeedsYou, orderedMates } from "./matesState.logic";

export function remoteSelection(pathname: string, searchStr: string) {
  if (pathname !== "/remote") {
    const peer = parsePeerThreadRoutePath(pathname);
    return peer && new URLSearchParams(searchStr).get("surface") === "mates" ? peer : null;
  }
  const params = new URLSearchParams(searchStr);
  const environmentId = params.get("environment");
  const path = params.get("path") ?? "";
  if (!environmentId || !isMatesPagePath(path.split("?")[0] ?? "")) return null;
  const query = path.split("?")[1] ?? "";
  return { environmentId, mateId: new URLSearchParams(query).get("mate") };
}

export function remoteMatePath(mate: Pick<Mate, "id" | "kind">): string {
  const search = matesPageSearch(mate);
  return search.mate ? `/mates?mate=${encodeURIComponent(search.mate)}` : "/mates";
}

export type MateComputer =
  | WorkspaceSession
  | {
      readonly peerEnvironmentId: EnvironmentId;
      readonly host: { readonly hostId: string; readonly hostName: string };
      readonly summary: { readonly mates: readonly WorkspaceMateSummary[] };
    };

export type SidebarMateEntry =
  | { readonly where: "here"; readonly mate: Mate }
  | {
      readonly where: "remote";
      readonly mate: WorkspaceMateSummary;
      readonly session: MateComputer;
      readonly host: string;
    };

type RemoteMateEntry = Extract<SidebarMateEntry, { readonly where: "remote" }>;

export type MatesComputerScope = "all" | "here" | `computer:${string}`;

// The same computer gets a different host id when a workspace takes over from the companion.
function computerScope(session: MateComputer): `computer:${string}` {
  const id =
    "peerEnvironmentId" in session
      ? session.peerEnvironmentId
      : session.host.executionScope.environmentId;
  return `computer:${id}`;
}

/** A connected computer that publishes mates: one option of the sidebar's computer filter. */
export interface SidebarMateComputer {
  readonly scope: `computer:${string}`;
  readonly hostId: string;
  readonly host: string;
  /** One of its mates waits on the user. */
  readonly needsYou: boolean;
}

export interface SidebarMateLayout {
  /** Empty with no other computer's mates to list: the sidebar then shows no filter. */
  readonly computers: readonly SidebarMateComputer[];
  /** The scope in force: the asked one, or this computer once its computer is gone. */
  readonly scope: MatesComputerScope;
  /** One of this computer's mates waits on the user. */
  readonly hereNeedsYou: boolean;
  readonly tiles: readonly SidebarMateEntry[];
  readonly needsYou: readonly SidebarMateEntry[];
  readonly rest: readonly SidebarMateEntry[];
  readonly alone: boolean;
  /** The entries on screen, top to bottom: Cmd-1..9 follow it. */
  readonly order: readonly SidebarMateEntry[];
}

/** A connected computer's mates, in the sidebar's order: its SynMate, pinned, the rest. */
function remoteEntries(session: MateComputer): RemoteMateEntry[] {
  const { main, pinned, others } = orderedMates(session.summary?.mates ?? []);
  return [...(main ? [main] : []), ...pinned, ...others].map((mate) => ({
    where: "remote",
    mate,
    session,
    host: session.host.hostName,
  }));
}

const isRow = (entry: SidebarMateEntry) => entry.mate.kind !== "main" && !entry.mate.pinned;

function localEntries(mates: readonly Mate[]): SidebarMateEntry[] {
  const { main, pinned, others } = orderedMates(mates);
  return [...(main ? [main] : []), ...pinned, ...others].map((mate) => ({ where: "here", mate }));
}

export function sidebarMateLayout(
  mates: readonly Mate[],
  sessions: readonly MateComputer[],
  view: { readonly scope: MatesComputerScope } = { scope: "all" },
): SidebarMateLayout {
  const remotes = sessions
    .map((session) => ({ session, entries: remoteEntries(session) }))
    .filter((remote) => remote.entries.length > 0);
  const computers = remotes.map(
    ({ session, entries }): SidebarMateComputer => ({
      scope: computerScope(session),
      hostId: session.host.hostId,
      host: session.host.hostName,
      needsYou: entries.some((entry) => mateNeedsYou(entry.mate)),
    }),
  );
  const listed = remotes.find(({ session }) => computerScope(session) === view.scope);
  const combined = view.scope === "all" && computers.length > 0;
  const entries =
    listed?.entries ??
    (combined
      ? [...localEntries(mates), ...remotes.flatMap(({ entries }) => entries)]
      : localEntries(mates));
  const tiles = entries.filter((entry) => !isRow(entry));
  const rows = entries.filter(isRow);
  const needsYou = rows.filter((entry) => mateNeedsYou(entry.mate));
  const rest = rows.filter((entry) => !mateNeedsYou(entry.mate));
  return {
    computers,
    scope: listed || combined ? view.scope : "here",
    hereNeedsYou: mates.some(mateNeedsYou),
    tiles,
    needsYou,
    rest,
    alone: !combined && entries.length > 0 && entries.every((entry) => entry.mate.kind === "main"),
    order: [...tiles, ...needsYou, ...rest],
  };
}

/** Every computer's mates, this computer's first: what Cmd-K searches. */
export function everySidebarMate(
  mates: readonly Mate[],
  sessions: readonly MateComputer[],
): SidebarMateEntry[] {
  return [...localEntries(mates), ...sessions.flatMap(remoteEntries)];
}

export function isRemoteSelected(
  entry: RemoteMateEntry,
  selection: ReturnType<typeof remoteSelection>,
): boolean {
  if (!selection || computerScope(entry.session) !== `computer:${selection.environmentId}`)
    return false;
  if ("threadId" in selection) return selection.threadId === entry.mate.threadId;
  return selection.mateId === null
    ? entry.mate.kind === "main"
    : selection.mateId === entry.mate.id;
}

export function openRemoteMate(entry: RemoteMateEntry): void {
  if ("peerEnvironmentId" in entry.session) {
    appHistory.push(
      `${peerThreadRoutePath(entry.session.peerEnvironmentId, entry.mate.threadId)}?surface=mates`,
    );
    return;
  }
  openWorkspacePath(entry.session, remoteMatePath(entry.mate));
}
