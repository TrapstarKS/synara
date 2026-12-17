import {
  MATE_CARD_ACTIVITY_KIND,
  MateCardKind,
  WS_PEER_ACTOR_HUMAN,
  WsRpcError,
  type ClientOrchestrationCommand,
  type MatesCardActionInput,
  type OrchestrationCommand,
  type OrchestrationThread,
  type ThreadId,
} from "@synara/contracts";
import type { PeerMethodAccess } from "@synara/shared/peerSessionPolicy";
import { Effect, Option, Schema } from "effect";

import {
  isPeerAccountHandoffAllowed,
  stripPeerDispatchCommandPrivileges as limitPeerCommandPayload,
} from "./orchestration/dispatchCommandNormalization";
import type { ProjectionPendingInteractionRepositoryShape } from "./persistence/Services/ProjectionPendingInteractions";
import { CurrentWsPeerActor, CurrentWsSessionRole } from "./wsConnectionSessions";

// The peer policy lives in @synara/shared so the web client hides the controls it denies (DEV-53).
export {
  isPeerHumanOnlyMethod,
  isPeerMaintenanceMethod,
  isPeerMethodAllowed,
  PEER_ORCHESTRATION_METHOD_ACCESS,
  PEER_WS_METHOD_ACCESS,
  type PeerMethodAccess,
} from "@synara/shared/peerSessionPolicy";

/**
 * command.type policy for `peer` sessions on orchestration.dispatchCommand
 * (decision D5). Keyed by every literal of OrchestrationCommand (client and
 * internal), so a new command type fails typecheck until classified. Internal
 * types cannot arrive over the wire; they are listed deny so the record stays
 * exhaustive. Payload limits (no provider options or computer control, no
 * "always allow" approvals) belong to the dispatch filter (DEV-25/DEV-26).
 */
export const PEER_COMMAND_TYPE_ACCESS = {
  "space.create": "deny",
  "space.meta.update": "deny",
  "space.reorder": "deny",
  "space.delete": "deny",
  "space.projects.assign": "deny",
  "project.create": "deny",
  "project.meta.update": "deny",
  "project.delete": "deny",
  "thread.create": "allow",
  "thread.handoff.create": "deny",
  "thread.fork.create": "deny",
  "thread.delete": "allow",
  "thread.archive": "allow",
  "thread.unarchive": "allow",
  // Thread management from a paired computer (owner decision, 2026-12-10): it is another
  // window of the same person. The dispatch filter allows human account switches within
  // Codex or Claude. Paths, branches and cross-provider handoffs stay owner-only.
  "thread.meta.update": "allow",
  "thread.pull-request.link": "deny",
  "thread.pull-request.unlink": "deny",
  "thread.pinned-message.add": "allow",
  "thread.pinned-message.remove": "allow",
  "thread.pinned-message.done.set": "allow",
  "thread.pinned-message.label.set": "allow",
  // The access mode (Approval required / Auto / Full access) is the person's own choice on a
  // thread they can already open and drive from this computer (owner decision, 2026-12-10).
  "thread.runtime-mode.set": "allow",
  "thread.interaction-mode.set": "allow",
  "thread.turn.start": "allow",
  // Resume, the cold-cache choice, edit-and-resend and checkpoint/file undo are the same
  // person's actions on a thread they already drive from this computer (owner decision,
  // 2026-12-10: a paired computer does in a thread everything the owner can, except secret
  // requests and stdio connector approval). The dispatch filter still strips computer-control
  // grants and provider options, and keeps an edit on the thread's own access mode.
  "thread.turn.resume": "allow",
  "thread.claude-cache.respond": "allow",
  "thread.turn.interrupt": "allow",
  // Stop and send-to-background of the owner's subagents and background tasks (owner decision,
  // 2026-12-10). The commands carry only a thread id and a task/tool-use id; the owner's
  // provider runtime performs them.
  "thread.task.stop": "allow",
  "thread.task.background": "allow",
  "thread.approval.respond": "allow",
  "thread.user-input.respond": "allow",
  "thread.async-user-input.dismiss": "allow",
  "thread.checkpoint.revert": "allow",
  "thread.message.edit-and-resend": "allow",
  "thread.activity.append": "deny",
  "thread.session.stop": "allow",
  // Internal-only commands (not in ClientOrchestrationCommand).
  "thread.usage-limit.admit": "deny",
  "thread.usage-limit.source": "deny",
  "thread.usage-limit.schedule": "deny",
  "thread.usage-limit.defer": "deny",
  "thread.usage-limit.started": "deny",
  "thread.usage-limit.finish": "deny",
  "thread.usage-limit.resume": "deny",
  "thread.usage-limit.cancel": "deny",
  "thread.usage-limit.cancel-turn": "deny",
  "thread.claude-cache.compacted": "deny",
  "thread.claude-cache.set": "deny",
  "thread.session.set": "deny",
  "thread.goal.continue": "deny",
  "thread.messages.import": "deny",
  "thread.message.assistant.delta": "deny",
  "thread.message.assistant.complete": "deny",
  "thread.message.user.bind-turn": "deny",
  "thread.message.user.set-turn-boundary": "deny",
  "thread.proposed-plan.upsert": "deny",
  "thread.turn.diff.complete": "deny",
  "thread.revert.complete": "deny",
  "thread.conversation.rollback": "deny",
  "thread.conversation.rollback.complete": "deny",
  "thread.turn.dispatch-queued": "deny",
  "thread.sidechat.activity.record": "deny",
  "thread.sidechat.expire": "deny",
  "thread.pull-request.sync": "deny",
  "thread.remote-handoff.create": "deny",
} as const satisfies Record<OrchestrationCommand["type"], PeerMethodAccess>;

/** Default-deny: true only for the command types D5 allows a `peer` to dispatch. */
export function isPeerCommandTypeAllowed(type: string): boolean {
  return Object.hasOwn(PEER_COMMAND_TYPE_ACCESS, type)
    ? PEER_COMMAND_TYPE_ACCESS[type as keyof typeof PEER_COMMAND_TYPE_ACCESS] === "allow"
    : false;
}

export const PEER_COMMAND_DENIED_MESSAGE = "This command is not available to a paired computer.";

/**
 * dispatchCommand guard (DEV-25): the connection-pinned role decides, never the
 * payload. Only `peer` sessions are narrowed; owner and client pass unchanged.
 */
export function requirePeerCommandTypeAllowed(command: { readonly type: string }) {
  return Effect.gen(function* () {
    if ((yield* CurrentWsSessionRole) === "peer" && !isPeerCommandTypeAllowed(command.type)) {
      return yield* Effect.fail(new WsRpcError({ message: PEER_COMMAND_DENIED_MESSAGE }));
    }
  });
}

export const PEER_WORKSPACE_DENIED_MESSAGE =
  "A paired computer cannot choose the working directory or worktree of a thread.";
export const PEER_ACCEPT_FOR_SESSION_DENIED_MESSAGE =
  "A paired computer cannot approve a request for the whole session.";
export const PEER_STALE_INTERACTION_MESSAGE =
  "This request is no longer current on this computer. Refresh and answer it again.";
export const PEER_HUMAN_ONLY_THREAD_ACTION_MESSAGE =
  "Only a person at the paired computer can edit messages or undo changes in this thread.";
export const PEER_ACCOUNT_HANDOFF_DENIED_MESSAGE =
  "A paired computer only supports manual account switches within Codex or Claude on an idle thread.";

/** Looks up the durable pending-interaction row; the authority on its current lifecycle generation. */
export type PeerPendingInteractionLookup =
  ProjectionPendingInteractionRepositoryShape["getByIdentity"];

const denyPeer = (message: string) => Effect.fail(new WsRpcError({ message }));

/**
 * dispatchCommand payload guard (DEV-27, decision D5), run after the
 * command.type guard. Only `peer` sessions are narrowed; owner and client
 * pass unchanged. Dangerous fields are refused rather than corrected:
 * a workspace path or non-local env mode on thread.create, an
 * `acceptForSession` decision, and an approval or user-input answer whose
 * `lifecycleGeneration` is missing or not the pending row's current one, and an
 * edit-and-resend or checkpoint revert that another computer's agent (not the paired computer's
 * own window, `CurrentWsPeerActor`) sends: both rewrite the person's own thread history.
 * The only correction is `requestedBy: "user"` on thread.turn.interrupt, so a
 * peer cannot pass its interrupt off as agent or system intent. Without a
 * lookup (or when it fails) answers are refused: fail closed.
 */
export function sanitizePeerDispatchCommand<C extends ClientOrchestrationCommand>(
  command: C,
  lookupPendingInteraction: PeerPendingInteractionLookup | undefined,
): Effect.Effect<C, WsRpcError> {
  return Effect.gen(function* () {
    if ((yield* CurrentWsSessionRole) !== "peer") return command;
    const candidate: ClientOrchestrationCommand = command;
    switch (candidate.type) {
      case "thread.meta.update":
        // Reject the whole request. Stripping only the flag would save the target
        // without moving the native session or producing a handoff outcome.
        if (
          (candidate.providerHandoff || candidate.providerHandoffStopsBackgroundTasks) &&
          !isPeerAccountHandoffAllowed(candidate, yield* CurrentWsPeerActor)
        ) {
          return yield* denyPeer(PEER_ACCOUNT_HANDOFF_DENIED_MESSAGE);
        }
        return command;
      case "thread.create": {
        if (
          candidate.workingDirectory != null ||
          candidate.worktreePath != null ||
          candidate.associatedWorktreePath != null ||
          candidate.associatedWorktreeBranch != null ||
          candidate.associatedWorktreeRef != null ||
          (candidate.envMode ?? "local") !== "local"
        ) {
          return yield* denyPeer(PEER_WORKSPACE_DENIED_MESSAGE);
        }
        return command;
      }
      case "thread.turn.interrupt":
        return { ...command, requestedBy: "user" };
      case "thread.async-user-input.dismiss":
      case "thread.message.edit-and-resend":
      case "thread.checkpoint.revert":
        if ((yield* CurrentWsPeerActor) !== WS_PEER_ACTOR_HUMAN) {
          return yield* denyPeer(PEER_HUMAN_ONLY_THREAD_ACTION_MESSAGE);
        }
        return command;
      case "thread.approval.respond":
      case "thread.user-input.respond": {
        if (
          candidate.type === "thread.approval.respond" &&
          candidate.decision === "acceptForSession"
        ) {
          return yield* denyPeer(PEER_ACCEPT_FOR_SESSION_DENIED_MESSAGE);
        }
        const generation = candidate.lifecycleGeneration;
        if (generation === undefined || lookupPendingInteraction === undefined) {
          return yield* denyPeer(PEER_STALE_INTERACTION_MESSAGE);
        }
        const row = yield* lookupPendingInteraction({
          threadId: candidate.threadId,
          interactionKind: candidate.type === "thread.approval.respond" ? "approval" : "userInput",
          requestId: candidate.requestId,
        }).pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(row) || row.value.lifecycleGeneration !== generation) {
          return yield* denyPeer(PEER_STALE_INTERACTION_MESSAGE);
        }
        return command;
      }
      default:
        return command;
    }
  });
}

/**
 * settleTurnDispatch guard (DEV-51). Settlement finds the original send by its command
 * fingerprint, and a peer's send was fingerprinted after the D5 payload limits (no provider
 * or computer-control fields, approval-required runtime mode). A peer settles that same
 * limited command (same attested actor, so the same origin), so a message its computer already
 * accepted resolves as accepted instead of an identity mismatch. Settlement never starts a
 * turn. Owner and client pass unchanged.
 */
export function limitPeerSettleCommand<C extends ClientOrchestrationCommand>(
  command: C,
): Effect.Effect<C, WsRpcError> {
  return Effect.gen(function* () {
    if ((yield* CurrentWsSessionRole) !== "peer") return command;
    yield* requirePeerCommandTypeAllowed(command);
    return limitPeerCommandPayload(command, yield* CurrentWsPeerActor) as C;
  });
}

/**
 * mates.cardAction policy for `peer` sessions per card kind (BOTN-D08). Starting or turning down
 * a delegation is answering the mate, as a chat reply is. Creating mates from a suggestion or
 * proposal, initializing a repository and merging or shipping a pull request are management,
 * `human` until BOTN-D10.
 */
export const PEER_MATE_CARD_KIND_ACCESS = {
  "delegation-start": "allow",
  "mate-suggestions": "human",
  "mate-proposal": "human",
  "git-init": "human",
  // Merging or shipping a pull request publishes outside this computer: owner only.
  "merge-pr": "human",
  "ship-pr": "human",
} as const satisfies Record<MateCardKind, PeerMethodAccess>;

export const PEER_MATE_CARD_DENIED_MESSAGE =
  "Only the owner of this computer can answer this card.";

/** Reads the kind of card `cardId` in thread `threadId`; none when the card is not there. */
export type PeerMateCardKindLookup = (
  threadId: ThreadId,
  cardId: string,
) => Effect.Effect<Option.Option<MateCardKind>, unknown>;

const isMateCardKind = Schema.is(MateCardKind);

/** Card-kind lookup over the thread detail snapshot, the same activities MateService reads. */
export function makePeerMateCardKindLookup(
  getThreadDetailById: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<Pick<OrchestrationThread, "activities">>, unknown>,
): PeerMateCardKindLookup {
  return (threadId, cardId) =>
    getThreadDetailById(threadId).pipe(
      Effect.map((detail) => {
        if (Option.isNone(detail)) return Option.none();
        const activity = detail.value.activities.find(
          (entry) =>
            entry.kind === MATE_CARD_ACTIVITY_KIND &&
            (entry.payload as { id?: unknown } | null)?.id === cardId,
        );
        const kind = (activity?.payload as { kind?: unknown } | null | undefined)?.kind;
        return isMateCardKind(kind) ? Option.some(kind) : Option.none();
      }),
    );
}

/**
 * mates.cardAction guard (BOTN-D08). Only `peer` sessions are narrowed; owner and client pass
 * unchanged. A peer may answer only the card kinds PEER_MATE_CARD_KIND_ACCESS allows. An unknown
 * card, a missing lookup or a failed read is refused: fail closed.
 */
export function requirePeerMateCardActionAllowed(
  input: Pick<MatesCardActionInput, "threadId" | "cardId">,
  lookupCardKind: PeerMateCardKindLookup | undefined,
): Effect.Effect<void, WsRpcError> {
  return Effect.gen(function* () {
    if ((yield* CurrentWsSessionRole) !== "peer") return;
    const kind = lookupCardKind
      ? yield* lookupCardKind(input.threadId, input.cardId).pipe(
          Effect.orElseSucceed(() => Option.none<MateCardKind>()),
        )
      : Option.none<MateCardKind>();
    if (Option.isNone(kind) || PEER_MATE_CARD_KIND_ACCESS[kind.value] !== "allow") {
      return yield* denyPeer(PEER_MATE_CARD_DENIED_MESSAGE);
    }
  });
}
