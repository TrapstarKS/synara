import {
  type ClientOrchestrationCommand,
  type MessageDispatchOrigin,
  type OrchestrationCommand,
  type ProjectId,
  WS_PEER_ACTOR_AGENT,
  WS_PEER_ACTOR_HUMAN,
  type WsPeerActor,
} from "@synara/contracts";
import { isWorkspaceRootWithin, workspaceRootsEqual } from "@synara/shared/threadWorkspace";
import type { FileSystem, Path } from "effect";
import { Effect, Schedule } from "effect";

import { createAttachmentId } from "../attachmentStore";
import { pickGroupWorkspaceSlot, slugifyGroupTitle } from "../groupWorkspaceScaffold";

/**
 * A remote device cannot grant computer access (the dispatch handler refuses its
 * computer-enabling commands). Its Resume still resends, just without the
 * consent that would restore a resent message's computer access.
 */
export function withoutRemoteResumeComputerGrant(
  command: ClientOrchestrationCommand,
  principalOwnerId: string,
): ClientOrchestrationCommand {
  if (
    command.type !== "thread.turn.resume" ||
    command.computerControlGeneration === undefined ||
    !principalOwnerId.startsWith("remote-device:")
  ) {
    return command;
  }
  const { computerControlGeneration: _grant, ...withoutGrant } = command;
  return withoutGrant;
}

/** The thread.meta.update fields a peer may set (see stripPeerDispatchCommandPrivileges). */
const PEER_META_UPDATE_FIELDS: ReadonlySet<string> = new Set([
  "type",
  "commandId",
  "threadId",
  "title",
  "expectedTitleSequence",
  "modelSelection",
  "expectedModelSelection",
  "isPinned",
  "isSettled",
  "isAutoArchiveDisabled",
  "trapFastMode",
  "orchestraWorker",
  "snoozedUntil",
  "expectedSnoozedUntil",
  "pinnedMessages",
  "notes",
  "goal",
  "goalStartBehavior",
  "goalPaused",
  "goalAchieved",
]);

const PEER_STRIPPED_COMMAND_FIELDS = [
  "providerOptions",
  "enableComputerControl",
  "computerControlMode",
  "computerControlGeneration",
] as const;

// Only a person can request a native account switch. The decider checks the source
// against the thread inside the serialized command, before any selection is changed.
export function isPeerAccountHandoffAllowed(
  command: Extract<ClientOrchestrationCommand, { type: "thread.meta.update" }>,
  actor: WsPeerActor,
): boolean {
  const source = command.expectedModelSelection;
  const target = command.modelSelection;
  return (
    actor === WS_PEER_ACTOR_HUMAN &&
    command.providerHandoff === true &&
    command.providerHandoffStopsBackgroundTasks !== true &&
    (source?.provider === "codex" || source?.provider === "claudeAgent") &&
    target?.provider === source.provider &&
    (target.instanceId ?? target.provider) !== (source.instanceId ?? source.provider)
  );
}

/**
 * Payload limits for a `peer` session (a paired computer's bridge), decision D5.
 * `providerOptions` can override the runtime mode (Claude `permissionMode`) and
 * change the local provider process (`binaryPath`, environment). So a peer never sends
 * provider options or computer-control grants, and a turn it starts takes the thread's own
 * access mode, which the person sets with `thread.runtime-mode.set` or at creation.
 * Owner sessions never reach this.
 *
 * A peer's thread.turn.start is recorded by who drove the peer session (BOTN-D09). The bridge
 * relays a person's composer and another computer's agent tools alike, and the client command
 * carries no origin, so the origin comes from the actor the paired computer's desktop attested
 * on the connection (`CurrentWsPeerActor`, fixed at upgrade, never from the command):
 *  - `agent` (the default, also for an absent or forged attestation): `dispatchOrigin: "agent"`,
 *    so the message never counts as the owner's own words (a mate's `humanRooted`, a Hub's
 *    human provenance, queue/steer and notification handling of an agent brief);
 *  - `human` (the computer's own window): the origin is left absent, exactly what a message typed
 *    on this computer carries, so the decider records it as `user`. A smuggled origin is dropped.
 * Dispatch and settlement both pass here with the same actor, so a peer's send and its settlement
 * keep the same fingerprint.
 */
export function stripPeerDispatchCommandPrivileges(
  command: ClientOrchestrationCommand,
  actor: WsPeerActor = WS_PEER_ACTOR_AGENT,
): ClientOrchestrationCommand {
  const sanitized: Record<string, unknown> = { ...command };
  for (const field of PEER_STRIPPED_COMMAND_FIELDS) {
    delete sanitized[field];
  }
  // A new thread keeps the access mode its person chose (owner decision, 2026-12-10: a paired
  // computer sets a thread's access mode like the owning computer does). A turn never carries
  // its own: it runs in the thread's current mode (`keepPeerTurnRuntimeMode`), and
  // approval-required is only the fail-closed value when that thread cannot be read.
  // An edit-and-resend starts a turn too, so it follows the same rule.
  if (command.type === "thread.turn.start" || command.type === "thread.message.edit-and-resend") {
    sanitized.runtimeMode = "approval-required";
  }
  if (command.type === "thread.meta.update") {
    // Paths, branches, worktrees, parent/subagent links, handoff provenance and
    // pull-request records stay with the owner.
    for (const field of Object.keys(sanitized)) {
      if (field === "providerHandoff" && isPeerAccountHandoffAllowed(command, actor)) continue;
      if (!PEER_META_UPDATE_FIELDS.has(field)) delete sanitized[field];
    }
  }
  if (command.type === "thread.turn.start") {
    // Server-only field (absent from the client schema): it survives normalization, so it is
    // always decided here, never read from the command.
    if (actor === WS_PEER_ACTOR_HUMAN) delete sanitized.dispatchOrigin;
    else sanitized.dispatchOrigin = "agent" satisfies MessageDispatchOrigin;
  }
  return sanitized as ClientOrchestrationCommand;
}

export interface DispatchCommandNormalizerResult<E> {
  readonly command: OrchestrationCommand;
  /**
   * Deferred workspace-root scaffolding decided during normalization but NOT yet executed.
   * Callers must run this only after the normalized command has been successfully accepted
   * by the orchestration decider (e.g. after `orchestrationEngine.dispatch` resolves), so a
   * rejected dispatch (for example a cross-kind workspace-root ownership conflict) never
   * mutates the filesystem.
   */
  readonly prepareWorkspaceRoot: Effect.Effect<void, E> | null;
}

export interface DispatchCommandNormalizerOptions<E> {
  readonly attachmentsDir: string;
  readonly chatWorkspaceRoot?: string;
  readonly studioWorkspaceRoot?: string;
  readonly groupsWorkspaceRoot?: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly canonicalizeProjectWorkspaceRoot: (
    workspaceRoot: string,
    options?: { readonly createIfMissing?: boolean },
  ) => Effect.Effect<string, E>;
  /**
   * Workspace roots already claimed by live group projects. Used to keep the
   * derived group folder unique across renames and same-title creates.
   */
  readonly listGroupWorkspaceRoots?: () => Effect.Effect<
    ReadonlyArray<{ readonly projectId: ProjectId; readonly workspaceRoot: string }>,
    E
  >;
  readonly prepareChatWorkspaceRoot?: (workspaceRoot: string) => Effect.Effect<void, E>;
  readonly prepareStudioWorkspaceRoot?: (workspaceRoot: string) => Effect.Effect<void, E>;
  readonly prepareGroupWorkspaceRoot?: (workspaceRoot: string) => Effect.Effect<void, E>;
}

// Deferred workspace-root scaffolding (mkdir of managed subdirectories like Inbox/Outbox/
// work/outputs) can transiently fail on a flaky filesystem even though the underlying
// operation is safe to retry (it's idempotent recursive directory creation). Since this runs
// AFTER the orchestration decider has already accepted the dispatch (see wsRpc), a single
// transient failure here would otherwise permanently strand the project row without its
// managed subdirectories — Studio self-heals via studio.listThreadOutputs, but per-thread CHAT
// workspace roots have no other re-run site. Retry a bounded number of times with a short
// backoff before letting the failure surface to the caller.
const WORKSPACE_ROOT_PREPARE_RETRY_SCHEDULE = Schedule.exponential("100 millis").pipe(
  Schedule.take(2),
);

export function makeDispatchCommandNormalizer<E>(options: DispatchCommandNormalizerOptions<E>) {
  // Group folders are derived from the title alone, so same-slug titles (or
  // titles that collapse to the same slug) must not share one folder. Reserve
  // the first free slug against both the live group read-model rows (excluding
  // the command's own project on meta.update) and the directories already on
  // disk under groupsWorkspaceRoot.
  const resolveGroupWorkspaceRoot = (input: {
    readonly kind: string | undefined;
    readonly title: string | undefined;
    readonly workspaceRoot: string;
    readonly excludeProjectId?: ProjectId | undefined;
  }): Effect.Effect<string, E> => {
    const { kind, title, workspaceRoot, excludeProjectId } = input;
    if (kind !== "group" || !options.groupsWorkspaceRoot) {
      return Effect.succeed(workspaceRoot);
    }
    const groupsWorkspaceRoot = options.groupsWorkspaceRoot;
    const baseSlug = slugifyGroupTitle(title?.trim() || workspaceRoot);
    return Effect.gen(function* () {
      const takenRoots: string[] = [];
      let ownRoot: string | null = null;
      if (options.listGroupWorkspaceRoots) {
        const groupRoots = yield* options.listGroupWorkspaceRoots();
        for (const row of groupRoots) {
          if (excludeProjectId !== undefined && row.projectId === excludeProjectId) {
            // The project's own folder must not push itself to a -2 suffix
            // when meta.update re-derives the root.
            ownRoot = row.workspaceRoot;
            continue;
          }
          takenRoots.push(row.workspaceRoot);
        }
      }
      const ownDirName = ownRoot === null ? null : options.path.basename(ownRoot).toLowerCase();
      const directoryNames: ReadonlyArray<string> =
        typeof options.fileSystem.readDirectory === "function"
          ? yield* options.fileSystem
              .readDirectory(groupsWorkspaceRoot)
              .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<string>)))
          : [];
      const takenDirNames = new Set(
        directoryNames.map((name) => name.toLowerCase()).filter((name) => name !== ownDirName),
      );
      return pickGroupWorkspaceSlot({
        groupsWorkspaceRoot,
        baseSlug,
        takenRoots,
        takenDirNames,
        join: options.path.join,
      }).workspaceRoot;
    });
  };

  // Shared "should we scaffold this managed workspace root's subdirectories" guard for both
  // container kinds. The two kinds intentionally differ in exactly one respect
  // (`prepareWhenEqualToRoot`):
  //   - chat: per-thread project workspace roots always live strictly WITHIN chatWorkspaceRoot
  //     (see buildChatWorkspaceFolderPath in chatFirstSend.ts); the shared chatWorkspaceRoot
  //     itself is never used directly as a project's root, so exact equality must be excluded
  //     to avoid ever scaffolding "work"/"outputs" straight into the shared parent directory.
  //   - studio: the legacy Studio container's workspace root IS exactly
  //     studioWorkspaceRoot, so exact equality must trigger prepare.
  //   - group: each group lives in its own subfolder under groupsWorkspaceRoot, never at the
  //     Groups parent itself, so exact equality must be excluded like chat.
  const maybePrepareWorkspaceRoot = (input: {
    readonly kind: "chat" | "studio" | "group";
    readonly command: Extract<
      ClientOrchestrationCommand,
      { type: "project.create" | "project.meta.update" }
    >;
    readonly workspaceRoot: string;
    readonly configuredWorkspaceRoot: string | undefined;
    readonly prepare: ((workspaceRoot: string) => Effect.Effect<void, E>) | undefined;
    readonly prepareWhenEqualToRoot: boolean;
  }) => {
    const {
      kind,
      command,
      workspaceRoot,
      configuredWorkspaceRoot,
      prepare,
      prepareWhenEqualToRoot,
    } = input;
    if (
      command.kind !== kind ||
      command.createWorkspaceRootIfMissing !== true ||
      !configuredWorkspaceRoot ||
      !prepare
    ) {
      return Effect.void;
    }
    const isWithin = isWorkspaceRootWithin(workspaceRoot, configuredWorkspaceRoot);
    const isEqual = workspaceRootsEqual(workspaceRoot, configuredWorkspaceRoot);
    const shouldPrepare = prepareWhenEqualToRoot ? isWithin || isEqual : isWithin && !isEqual;
    if (!shouldPrepare) {
      return Effect.void;
    }
    return prepare(workspaceRoot).pipe(Effect.retry(WORKSPACE_ROOT_PREPARE_RETRY_SCHEDULE));
  };
  const maybePrepareChatWorkspaceRoot = (
    command: Extract<
      ClientOrchestrationCommand,
      { type: "project.create" | "project.meta.update" }
    >,
    workspaceRoot: string,
  ) =>
    maybePrepareWorkspaceRoot({
      kind: "chat",
      command,
      workspaceRoot,
      configuredWorkspaceRoot: options.chatWorkspaceRoot,
      prepare: options.prepareChatWorkspaceRoot,
      prepareWhenEqualToRoot: false,
    });
  const maybePrepareStudioWorkspaceRoot = (
    command: Extract<
      ClientOrchestrationCommand,
      { type: "project.create" | "project.meta.update" }
    >,
    workspaceRoot: string,
  ) =>
    maybePrepareWorkspaceRoot({
      kind: "studio",
      command,
      workspaceRoot,
      configuredWorkspaceRoot: options.studioWorkspaceRoot,
      prepare: options.prepareStudioWorkspaceRoot,
      prepareWhenEqualToRoot: true,
    });
  const maybePrepareGroupWorkspaceRoot = (
    command: Extract<
      ClientOrchestrationCommand,
      { type: "project.create" | "project.meta.update" }
    >,
    workspaceRoot: string,
  ) =>
    maybePrepareWorkspaceRoot({
      kind: "group",
      command,
      workspaceRoot,
      configuredWorkspaceRoot: options.groupsWorkspaceRoot,
      prepare: options.prepareGroupWorkspaceRoot,
      prepareWhenEqualToRoot: false,
    });

  // Combines the chat + studio scaffolding decisions into a single deferred effect. The
  // decision logic (kinds, prepareWhenEqualToRoot, isWorkspaceRootWithin/workspaceRootsEqual)
  // is evaluated eagerly here (it's pure and side-effect-free), but the resulting `prepare`
  // effect is only *constructed*, never run, until the caller explicitly executes it.
  const deferredPrepareWorkspaceRoot = (
    command: Extract<
      ClientOrchestrationCommand,
      { type: "project.create" | "project.meta.update" }
    >,
    workspaceRoot: string,
  ): Effect.Effect<void, E> =>
    Effect.all(
      [
        maybePrepareChatWorkspaceRoot(command, workspaceRoot),
        maybePrepareStudioWorkspaceRoot(command, workspaceRoot),
        maybePrepareGroupWorkspaceRoot(command, workspaceRoot),
      ],
      { discard: true },
    );

  // Extra folders of a multi-folder project must already exist (only the primary folder may
  // be created from a hand-typed path) and are stored canonical.
  const canonicalizeAdditionalFolders = (folders: ReadonlyArray<string> | undefined) =>
    folders === undefined
      ? Effect.succeed(undefined)
      : Effect.forEach(folders, (folder) => options.canonicalizeProjectWorkspaceRoot(folder), {
          concurrency: 1,
        });

  return Effect.fnUntraced(function* (input: { readonly command: ClientOrchestrationCommand }) {
    if (input.command.type === "project.create") {
      // Known trade-off: canonicalization may create the (empty) root directory before the
      // decider validates ownership — realpath-based canonicalization needs the directory to
      // exist, and comparing lexical paths instead would mis-handle symlinked roots. A rejected
      // command can therefore leave an empty directory behind, but never scaffolding: the
      // subdirectory prepare is deferred until the dispatch is accepted (see wsRpc).
      const requestedWorkspaceRoot = yield* resolveGroupWorkspaceRoot({
        kind: input.command.kind,
        title: input.command.title,
        workspaceRoot: input.command.workspaceRoot,
      });
      const workspaceRoot = yield* options.canonicalizeProjectWorkspaceRoot(
        requestedWorkspaceRoot,
        {
          createIfMissing: input.command.createWorkspaceRootIfMissing === true,
        },
      );
      const additionalFolders = yield* canonicalizeAdditionalFolders(
        input.command.additionalFolders,
      );
      const command = {
        ...input.command,
        workspaceRoot,
        ...(additionalFolders !== undefined ? { additionalFolders } : {}),
        createWorkspaceRootIfMissing: input.command.createWorkspaceRootIfMissing === true,
      } satisfies OrchestrationCommand;
      return {
        command,
        prepareWorkspaceRoot: deferredPrepareWorkspaceRoot(input.command, workspaceRoot),
      };
    }

    if (
      input.command.type === "project.meta.update" &&
      (input.command.workspaceRoot !== undefined || input.command.additionalFolders !== undefined)
    ) {
      const additionalFolders = yield* canonicalizeAdditionalFolders(
        input.command.additionalFolders,
      );
      if (input.command.workspaceRoot === undefined) {
        return {
          command: {
            ...input.command,
            ...(additionalFolders !== undefined ? { additionalFolders } : {}),
          } satisfies OrchestrationCommand,
          prepareWorkspaceRoot: null,
        };
      }
      const requestedWorkspaceRoot = yield* resolveGroupWorkspaceRoot({
        kind: input.command.kind,
        title: input.command.title,
        workspaceRoot: input.command.workspaceRoot,
        excludeProjectId: input.command.projectId,
      });
      const workspaceRoot = yield* options.canonicalizeProjectWorkspaceRoot(
        requestedWorkspaceRoot,
        {
          createIfMissing: input.command.createWorkspaceRootIfMissing === true,
        },
      );
      const command = {
        ...input.command,
        workspaceRoot,
        ...(additionalFolders !== undefined ? { additionalFolders } : {}),
        createWorkspaceRootIfMissing: input.command.createWorkspaceRootIfMissing === true,
      } satisfies OrchestrationCommand;
      return {
        command,
        prepareWorkspaceRoot: deferredPrepareWorkspaceRoot(input.command, workspaceRoot),
      };
    }

    if (input.command.type !== "thread.turn.start") {
      return {
        command: input.command as OrchestrationCommand,
        prepareWorkspaceRoot: null,
      };
    }
    const turnStartCommand = input.command;

    const normalizedAttachments = yield* Effect.forEach(
      turnStartCommand.message.attachments,
      (attachment) =>
        Effect.gen(function* () {
          if (attachment.type === "assistant-selection") {
            const attachmentId = createAttachmentId(turnStartCommand.threadId);
            if (!attachmentId) {
              return yield* Effect.fail(new Error("Failed to create a safe attachment id."));
            }

            return {
              type: "assistant-selection" as const,
              id: attachmentId,
              assistantMessageId: attachment.assistantMessageId,
              text: attachment.text,
            };
          }

          // Binary attachment metadata is resolved from the durable managed
          // attachment ledger by OrchestrationEngine immediately before its
          // atomic event/receipt claim. Client metadata is never authoritative.
          return attachment;
        }),
      { concurrency: 1 },
    );

    return {
      command: {
        ...turnStartCommand,
        message: {
          ...turnStartCommand.message,
          attachments: normalizedAttachments,
        },
      } satisfies OrchestrationCommand,
      prepareWorkspaceRoot: null,
    };
  });
}
