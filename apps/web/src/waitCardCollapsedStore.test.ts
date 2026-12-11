import { ThreadId } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { selectWaitCardCollapsed, useWaitCardCollapsedStore } from "./waitCardCollapsedStore";

const thread = ThreadId.makeUnsafe("coordinator");
const other = ThreadId.makeUnsafe("other-coordinator");

describe("useWaitCardCollapsedStore", () => {
  let persisted = new Map<string, string>();
  beforeEach(() => {
    persisted = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() {
        return persisted.size;
      },
      key: (index: number) => [...persisted.keys()][index] ?? null,
      getItem: (name: string) => persisted.get(name) ?? null,
      setItem: (name: string, value: string) => persisted.set(name, value),
      removeItem: (name: string) => persisted.delete(name),
      clear: () => persisted.clear(),
    });
    useWaitCardCollapsedStore.setState(useWaitCardCollapsedStore.getInitialState(), true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("remembers a collapsed card per thread and wait, not globally", () => {
    const { setWaitCardCollapsed } = useWaitCardCollapsedStore.getState();
    setWaitCardCollapsed(thread, "wait-1", true);
    const collapsed = (threadId: ThreadId, waitId: string) =>
      selectWaitCardCollapsed(threadId, waitId)(useWaitCardCollapsedStore.getState());
    expect(collapsed(thread, "wait-1")).toBe(true);
    expect(collapsed(thread, "wait-2")).toBe(false);
    expect(collapsed(other, "wait-1")).toBe(false);
    setWaitCardCollapsed(thread, "wait-1", false);
    expect(collapsed(thread, "wait-1")).toBe(false);
    expect(useWaitCardCollapsedStore.getState().collapsedWaitIdsByThreadId).toEqual({});
  });

  it("survives a reload through persisted storage", async () => {
    useWaitCardCollapsedStore.getState().setWaitCardCollapsed(thread, "wait-1", true);
    const saved = new Map(persisted);
    useWaitCardCollapsedStore.setState({ collapsedWaitIdsByThreadId: {} });
    persisted.clear();
    for (const [key, value] of saved) persisted.set(key, value);
    await useWaitCardCollapsedStore.persist.rehydrate();
    expect(useWaitCardCollapsedStore.getState().collapsedWaitIdsByThreadId).toEqual({
      [thread]: ["wait-1"],
    });
  });

  it("prunes settled waits and drops threads left with none", () => {
    const { setWaitCardCollapsed, pruneWaitCards } = useWaitCardCollapsedStore.getState();
    setWaitCardCollapsed(thread, "wait-1", true);
    setWaitCardCollapsed(thread, "wait-2", true);
    setWaitCardCollapsed(other, "wait-9", true);
    pruneWaitCards(thread, ["wait-2", "wait-3"]);
    expect(useWaitCardCollapsedStore.getState().collapsedWaitIdsByThreadId).toEqual({
      [thread]: ["wait-2"],
      [other]: ["wait-9"],
    });
    pruneWaitCards(thread, []);
    expect(useWaitCardCollapsedStore.getState().collapsedWaitIdsByThreadId).toEqual({
      [other]: ["wait-9"],
    });
  });

  it("bounds what it keeps across threads and per thread", () => {
    const { setWaitCardCollapsed } = useWaitCardCollapsedStore.getState();
    for (let index = 0; index < 120; index += 1)
      setWaitCardCollapsed(ThreadId.makeUnsafe(`thread-${index}`), "wait", true);
    const byThread = useWaitCardCollapsedStore.getState().collapsedWaitIdsByThreadId;
    expect(Object.keys(byThread)).toHaveLength(100);
    expect(byThread["thread-0"]).toBeUndefined();
    expect(byThread["thread-119"]).toEqual(["wait"]);
    for (let index = 0; index < 60; index += 1) setWaitCardCollapsed(thread, `wait-${index}`, true);
    expect(useWaitCardCollapsedStore.getState().collapsedWaitIdsByThreadId[thread]).toHaveLength(
      50,
    );
  });
});
