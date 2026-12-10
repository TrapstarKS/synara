// Purpose: Gives only the currently owned backend a narrow updater control channel.
// Layer: Desktop lifecycle; installation continues through main.ts's verified updater.
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";

import {
  DesktopUpdateIpcRequest,
  type DesktopUpdateRefusal,
  type DesktopUpdateState,
  type ServerDesktopUpdateResult,
} from "@synara/contracts";
import { Schema } from "effect";

import { hasEmbeddedUpdateSigningPublicKey } from "./electronUpdaterSecurity";
import { planRemoteUpdateStep, type RemoteUpdateProgress } from "./remoteUpdateFlow";
import { isUpdateVersionAllowedForFlavor, isUpdateVersionNewer } from "./updateState";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export const DESKTOP_UPDATE_IPC_ENV = "SYNARA_DESKTOP_UPDATE_IPC";

export function supportsDesktopUpdateControl(
  isPackaged: boolean,
  platform: NodeJS.Platform,
  updateSigningPublicKey = "",
): boolean {
  if (!isPackaged) return false;
  if (platform === "darwin") return true;
  // Unsigned NSIS installers are only trusted through the embedded ed25519 key (D-108).
  return platform === "win32" && hasEmbeddedUpdateSigningPublicKey(updateSigningPublicKey);
}

// The token acknowledges a delivered prepare response; it is never an installer URL or version selector.
export function attachDesktopUpdateControl(
  child: ChildProcess,
  input: {
    readonly isPackaged: boolean;
    readonly platform: NodeJS.Platform;
    readonly updateSigningPublicKey?: string;
    readonly isCurrentChild: () => boolean;
    readonly supported: () => boolean;
    readonly getState: () => DesktopUpdateState;
    readonly getInstallBlockedReason: () => string | null;
    readonly getNotAppliedVersion?: () => string | null;
    readonly check: () => Promise<void>;
    readonly download: () => Promise<unknown>;
    readonly install: () => Promise<unknown>;
  },
): void {
  let ticket: {
    readonly token: string;
    readonly authority: string;
    readonly version: string;
    readonly expiresAt: number;
  } | null = null;
  let committed = false;
  // Runs check/download steps until the pure plan stops; the canonical updater publishes failures.
  const prepare = async (): Promise<void> => {
    const progress: Mutable<RemoteUpdateProgress> = { checks: 0, downloads: 0, ownCheckedAt: null };
    for (;;) {
      const step = planRemoteUpdateStep(input.getState(), {
        goal: "prepare",
        notAppliedVersion: input.getNotAppliedVersion?.(),
        progress,
      });
      if (step.type === "check") {
        const before = input.getState().checkedAt;
        await input.check().catch(() => {});
        const after = input.getState();
        const settled = after.checkedAt !== before && after.status !== "checking";
        progress.checks += 1;
        progress.ownCheckedAt = settled ? after.checkedAt : null;
      } else if (step.type === "download") {
        progress.downloads += 1;
        await input.download().catch(() => {});
      } else {
        return;
      }
    }
  };
  const supported = () =>
    supportsDesktopUpdateControl(input.isPackaged, input.platform, input.updateSigningPublicKey) &&
    input.supported();

  const status = (message: string | null = null): ServerDesktopUpdateResult["status"] => {
    const notAppliedVersion = input.getNotAppliedVersion?.() ?? null;
    return {
      supported: supported(),
      state: supported() ? input.getState() : null,
      busy: committed || input.getInstallBlockedReason() !== null,
      message: message ?? input.getInstallBlockedReason(),
      ...(notAppliedVersion ? { notAppliedVersion } : {}),
    };
  };
  const send = (
    id: string,
    result: ServerDesktopUpdateResult,
    afterSend?: (delivered: boolean) => void,
  ): void => {
    if (!input.isCurrentChild() || !child.connected) {
      afterSend?.(false);
      return;
    }
    try {
      child.send({ type: "synara:desktop-update:response", id, result }, (error) => {
        afterSend?.(!error && input.isCurrentChild());
      });
    } catch {
      // A retiring child cannot cause installation or revive a backend generation.
      afterSend?.(false);
    }
  };
  const onMessage = (raw: unknown): void => {
    if (!input.isCurrentChild() || !Schema.is(DesktopUpdateIpcRequest)(raw)) return;
    const request = raw;
    const refuse = (message: string, refusal?: DesktopUpdateRefusal) =>
      send(request.id, {
        accepted: false,
        status: status(message),
        ...(refusal ? { refusal } : {}),
      });
    if (!supported()) {
      refuse(
        "Updates from iOS require the packaged Synara Desktop app on macOS with its updater enabled.",
      );
      return;
    }
    if (request.action === "status") {
      send(request.id, { accepted: true, status: status() });
      return;
    }
    if (committed) {
      refuse("Synara is already preparing to restart.", "already_updating");
      return;
    }
    if (request.action !== "check" && input.getState().status === "downloading") {
      refuse("Synara is already downloading an update.", "already_updating");
      return;
    }
    if (request.action !== "install") {
      ticket = null;
      // The reply cannot wait for a download; callers poll status for downloadedVersion.
      const operation =
        request.action === "check"
          ? input.check()
          : request.action === "download"
            ? input.download()
            : prepare();
      void operation.catch(() => {}); // The canonical updater publishes the failure state.
      send(request.id, { accepted: true, status: status() });
      return;
    }

    const blockedReason = input.getInstallBlockedReason();
    if (blockedReason) {
      ticket = null;
      refuse(blockedReason);
      return;
    }
    const state = input.getState();
    // Revalidated here, not trusted from the caller: never a downgrade, a reinstall or another lane.
    if (
      request.expectedVersion &&
      (!isUpdateVersionNewer(state.currentVersion, request.expectedVersion) ||
        !isUpdateVersionAllowedForFlavor(request.expectedVersion, state.flavor))
    ) {
      ticket = null;
      refuse("This update is not newer than the installed Synara on its channel.", "not_newer");
      return;
    }
    const plan = planRemoteUpdateStep(state, {
      goal: "install",
      expectedVersion: request.expectedVersion,
      notAppliedVersion: input.getNotAppliedVersion?.(),
    });
    if (plan.type !== "install" || !request.expectedVersion) {
      ticket = null;
      refuse(
        plan.type === "stop" && plan.reason === "not_applied"
          ? "This update did not apply on the last restart. Wait for a newer release."
          : "The downloaded update changed. Refresh its status and confirm again.",
      );
      return;
    }
    if (!request.restartToken) {
      ticket = {
        token: randomUUID(),
        authority: request.authority,
        version: request.expectedVersion,
        expiresAt: Date.now() + 60_000,
      };
      send(request.id, {
        accepted: true,
        status: status(
          "Synara will restart to install the update. This connection will disconnect.",
        ),
        restartToken: ticket.token,
      });
      return;
    }
    if (
      ticket === null ||
      ticket.token !== request.restartToken ||
      ticket.authority !== request.authority ||
      ticket.version !== request.expectedVersion ||
      ticket.expiresAt < Date.now()
    ) {
      refuse("The restart confirmation expired. Refresh its status and confirm again.");
      return;
    }
    ticket = null;
    committed = true;
    // Receipt of this token proves that the remote client received the prepare response.
    send(
      request.id,
      { accepted: true, status: status("Restarting to install the update.") },
      (delivered) => {
        const latest = input.getState();
        if (
          !delivered ||
          latest.status !== "downloaded" ||
          latest.downloadedVersion !== request.expectedVersion ||
          input.getInstallBlockedReason() !== null
        ) {
          committed = false;
          return;
        }
        void input
          .install()
          .catch((error: unknown) => {
            // The canonical updater publishes the state; keep the cause in the log too.
            console.error(
              `[desktop-update-control] Remote install failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          })
          .finally(() => {
            committed = false;
          });
      },
    );
  };
  child.on("message", onMessage);
  child.once("exit", () => {
    ticket = null;
    child.removeListener("message", onMessage);
  });
}
