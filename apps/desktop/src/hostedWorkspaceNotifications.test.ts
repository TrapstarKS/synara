import { EventEmitter } from "node:events";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HostedWorkspaceNotifications,
  PendingHostedWorkspaceNavigation,
  hostedWorkspaceTarget,
  isHostedNoticeVisible,
  parseHostedNotices,
} from "./hostedWorkspaceNotifications";

const org = "11111111-1111-1111-1111-111111111111";
const agent = "22222222-2222-2222-2222-222222222222";
const thread = "33333333-3333-3333-3333-333333333333";
const target = { origin: "https://workspace.example", orgId: org };
const base = `${target.origin}/org/${org}`;
const notice = (id = "44444444-4444-4444-4444-444444444444", second = 1) => ({
  id,
  kind: "agent_reply",
  source: { messageId: id, dmId: thread },
  actors: [{ type: "agent", id: agent }],
  readAt: null,
  doneAt: null,
  snoozedUntil: null,
  updatedAt: `2026-11-15T12:00:0${second}.000Z`,
});

describe("hosted workspace notifications", () => {
  let directory: string;
  const monitors: HostedWorkspaceNotifications[] = [];
  beforeEach(() => {
    directory = FS.mkdtempSync(Path.join(OS.tmpdir(), "hosted-notices-"));
  });
  afterEach(() => {
    for (const monitor of monitors.splice(0)) monitor.dispose();
    FS.rmSync(directory, { recursive: true, force: true });
  });
  function fixture(foreground = false) {
    const fetch = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(JSON.stringify({ items: [], nextCursor: null })),
    );
    const show = vi.fn();
    const make = () => {
      const monitor = new HostedWorkspaceNotifications({
        file: Path.join(directory, "state.json"),
        fetch,
        show,
        foreground: () => foreground,
      });
      monitors.push(monitor);
      return monitor;
    };
    const monitor = make();
    const guest = Object.assign(new EventEmitter(), {
      getURL: () => `${base}/dm/agent/${agent}`,
      isDestroyed: () => false,
    });
    monitor.attachGuest(guest as unknown as WebContents);
    monitor.setEnabled(true);
    const page = (items: unknown[]) =>
      fetch.mockResolvedValue(new Response(JSON.stringify({ items, nextCursor: null })));
    return { monitor, guest, fetch, show, page, make };
  }

  it("keeps a click until the renderer handles it and ignores stale acknowledgements", () => {
    const navigation = new PendingHostedWorkspaceNavigation();
    expect(navigation.get()).toBeNull();
    navigation.set(`${base}/notifications?open=first`);
    expect(navigation.get()).toBe(`${base}/notifications?open=first`);
    expect(navigation.get()).toBe(`${base}/notifications?open=first`);
    navigation.set(`${base}/notifications?open=second`);
    navigation.acknowledge(`${base}/notifications?open=first`);
    expect(navigation.get()).toBe(`${base}/notifications?open=second`);
    navigation.acknowledge(`${base}/notifications?open=second`);
    expect(navigation.get()).toBeNull();
    navigation.set("file:///tmp/secret");
    expect(navigation.get()).toBeNull();
  });

  it("accepts only HTTPS or local workspace URLs with an organization id", () => {
    expect(hostedWorkspaceTarget(`${base}/home`)).toEqual(target);
    expect(hostedWorkspaceTarget(`http://localhost:3000/org/${org}`)).toEqual({
      origin: "http://localhost:3000",
      orgId: org,
    });
    for (const url of [
      `http://workspace.example/org/${org}`,
      "https://workspace.example/org/other",
      `file:///org/${org}`,
    ])
      expect(hostedWorkspaceTarget(url)).toBeNull();
  });

  it("does not treat human messages, read, done, snoozed or malformed rows as bot notices", () => {
    const original = notice();
    const raw = {
      items: [
        original,
        { ...original, readAt: "now" },
        { ...original, doneAt: "now" },
        { ...original, snoozedUntil: "2100-01-01" },
        { ...original, kind: "dm", actors: [{ type: "user", id: agent }] },
        { ...original, id: "bad" },
        { ...original, updatedAt: "bad" },
      ],
      nextCursor: null,
    };
    const parsed = parseHostedNotices(raw);
    expect(parsed.notices).toHaveLength(1);
    expect(JSON.stringify(parsed)).not.toContain("readAt");
  });

  it("suppresses only the matching conversation or inbox", () => {
    const current = parseHostedNotices({ items: [notice()], nextCursor: null }).notices[0]!;
    expect(isHostedNoticeVisible(`${base}/dm/agent/${agent}`, target, current)).toBe(true);
    expect(isHostedNoticeVisible(`${base}/notifications`, target, current)).toBe(true);
    expect(isHostedNoticeVisible(`${base}/home`, target, current)).toBe(false);
    expect(
      isHostedNoticeVisible(`https://other.example/org/${org}/notifications`, target, current),
    ).toBe(false);
    const threaded = { ...current, threadId: thread };
    expect(isHostedNoticeVisible(`${base}/dm/agent/${agent}`, target, threaded)).toBe(false);
    expect(isHostedNoticeVisible(`${base}/threads/${thread}`, target, threaded)).toBe(true);
  });

  it("silently records the baseline, reports new messages and deduplicates across restart", async () => {
    const f = fixture();
    f.page([notice()]);
    await f.monitor.poll();
    expect(f.show).not.toHaveBeenCalled();
    const next = notice("55555555-5555-5555-5555-555555555555", 2);
    f.page([next, notice()]);
    await f.monitor.poll();
    expect(f.show).toHaveBeenCalledExactlyOnceWith(
      `${base}/notifications?open=${next.id}`,
      expect.stringContaining(next.id),
    );
    f.page([next, notice()]);
    await f.monitor.poll();
    expect(f.show).toHaveBeenCalledTimes(1);
    f.monitor.dispose();
    const restarted = f.make();
    f.page([next]);
    await restarted.poll();
    expect(f.show).toHaveBeenCalledTimes(1);
    expect(FS.statSync(Path.join(directory, "state.json")).mode & 0o777).toBe(0o600);
    const init = f.fetch.mock.calls[0]![1];
    expect(init).toMatchObject({ credentials: "include", redirect: "error" });
    expect(f.fetch.mock.calls[0]![0]).toContain(`/api/app/organizations/${org}/notifications`);
  });

  it("notifies when the page is unmounted, but not for the focused conversation", async () => {
    const f = fixture(true);
    f.page([]);
    await f.monitor.poll();
    f.page([notice()]);
    await f.monitor.poll();
    expect(f.show).not.toHaveBeenCalled();
    f.guest.emit("destroyed");
    f.page([notice("55555555-5555-5555-5555-555555555555", 2)]);
    await f.monitor.poll();
    expect(f.show).toHaveBeenCalledTimes(1);
  });

  it("stops polling when disabled and tolerates sign-out without logging response bodies", async () => {
    const f = fixture();
    f.fetch.mockResolvedValue(new Response("private error", { status: 401 }));
    await f.monitor.poll();
    expect(f.show).not.toHaveBeenCalled();
    f.monitor.setEnabled(false);
    await f.monitor.poll();
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });

  it("cancels oversized bodies and bounds notification pagination", async () => {
    const f = fixture();
    const cancel = vi.fn();
    f.fetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(1024 * 1024 + 1));
          },
          cancel,
        }),
      ),
    );
    await f.monitor.poll();
    expect(cancel).toHaveBeenCalledOnce();
    expect(f.show).not.toHaveBeenCalled();

    f.fetch.mockReset();
    f.fetch.mockImplementation(
      async () => new Response(JSON.stringify({ items: [], nextCursor: "more" })),
    );
    await f.monitor.poll();
    expect(f.fetch).toHaveBeenCalledTimes(5);
  });
});
