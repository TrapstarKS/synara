import type { Settings } from "@anthropic-ai/claude-agent-sdk";
import {
  allowsClaudeCompactionCopy,
  hasClaudeRoutingOverrides,
} from "./claudeCompactionSettings.ts";
import type { makeClaudeCompactionCopyStore } from "./claudeCompactionCopyStore.ts";

// A new message invalidates the copy, so only start early if another similar turn would fill the window.
export function claudeCompactionDue(
  used: number,
  threshold: number,
  previous: number | undefined,
  retained: number,
): boolean {
  if (!Number.isFinite(used) || !Number.isFinite(threshold) || threshold <= retained) return false;
  const filled = (used - retained) / (threshold - retained);
  const growth = previous === undefined ? 0 : Math.max(0, used - previous);
  return filled >= 0.65 && (used + growth >= threshold || filled >= 0.95);
}

type CopyStore = ReturnType<typeof makeClaudeCompactionCopyStore>;

interface BackgroundOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly store: CopyStore;
  readonly query: {
    // Present on supported CLI/SDK pairs, absent from the public Query declaration.
    getSettings?: () => Promise<{ effective: Settings }>;
    applyFlagSettings: (settings: { precomputeCompactionEnabled: false }) => Promise<void>;
  };
  readonly compact: (
    id: string,
    controller: AbortController,
  ) => Promise<{ before: number; after: number }>;
  readonly canDiscard?: () => boolean;
  readonly reportFailure: (stage: "prepare" | "discard") => void;
}

export interface ClaudeCompactionCut {
  readonly sourceId: string;
  readonly assistantUuid: string;
  readonly used: number;
  readonly threshold: number;
}

/** One owner per live query. Never queue work behind a previous summary. */
export function makeClaudeBackgroundCompaction(options: BackgroundOptions) {
  const { cwd, env, store, query } = options;
  let previous: number | undefined;
  let attempted: number | undefined;
  let retained = 0;
  let disabledNativePrecompute = false;
  let active: AbortController | undefined;
  let settled = Promise.resolve();
  let ready: (ClaudeCompactionCut & { copyId: string; after: number }) | undefined;

  async function eligible(signal: AbortSignal) {
    if (!query.getSettings || !(await allowsClaudeCompactionCopy(cwd, env))) return false;
    const { effective } = await query.getSettings();
    if (
      signal.aborted ||
      hasClaudeRoutingOverrides(effective) ||
      effective.autoCompactEnabled === false
    )
      return false;
    if (disabledNativePrecompute) return effective.precomputeCompactionEnabled === false;
    if (effective.precomputeCompactionEnabled === false) return false;

    // Only one compactor should spend tokens on this turn.
    await query.applyFlagSettings({ precomputeCompactionEnabled: false });
    disabledNativePrecompute =
      (await query.getSettings()).effective.precomputeCompactionEnabled === false;
    return disabledNativePrecompute;
  }

  const discard = (id: string) =>
    options.canDiscard?.() === false
      ? Promise.resolve()
      : store.discard(id).catch(() => options.reportFailure("discard"));

  async function prepare(cut: ClaudeCompactionCut, controller: AbortController) {
    let copyId: string | undefined;
    const { signal } = controller;
    try {
      // A lost SDK control response must never prevent the source session stopping.
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      const cancelled = Promise.withResolvers<boolean>();
      timeout.addEventListener("abort", () => cancelled.resolve(false), { once: true });
      if (!(await Promise.race([eligible(timeout), cancelled.promise])) || signal.aborted) return;
      copyId = await store.fork(cut.sourceId, cut.assistantUuid);
      if (signal.aborted) return;
      const { before, after } = await options.compact(copyId, controller);
      if (signal.aborted || after >= before || after >= cut.threshold) return;
      if (!(await store.verify(cut.sourceId, cut.assistantUuid, copyId)) || signal.aborted) return;
      ready = { ...cut, copyId, after };
      copyId = undefined;
    } catch {
      if (!signal.aborted) options.reportFailure("prepare");
    } finally {
      if (copyId) await discard(copyId);
    }
  }

  function cancel() {
    active?.abort();
    if (ready) {
      const { copyId } = ready;
      ready = undefined;
      settled = Promise.all([settled, discard(copyId)]).then(() => undefined);
    }
  }

  return {
    cancel,
    async stop() {
      cancel();
      await settled;
    },
    reset(tokens = 0) {
      cancel();
      retained = tokens;
      previous = undefined;
      attempted = undefined;
    },
    observe(cut: ClaudeCompactionCut) {
      const due = claudeCompactionDue(cut.used, cut.threshold, previous, retained);
      previous = cut.used;
      // Rapid-fire sends and failed summaries must not create a paid retry loop.
      if (
        !due ||
        active ||
        ready ||
        (attempted !== undefined && cut.used < attempted + 0.05 * cut.threshold)
      )
        return;
      attempted = cut.used;
      const controller = new AbortController();
      active = controller;
      const timer = setTimeout(() => controller.abort(), 120_000);
      const job = prepare(cut, controller).finally(() => {
        clearTimeout(timer);
        active = undefined;
      });
      settled = Promise.all([settled, job]).then(() => undefined);
    },
    async claim(sourceId: string, assistantUuid: string, stillIdle: () => boolean) {
      const candidate = ready;
      if (
        !candidate ||
        candidate.sourceId !== sourceId ||
        candidate.assistantUuid !== assistantUuid
      )
        return;
      if (
        !(await store.verify(sourceId, assistantUuid, candidate.copyId)) ||
        !(await allowsClaudeCompactionCopy(cwd, env)) ||
        ready !== candidate ||
        !stillIdle()
      )
        return;
      ready = undefined;
      return { ...candidate, discard: () => discard(candidate.copyId) };
    },
  };
}
