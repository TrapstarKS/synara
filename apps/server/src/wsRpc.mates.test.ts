import { assert, it } from "@effect/vitest";
import { WS_METHODS } from "@synara/contracts";
import { Effect, Option } from "effect";

import type { MateServiceShape } from "./mates/Services/MateService";
import type { PeerMateCardKindLookup } from "./peerSessionPolicy";
import { type WsSessionRole, CurrentWsSessionRole } from "./wsConnectionSessions";
import { makeMatesRpcHandlers } from "./wsRpc";

type Handlers = ReturnType<typeof makeMatesRpcHandlers>;
type Call = (handlers: Handlers) => Effect.Effect<unknown, unknown, never>;

const fakeMateService = () => {
  const calls: string[] = [];
  const service = new Proxy({} as MateServiceShape, {
    get: (_, method) => (input: unknown) =>
      Effect.sync(() => {
        calls.push(String(method));
        return { method, input };
      }),
  });
  return { calls, service };
};

const asRole =
  (role: WsSessionRole) =>
  <A, E>(effect: Effect.Effect<A, E, never>) =>
    effect.pipe(Effect.provideService(CurrentWsSessionRole, role));

// Every card in these tests is a delegation card, the kind a paired computer may answer (BOTN-D08).
const delegationCards: PeerMateCardKindLookup = () =>
  Effect.succeed(Option.some("delegation-start"));

const threadId = "thread-1" as never;
const mateId = "mate-1" as never;

// Every call is cast once: the handlers take their decoded contract inputs.
const call =
  <K extends keyof Handlers>(method: K, input: unknown): Call =>
  (handlers) =>
    (handlers[method] as (input: unknown) => Effect.Effect<unknown, unknown, never>)(input);

const ownerOnlyCalls: ReadonlyArray<readonly [string, string, Call]> = [
  ["updateSettings", "updateSettings", call(WS_METHODS.matesUpdateSettings, {})],
  ["create", "create", call(WS_METHODS.matesCreate, { name: "Reviewer" })],
  ["update", "update", call(WS_METHODS.matesUpdate, { mateId })],
  ["remove", "remove", call(WS_METHODS.matesRemove, { mateId })],
  ["merge", "merge", call(WS_METHODS.matesMerge, { taskThreadId: threadId })],
  ["updateBranch", "updateBranch", call(WS_METHODS.matesUpdateBranch, { taskThreadId: threadId })],
  ["applyLocal", "applyLocal", call(WS_METHODS.matesApplyLocal, { taskThreadId: threadId })],
  ["addRule", "addRule", call(WS_METHODS.matesAddRule, { threadId })],
  [
    "cardAction create:0",
    "cardAction",
    call(WS_METHODS.matesCardAction, { threadId, cardId: "c", optionId: "create:0" }),
  ],
  [
    "cardAction create:all",
    "cardAction",
    call(WS_METHODS.matesCardAction, { threadId, cardId: "c", optionId: "create:all" }),
  ],
  [
    "cardAction init",
    "cardAction",
    call(WS_METHODS.matesCardAction, { threadId, cardId: "c", optionId: "init" }),
  ],
];

const openCalls: ReadonlyArray<readonly [string, string, Call]> = [
  ["list", "snapshot", call(WS_METHODS.matesList, {})],
  ["ensureMain", "ensureMain", call(WS_METHODS.matesEnsureMain, {})],
  ["stopAll", "stopAll", call(WS_METHODS.matesStopAll, {})],
  ["react", "react", call(WS_METHODS.matesReact, { threadId })],
  ["markRead", "markRead", call(WS_METHODS.matesMarkRead, { mateId })],
  ["cancelDelegation", "cancelDelegation", call(WS_METHODS.matesCancelDelegation, {})],
  ["removeRule", "removeRule", call(WS_METHODS.matesRemoveRule, { mateId })],
  ["suggest", "suggest", call(WS_METHODS.matesSuggest, {})],
  ["mergeProof", "mergeProof", call(WS_METHODS.matesMergeProof, { taskThreadId: threadId })],
  [
    "cardAction dismiss",
    "cardAction",
    call(WS_METHODS.matesCardAction, { threadId, cardId: "c", optionId: "dismiss" }),
  ],
  [
    "cardAction start",
    "cardAction",
    call(WS_METHODS.matesCardAction, { threadId, cardId: "c", optionId: "start" }),
  ],
];

it.effect("client session cannot change mates settings / apply local", () =>
  Effect.gen(function* () {
    for (const role of ["client", "peer"] as const) {
      for (const [label, , run] of ownerOnlyCalls) {
        const { calls, service } = fakeMateService();
        const denied = yield* run(makeMatesRpcHandlers(service)).pipe(asRole(role), Effect.flip);
        assert.include(
          String((denied as Error).message),
          "Owner authorization",
          `${role} ${label}`,
        );
        assert.deepEqual(calls, [], `${role} ${label} must not reach the service`);
      }
    }
  }),
);

it.effect("owner session may manage mates", () =>
  Effect.gen(function* () {
    for (const [label, method, run] of ownerOnlyCalls) {
      const { calls, service } = fakeMateService();
      yield* run(makeMatesRpcHandlers(service)).pipe(asRole("owner"));
      assert.deepEqual(calls, [method], label);
    }
  }),
);

it.effect("client and peer sessions may still read, chat and stop mates", () =>
  Effect.gen(function* () {
    for (const role of ["client", "peer"] as const) {
      for (const [label, method, run] of openCalls) {
        const { calls, service } = fakeMateService();
        yield* run(makeMatesRpcHandlers(service, delegationCards)).pipe(asRole(role));
        assert.deepEqual(calls, [method], `${role} ${label}`);
      }
    }
  }),
);

it.effect("peer sessions may not answer management cards or unknown cards", () =>
  Effect.gen(function* () {
    const lookups: ReadonlyArray<readonly [string, PeerMateCardKindLookup | undefined]> = [
      ["mate-suggestions", () => Effect.succeed(Option.some("mate-suggestions"))],
      ["unknown card", () => Effect.succeed(Option.none())],
      ["no lookup", undefined],
    ];
    for (const [label, lookup] of lookups) {
      const { calls, service } = fakeMateService();
      const denied = yield* call(WS_METHODS.matesCardAction, {
        threadId,
        cardId: "c",
        optionId: "dismiss",
      })(makeMatesRpcHandlers(service, lookup)).pipe(asRole("peer"), Effect.flip);
      assert.include(String((denied as Error).message), "owner of this computer", label);
      assert.deepEqual(calls, [], `${label} must not reach the service`);
    }
  }),
);

it.effect("hosts without Mates refuse every call as unavailable", () =>
  Effect.gen(function* () {
    const failure = yield* call(
      WS_METHODS.matesStopAll,
      {},
    )(makeMatesRpcHandlers(undefined)).pipe(asRole("client"), Effect.flip);
    assert.include(String((failure as Error).message), "Mates");
  }),
);
