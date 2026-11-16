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
  hostedNoticeUrl,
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

  it("suppresses only the matching conversation, not the inbox", () => {
    const current = parseHostedNotices({ items: [notice()], nextCursor: null }).notices[0]!;
    expect(isHostedNoticeVisible(`${base}/dm/agent/${agent}`, target, current)).toBe(true);
    expect(isHostedNoticeVisible(`${base}/notifications`, target, current)).toBe(false);
    expect(isHostedNoticeVisible(`${base}/home`, target, current)).toBe(false);
    expect(
      isHostedNoticeVisible(`https://other.example/org/${org}/notifications`, target, current),
    ).toBe(false);
    const threaded = { ...current, threadId: thread };
    expect(isHostedNoticeVisible(`${base}/dm/agent/${agent}`, target, threaded)).toBe(false);
    expect(isHostedNoticeVisible(`${base}/threads/${thread}`, target, threaded)).toBe(true);
  });

  it("reads bounded plain text and only uses validated identifiers for destinations", () => {
    const item = notice();
    const parsed = parseHostedNotices({
      items: [
        {
          ...item,
          source: { ...item.source, label: "**Game** <b>updates</b>\u202e" },
          latest: {
            title: "## Release `ready`",
            text: "**Finished** [checks](javascript:alert)\n<b>All good</b>\u0000",
          },
        },
      ],
    }).notices[0]!;
    expect(parsed).toMatchObject({
      label: "Game updates",
      title: "Release ready",
      preview: "Finished checks All good",
      messageId: item.id,
    });
    expect(hostedNoticeUrl(target, parsed)).toBe(`${base}/dm/agent/${agent}?m=${item.id}`);
    expect(hostedNoticeUrl(target, { ...parsed, threadId: thread })).toBe(
      `${base}/threads/${thread}?m=${item.id}`,
    );
    const channelNotice = { ...parsed, channelId: thread };
    delete channelNotice.dmId;
    delete channelNotice.agentId;
    expect(hostedNoticeUrl(target, channelNotice)).toBe(`${base}/c/${thread}?m=${item.id}`);
    for (const kind of ["approval", "run_failed", "routine_failed", "mission_stopped"]) {
      expect(hostedNoticeUrl(target, { ...parsed, kind })).toBe(
        `${base}/notifications?open=${item.id}`,
      );
    }
    expect(hostedNoticeUrl(target, { ...parsed, kind: "routine_finished" })).toBe(
      `${base}/notifications?open=${item.id}`,
    );
    expect(hostedNoticeUrl(target, { ...parsed, kind: "mission_finished", threadId: thread })).toBe(
      `${base}/threads/${thread}?m=${item.id}`,
    );
    const invalid = parseHostedNotices({
      items: [
        {
          ...item,
          actors: [],
          source: {
            channelId: "//evil.example",
            threadId: "../../evil",
            messageId: "bad",
            url: "javascript:alert(1)",
          },
        },
      ],
    }).notices[0]!;
    expect(hostedNoticeUrl(target, invalid)).toBe(`${base}/notifications?open=${item.id}`);
    const long = parseHostedNotices({
      items: [
        {
          ...item,
          source: { label: "l".repeat(1_000) },
          latest: { title: "t".repeat(1_000), text: "😀".repeat(1_000) },
        },
      ],
    }).notices[0]!;
    expect(long.preview?.length).toBeLessThanOrEqual(280);
    expect(long.preview).not.toMatch(/[\ud800-\udbff]…$/u);
    expect(long.label).toHaveLength(120);
    expect(long.title).toHaveLength(120);
  });

  it("shows previews and cached agent names without persisting message content", async () => {
    const f = fixture();
    const first = notice();
    const reply = {
      ...first,
      source: { ...first.source, label: "Updates" },
      latest: { title: "Release ready", text: "**Private preview**" },
    };
    let items: unknown[] = [];
    f.fetch.mockImplementation(
      async (url) =>
        new Response(
          JSON.stringify(
            url.endsWith("/agents")
              ? {
                  agents: [
                    { id: agent, name: "**Nico**" },
                    { id: "invalid", name: "Wrong" },
                  ],
                }
              : { items, nextCursor: null },
          ),
        ),
    );
    await f.monitor.poll();
    expect(f.fetch).toHaveBeenCalledTimes(1);
    items = [reply];
    await f.monitor.poll();
    expect(f.show).toHaveBeenLastCalledWith(
      `${base}/dm/agent/${agent}?m=${reply.id}`,
      expect.any(String),
      {
        agentName: "Nico",
        label: "Updates",
        title: "Release ready",
        preview: "Private preview",
      },
    );
    const second = {
      ...notice("55555555-5555-5555-5555-555555555555", 2),
      latest: { text: "Second private preview" },
    };
    items = [second, reply];
    await f.monitor.poll();
    expect(f.fetch.mock.calls.filter(([url]) => url.endsWith("/agents"))).toHaveLength(1);
    const state = FS.readFileSync(Path.join(directory, "state.json"), "utf8");
    for (const text of [
      "Nico",
      "Updates",
      "Release ready",
      "Private preview",
      "Second private preview",
    ])
      expect(state).not.toContain(text);
  });

  it("still alerts without directory access and never suppresses other work from the inbox", async () => {
    const f = fixture(true);
    f.guest.getURL = () => `${base}/notifications`;
    f.page([]);
    await f.monitor.poll();
    f.fetch.mockImplementation(async (url) =>
      url.endsWith("/agents")
        ? new Response("private directory error", { status: 403 })
        : new Response(
            JSON.stringify({
              items: [{ ...notice(), latest: { text: "Ready" } }],
              nextCursor: null,
            }),
          ),
    );
    await f.monitor.poll();
    expect(f.show).toHaveBeenCalledExactlyOnceWith(
      `${base}/dm/agent/${agent}?m=${notice().id}`,
      expect.any(String),
      { preview: "Ready" },
    );
    const state = JSON.parse(FS.readFileSync(Path.join(directory, "state.json"), "utf8"));
    expect(state.initialized).toBe(true);
    expect(state.latestAt).toBe(Date.parse(notice().updatedAt));
    expect(state.seen).toHaveLength(1);
  });

  it.each(["malformed", "oversized"])(
    "keeps alerting when the optional directory is %s",
    async (kind) => {
      const f = fixture();
      let items: unknown[] = [];
      const cancel = vi.fn();
      f.fetch.mockImplementation(async (url) => {
        if (!url.endsWith("/agents"))
          return new Response(JSON.stringify({ items, nextCursor: null }));
        if (kind === "malformed") return new Response("{broken private directory");
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(1024 * 1024 + 1));
            },
            cancel,
          }),
        );
      });
      await f.monitor.poll();
      items = [{ ...notice(), latest: { text: "First preview" } }];
      await f.monitor.poll();
      expect(f.show).toHaveBeenCalledTimes(1);
      const next = notice("55555555-5555-5555-5555-555555555555", 2);
      items = [next, ...items];
      await f.monitor.poll();
      expect(f.show).toHaveBeenCalledTimes(2);
      expect(f.fetch.mock.calls.filter(([url]) => url.endsWith("/agents"))).toHaveLength(1);
      const state = JSON.parse(FS.readFileSync(Path.join(directory, "state.json"), "utf8"));
      expect(state.initialized).toBe(true);
      expect(state.seen).toHaveLength(2);
      if (kind === "oversized") expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("checks for new notices every five seconds", async () => {
    const f = fixture();
    const timeout = vi.spyOn(globalThis, "setTimeout");
    try {
      await f.monitor.poll();
      expect(timeout).toHaveBeenLastCalledWith(expect.any(Function), 5_000);
    } finally {
      timeout.mockRestore();
    }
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
      `${base}/dm/agent/${agent}?m=${next.id}`,
      expect.stringContaining(next.id),
      {},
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
