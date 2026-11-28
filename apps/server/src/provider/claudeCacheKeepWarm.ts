import type { ClaudeCacheObservation } from "@synara/contracts";
import type { Query } from "@anthropic-ai/claude-agent-sdk";

const hour = 3_600_000;
const refreshLead = 5 * 60_000;
const minimumLead = 60_000;

type WarmUsage = Pick<Query, "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET">;
export interface ClaudeWarmQuery extends Partial<WarmUsage> {
  // Shipped by the pinned SDK but not declared in its public Query interface.
  askSideQuestion?: (
    question: string,
    options: { signal: AbortSignal },
  ) => Promise<{ response: string; synthetic?: boolean; refusalFallback?: unknown } | null>;
}

function anchor(observation: ClaudeCacheObservation | undefined): number {
  if (observation?.ttlSeconds !== 3_600 || observation.state === "likely-expired") return NaN;
  const last = observation.lastRequest;
  if (!last || (last.cacheReadInputTokens ?? 0) + (last.cacheCreationInputTokens ?? 0) <= 0)
    return NaN;
  return Date.parse(observation.lastWarmRefreshAt ?? observation.cacheReferenceAt ?? "");
}

/** When a verified 1-hour Claude prompt cache expires, or NaN when unknown. */
export function claudeCacheWarmUntil(observation: ClaudeCacheObservation | undefined): number {
  return anchor(observation) + hour;
}

export class ClaudeCacheKeepWarm {
  private until = 0;
  private lastRefreshAt: string | null = null;
  private reason: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flight: AbortController | undefined;

  constructor(
    private readonly query: ClaudeWarmQuery,
    private readonly observe: () => ClaudeCacheObservation | undefined,
    private readonly busy: () => boolean,
    private readonly onRefresh: (at: string) => Promise<void>,
  ) {}

  status() {
    if (this.until && this.until <= Date.now()) this.stop();
    return {
      until: this.until ? new Date(this.until).toISOString() : null,
      lastRefreshAt: this.lastRefreshAt,
      reason: this.reason,
    };
  }

  configure(hours: number) {
    this.stop();
    this.lastRefreshAt = null;
    if (hours > 0) {
      if (
        !this.query.askSideQuestion ||
        !this.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET
      ) {
        this.reason = "unsupported";
      } else {
        this.until = Date.now() + hours * hour;
        this.schedule();
      }
    }
    return this.status();
  }

  stop(reason: string | null = null) {
    if (reason && !this.until) return;
    clearTimeout(this.timer);
    this.flight?.abort();
    this.flight = undefined;
    this.until = 0;
    this.reason = reason;
  }

  foreground() {
    if (!this.flight) return;
    this.flight.abort();
    this.flight = undefined;
    this.wakeIn(30_000);
  }

  private wakeIn(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.schedule(), ms);
    this.timer.unref?.();
  }

  private schedule() {
    const now = Date.now();
    if (now >= this.until) return this.stop();
    if (this.busy()) return this.wakeIn(Math.min(30_000, this.until - now));
    const observation = this.observe();
    const reference = anchor(observation);
    if (!observation || !Number.isFinite(reference) || reference > now)
      return this.stop("needs-warm-cache");
    const expires = reference + hour;
    if (expires >= this.until) return this.wakeIn(this.until - now);
    if (expires <= now + minimumLead) return this.stop("expired");
    if (now < expires - refreshLead) return this.wakeIn(expires - refreshLead - now);

    const controller = new AbortController();
    this.flight = controller;
    const fail = () => {
      if (this.flight === controller) this.stop("refresh-failed");
    };
    const timeout = setTimeout(fail, 45_000);
    timeout.unref?.();
    void this.refresh(observation, expires, controller)
      .catch(fail)
      .finally(() => clearTimeout(timeout));
  }

  private async refresh(
    observation: ClaudeCacheObservation,
    expires: number,
    controller: AbortController,
  ) {
    const signal = controller.signal;
    const readUsage = () =>
      this.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET!({
        skipBehaviors: true,
      });
    const before = await readUsage();
    signal.throwIfAborted();
    if (!before.subscription_type) return this.stop("subscription-required");
    const limits = before.rate_limits;
    if (
      [
        limits?.five_hour,
        limits?.seven_day,
        observation.model?.includes("opus")
          ? limits?.seven_day_opus
          : observation.model?.includes("sonnet")
            ? limits?.seven_day_sonnet
            : undefined,
      ].some((window) => (window?.utilization ?? 0) >= 100)
    )
      return this.stop("usage-limit");
    const started = Date.now();
    if (started >= this.until || started + minimumLead >= expires) return this.stop("expired");
    if (this.busy() || anchor(this.observe()) !== anchor(observation)) return this.foreground();
    const answer = await this.query.askSideQuestion!("Reply with exactly OK.", { signal });
    signal.throwIfAborted();
    if (
      !answer ||
      answer.synthetic ||
      answer.refusalFallback ||
      answer.response.trim().toLowerCase() !== "ok"
    )
      return this.stop("refresh-failed");
    const after = await readUsage();
    signal.throwIfAborted();
    if (this.busy() || anchor(this.observe()) !== anchor(observation)) return this.foreground();
    // A brief answer can still follow a full cache rewrite. Require a read of the
    // actual main prefix and a single billed model before scheduling another ping.
    const deltas = Object.entries(after.session.model_usage)
      .map(([model, usage]) => {
        const old = before.session.model_usage[model];
        return {
          read: usage.cacheReadInputTokens - (old?.cacheReadInputTokens ?? 0),
          write: usage.cacheCreationInputTokens - (old?.cacheCreationInputTokens ?? 0),
          input: usage.inputTokens - (old?.inputTokens ?? 0),
          output: usage.outputTokens - (old?.outputTokens ?? 0),
        };
      })
      .filter(({ read, write, input, output }) => read || write || input || output);
    const usage = deltas[0];
    const expected =
      (observation.lastRequest?.cacheReadInputTokens ?? 0) +
      (observation.lastRequest?.cacheCreationInputTokens ?? 0);
    if (
      deltas.length !== 1 ||
      !usage ||
      !Object.values(usage).every(Number.isFinite) ||
      usage.read < expected * 0.8 ||
      usage.write < 0 ||
      usage.input < 0 ||
      usage.output <= 0 ||
      usage.read < (usage.write + usage.input) * 4
    )
      return this.stop("cache-miss");
    this.lastRefreshAt = new Date(started).toISOString();
    await this.onRefresh(this.lastRefreshAt);
    if (this.flight !== controller) return;
    this.flight = undefined;
    this.schedule();
  }
}
