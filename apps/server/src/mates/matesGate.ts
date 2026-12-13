// FILE: matesGate.ts
// Purpose: The server's authoritative gate for Mates and Inbox chat recaps.
//          Fork (BOTN-S11, decision D-N1): Mates need Hubs (isServerGroupsEnabled) and the owner's
//          server setting `mates.enabled` (on by default, settings.json `false` turns it off, read at
//          server start),
//          on every flavor, desktop or headless. No Synara Alto, no Account API, no usage
//          telemetry: the Mates gate never reads the shared Pro decision.
//          Inbox chat recaps keep the upstream rule unchanged: Alto everywhere but the Canary and
//          Dev flavors, through the shared Pro decision (proEntitlement.ts).
// Layer: Runtime gate
// Exports: MATES_UNAVAILABLE_MESSAGE, MATES_SUBSCRIPTION_REQUIRED_MESSAGE, isServerMatesEnabled,
//          syncServerMatesSetting, requiresServerAlto, requiresServerAltoForChatRecaps,
//          checkServerAltoAccess, onServerAltoAccessRevoked

import type { ServerSettings } from "@synara/contracts";
import { Effect } from "effect";

import { SERVER_DESKTOP_FLAVOR } from "../betaFeatureGate";
import { isServerGroupsEnabled } from "../projectAgent/groupsBetaGate";
import {
  type ProEntitlementReason,
  currentProEntitlement,
  onProEntitlementChange,
  settledProEntitlement,
} from "../proEntitlementRegistry";
import type { ServerSettingsShape } from "../serverSettings";

export type AltoDecision = ProEntitlementReason | "pending";

export const MATES_UNAVAILABLE_MESSAGE = "Mates aren't available on this host.";
export const MATES_SUBSCRIPTION_REQUIRED_MESSAGE =
  "Mates require an active Synara Alto (Pro) subscription.";

/** The owner's `mates.enabled`, as loaded when the server started. Off until loaded. */
let matesSettingEnabled = false;

/**
 * Mates run on Hubs, so they need the Hubs gate and the owner's `mates.enabled`. Synchronous:
 * MateService, its reactor and the agent gateway read it on every call.
 */
export const isServerMatesEnabled = (): boolean => matesSettingEnabled && isServerGroupsEnabled();

/**
 * Loads `mates.enabled` from the server settings, starting them if no one has yet (start is
 * idempotent). MateService runs it before its background loops read the gate, so a change in
 * settings.json takes effect on the next server start. A settings read that fails leaves Mates
 * off.
 */
export const syncServerMatesSetting = (
  serverSettings: Pick<ServerSettingsShape, "start" | "getSettings">,
): Effect.Effect<boolean> =>
  serverSettings.start.pipe(
    Effect.andThen(serverSettings.getSettings),
    Effect.map((settings: ServerSettings) => settings.mates.enabled),
    Effect.orElseSucceed(() => false),
    Effect.tap((enabled) =>
      Effect.sync(() => {
        matesSettingEnabled = enabled;
      }),
    ),
  );

/**
 * Whether Mates require Synara Alto (Pro) on this host. Never in the fork (D-N1): the callers'
 * Alto branches stay inert, so `checkServerAltoAccess` and the Account API are never reached for
 * Mates.
 */
export const requiresServerAlto = (): boolean => false;

/**
 * The flavors where chat recaps are free. Everything else, "unknown" included, requires Alto: a
 * host opts out only by naming one of these (the dev runner and the scenario harness use the Dev
 * flavor), never by leaving the flavor unset.
 */
const ALTO_FREE_FLAVORS: ReadonlySet<string> = new Set(["canary", "development"]);

/** Whether this host enforces Alto for Inbox chat recaps; fails closed for unknown hosts. */
export const requiresServerAltoForChatRecaps = (): boolean =>
  !ALTO_FREE_FLAVORS.has(SERVER_DESKTOP_FLAVOR);

/** How long a check waits for a billing read already in flight before answering. */
const ALTO_SETTLE_TIMEOUT_MS = 10_000;

/**
 * Whether this host holds Alto right now, as the shared Pro monitor decides. Waits (bounded) for
 * a billing read already in flight, so a status the app just read (a checkout, a cancellation)
 * reaches the very next request; never starts a read itself. With no monitor registered (a test
 * layer, a CLI command) the answer is no. Chat recaps only in the fork.
 */
export async function checkServerAltoDecision(): Promise<AltoDecision> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    settledProEntitlement().then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ALTO_SETTLE_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
  const current = currentProEntitlement();
  return settled || current.pro ? current.reason : "pending";
}

export async function checkServerAltoAccess(): Promise<boolean> {
  return (await checkServerAltoDecision()) === "pro";
}

// Only a verified absence of a plan should invite the user to buy one.
export function altoRefusal(
  requiredMessage: string,
  reason: AltoDecision = currentProEntitlement().reason,
) {
  switch (reason) {
    case "not-subscribed":
      return { code: "subscription-required", message: requiredMessage } as const;
    case "signed-out":
      return { code: "sign-in-required", message: "Sign in to Synara on this computer." } as const;
    case "pending":
      return { code: "billing-pending", message: "Checking access on this computer." } as const;
    default:
      return {
        code: "billing-unavailable",
        message: "This computer could not verify access. Try again shortly.",
      } as const;
  }
}

/**
 * Calls `listener` whenever the shared Pro decision changes and is locked: sign-out, a billing
 * read that finds no subscription, or a confirmation past its paid period and grace. Open chat
 * recap streams use it to end. Returns the unsubscribe.
 */
export function onServerAltoAccessRevoked(listener: () => void): () => void {
  return onProEntitlementChange(() => {
    if (!currentProEntitlement().pro) listener();
  });
}
