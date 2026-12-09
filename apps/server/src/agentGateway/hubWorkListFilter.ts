import { HubWorkState, type HubWorkItem } from "@synara/contracts";

import { ToolInputError } from "./toolInput";

/** States a Hub card is still moving through; the default listing returns all of them. */
export const HUB_WORK_LIVE_STATES: ReadonlyArray<HubWorkState> = [
  "queued",
  "starting",
  "working",
  "waiting",
];
/** Without filters, only this many of the most recently updated other cards are listed. */
export const HUB_WORK_DEFAULT_RECENT = 20;
export const HUB_WORK_DEFAULT_PAGE = 50;
export const HUB_WORK_MAX_PAGE = 200;

export const hubListWorkInputSchema = {
  type: "object",
  properties: {
    states: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { type: "string", enum: [...HubWorkState.literals] },
      description: "Only cards in these states, newest update first.",
    },
    workItemIds: {
      type: "array",
      minItems: 1,
      maxItems: HUB_WORK_MAX_PAGE,
      uniqueItems: true,
      items: { type: "string" },
      description: "Only these cards.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: HUB_WORK_MAX_PAGE,
      description: `Page size when states or workItemIds is given (default ${HUB_WORK_DEFAULT_PAGE}).`,
    },
    cursor: { type: "string", description: "nextCursor from the previous page." },
  },
  additionalProperties: false,
} as const;

export const hubListWorkDescription = `Read durable Hub task cards, queue state and progress revisions for your Hub. Without arguments it returns every queued, starting, working or waiting card plus the ${HUB_WORK_DEFAULT_RECENT} most recently updated idle, completed, failed or cancelled cards, and reports how many it left out. Pass states and/or workItemIds to read other cards, a page at a time with limit and cursor.`;

const isState = (value: unknown): value is HubWorkState =>
  typeof value === "string" && (HubWorkState.literals as ReadonlyArray<string>).includes(value);

const stringList = (args: Record<string, unknown>, key: string) => {
  const value = args[key];
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((entry) => typeof entry !== "string")
  )
    throw new ToolInputError(`${key} must be a non-empty array of strings.`);
  return value as ReadonlyArray<string>;
};

const newestFirst = (left: HubWorkItem, right: HubWorkItem) =>
  right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id);

/**
 * Applies the synara_hub_list_work filters. Throws ToolInputError on invalid arguments.
 * The cursor is the offset into the filtered, newest-first list.
 */
export interface HubWorkListing {
  readonly workItems: ReadonlyArray<HubWorkItem>;
  /** Cards matching the filters (without filters: every card in the Hub). */
  readonly totalCount: number;
  /** Without filters: settled cards left out of the default listing. */
  readonly omittedCount?: number;
  /** Offset of the next page when more matching cards remain. */
  readonly nextCursor?: string;
}

export const selectHubWorkItems = (
  items: ReadonlyArray<HubWorkItem>,
  args: Record<string, unknown>,
): HubWorkListing => {
  const states = stringList(args, "states");
  if (states?.some((state) => !isState(state)))
    throw new ToolInputError(`states accepts: ${HubWorkState.literals.join(", ")}.`);
  const ids = stringList(args, "workItemIds");
  const limitArg = args.limit;
  if (
    limitArg !== undefined &&
    (typeof limitArg !== "number" ||
      !Number.isInteger(limitArg) ||
      limitArg < 1 ||
      limitArg > HUB_WORK_MAX_PAGE)
  )
    throw new ToolInputError(`limit must be an integer from 1 to ${HUB_WORK_MAX_PAGE}.`);
  const cursorArg = args.cursor;
  const offset = cursorArg === undefined ? 0 : Number(cursorArg);
  if (
    cursorArg !== undefined &&
    (typeof cursorArg !== "string" || !Number.isInteger(offset) || offset < 0)
  )
    throw new ToolInputError("cursor must be the nextCursor of a previous page.");

  if (states === undefined && ids === undefined) {
    const live = items.filter((item) => HUB_WORK_LIVE_STATES.includes(item.state));
    const rest = items.filter((item) => !HUB_WORK_LIVE_STATES.includes(item.state));
    const recent = [...rest].toSorted(newestFirst).slice(0, HUB_WORK_DEFAULT_RECENT);
    const shown = new Set([...live, ...recent]);
    const workItems = items.filter((item) => shown.has(item));
    return {
      workItems,
      totalCount: items.length,
      omittedCount: items.length - workItems.length,
    };
  }
  const idSet = ids ? new Set(ids) : null;
  const matching = items
    .filter(
      (item) =>
        (states === undefined || states.includes(item.state)) &&
        (idSet === null || idSet.has(item.id)),
    )
    .toSorted(newestFirst);
  const limit = (limitArg as number | undefined) ?? HUB_WORK_DEFAULT_PAGE;
  const workItems = matching.slice(offset, offset + limit);
  const next = offset + workItems.length;
  return {
    workItems,
    totalCount: matching.length,
    ...(next < matching.length ? { nextCursor: String(next) } : {}),
  };
};
