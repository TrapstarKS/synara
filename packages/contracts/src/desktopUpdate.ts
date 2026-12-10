// Purpose: Bounds desktop updater commands shared by wsRpc and the owned backend IPC channel.
// Layer: Cross-process contracts; updater policy and execution remain in Electron.
import { Schema } from "effect";

import { boundedTrimmedNonEmptyString, NonNegativeInt } from "./baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance";

const Version = boundedTrimmedNonEmptyString(128);
const Message = Schema.String.check(Schema.isMaxLength(4_096));
const RuntimeArch = Schema.Literals(["arm64", "x64", "other"]);

export const DesktopUpdateWireState = Schema.Struct({
  enabled: Schema.Boolean,
  status: Schema.Literals([
    "disabled",
    "idle",
    "checking",
    "up-to-date",
    "available",
    "downloading",
    "downloaded",
    "error",
  ]),
  currentVersion: Version,
  hostArch: RuntimeArch,
  appArch: RuntimeArch,
  runningUnderArm64Translation: Schema.Boolean,
  availableVersion: Schema.NullOr(Version),
  downloadedVersion: Schema.NullOr(Version),
  downloadPercent: Schema.NullOr(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
  checkedAt: Schema.NullOr(boundedTrimmedNonEmptyString(128)),
  message: Schema.NullOr(Message),
  errorContext: Schema.NullOr(Schema.Literals(["check", "download", "install"])),
  canRetry: Schema.Boolean,
  installFailureCount: NonNegativeInt,
  // "beta" is decode-only: already-installed Synara Beta hosts (retired) still report it.
  flavor: Schema.Literals(["production", "beta", "canary", "cua", "remote"]),
  releaseUrl: Schema.NullOr(boundedTrimmedNonEmptyString(2_048)),
});

export const ServerDesktopUpdateStatus = Schema.Struct({
  supported: Schema.Boolean,
  state: Schema.NullOr(DesktopUpdateWireState),
  busy: Schema.Boolean,
  // Optional so older iOS clients and desktop parents that omit it still decode.
  activeThreadCount: Schema.optional(NonNegativeInt),
  message: Schema.NullOr(Message),
  // Version the boot-time install marker requested but this launch did not reach.
  notAppliedVersion: Schema.optional(Version),
});
export type ServerDesktopUpdateStatus = typeof ServerDesktopUpdateStatus.Type;

export const MaintenanceInventoryProvider = Schema.Struct({
  provider: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  currentVersion: Schema.NullOr(Version),
  latestVersion: Schema.NullOr(Version),
  // True only when Synara can run the provider's own update command for this install.
  oneClick: Schema.Boolean,
  manualReason: Schema.optional(Message),
});
export type MaintenanceInventoryProvider = typeof MaintenanceInventoryProvider.Type;

// One machine's row in the fleet update dialog. Keys marked optional may be
// absent on older servers; later additions must stay optional too.
export const MaintenanceInventory = Schema.Struct({
  flavor: DesktopUpdateWireState.fields.flavor,
  appVersion: Version,
  platform: Schema.Literals(["darwin", "win32", "linux"]),
  updateCapability: Schema.Literals(["desktop-ipc", "manual", "none"]),
  unsupportedReason: Schema.optional(Message),
  desktopUpdate: Schema.NullOr(DesktopUpdateWireState),
  activeThreadCount: NonNegativeInt,
  continuesThreads: Schema.optional(Schema.Boolean),
  notAppliedVersion: Schema.optional(Version),
  providers: Schema.Array(MaintenanceInventoryProvider),
  updating: Schema.Boolean,
});
export type MaintenanceInventory = typeof MaintenanceInventory.Type;

// Host-side refusals; WsRpcError.code carries one so a fleet caller can skip the row.
export const DesktopUpdateRefusal = Schema.Literals([
  "flavor_mismatch",
  "not_newer",
  "already_updating",
  // interruptRunning: the resume record was not written in time, so nothing was installed.
  "resume_prepare_failed",
]);
export type DesktopUpdateRefusal = typeof DesktopUpdateRefusal.Type;

export const ServerDesktopUpdateInput = Schema.Struct({
  // prepare = check, then download when available; never restarts or issues a restartToken.
  action: Schema.Literals(["check", "download", "prepare", "install"]),
  // Sent by remote callers; the host refuses when it differs from its own flavor.
  callerFlavor: Schema.optional(DesktopUpdateWireState.fields.flavor),
  confirmRestart: Schema.optional(Schema.Literal(true)),
  expectedVersion: Schema.optional(Version),
  // A second request bearing this one-use token acknowledges receipt of the first response.
  restartToken: Schema.optional(boundedTrimmedNonEmptyString(128)),
  // install only: when busy, record running chats for resume and interrupt them instead of refusing.
  interruptRunning: Schema.optional(Schema.Literal(true)),
});
export type ServerDesktopUpdateInput = typeof ServerDesktopUpdateInput.Type;

export const ServerDesktopUpdateResult = Schema.Struct({
  accepted: Schema.Boolean,
  status: ServerDesktopUpdateStatus,
  restartToken: Schema.optional(boundedTrimmedNonEmptyString(128)),
  refusal: Schema.optional(DesktopUpdateRefusal),
  // interruptRunning installs: whether running work was interrupted, and how many chats will resume.
  interrupted: Schema.optional(Schema.Boolean),
  resumable: Schema.optional(NonNegativeInt),
});
export type ServerDesktopUpdateResult = typeof ServerDesktopUpdateResult.Type;

export const DesktopUpdateIpcRequest = Schema.Struct({
  type: Schema.Literal("synara:desktop-update:request"),
  id: boundedTrimmedNonEmptyString(128),
  authority: boundedTrimmedNonEmptyString(256),
  action: Schema.Literals(["status", "check", "download", "prepare", "install"]),
  expectedVersion: Schema.optional(Version),
  restartToken: Schema.optional(boundedTrimmedNonEmptyString(128)),
});
export type DesktopUpdateIpcRequest = typeof DesktopUpdateIpcRequest.Type;

export const DesktopUpdateIpcResponse = Schema.Struct({
  type: Schema.Literal("synara:desktop-update:response"),
  id: boundedTrimmedNonEmptyString(128),
  result: ServerDesktopUpdateResult,
});
