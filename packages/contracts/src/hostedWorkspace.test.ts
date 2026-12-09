import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  HOSTED_BOTS_MAX_MESSAGE_LENGTH,
  HostedBotsConversationPage,
  HostedBotsOverview,
  HostedBotsReadInput,
  HostedBotsWikiList,
  HostedBotsWikiPage,
} from "./hostedWorkspace";

const accepts = <S extends Schema.Top>(schema: S, value: unknown) =>
  Schema.decodeUnknownExit(schema as never)(value)._tag === "Success";

const task = (overrides: Record<string, unknown> = {}) => ({
  id: "task-1",
  agentId: "agent-1",
  agentName: "Radar",
  title: "Check build",
  status: "still_running",
  url: "https://bots.example.test/tasks/task-1",
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: null,
  ...overrides,
});

const overview = (overrides: Record<string, unknown> = {}) => ({
  untrusted: true,
  agents: [{ id: "agent-1", name: "Radar", handle: "radar", role: "monitor", canMessage: true }],
  channels: [{ id: "channel-1", name: "geral", member: true, url: null }],
  tasks: [task()],
  ...overrides,
});

const message = (id: string) => ({
  id,
  authorName: "Radar",
  authorKind: "agent",
  text: "hello",
  createdAt: null,
  untrusted: true,
});

describe("HostedBots read model", () => {
  it("accepts valid payloads", () => {
    expect(accepts(HostedBotsOverview, overview())).toBe(true);
    expect(
      accepts(HostedBotsConversationPage, {
        untrusted: true,
        conversationId: "conv-1",
        messages: [message("m-1")],
        nextBefore: "m-1",
      }),
    ).toBe(true);
    expect(
      accepts(HostedBotsWikiList, {
        untrusted: true,
        pages: [{ id: "page-1", title: "Runbook", updatedAt: null, url: null }],
      }),
    ).toBe(true);
    expect(
      accepts(HostedBotsWikiPage, {
        untrusted: true,
        id: "page-1",
        title: "Runbook",
        body: "# Runbook",
        updatedAt: null,
        url: "http://localhost:8080/wiki/page-1",
      }),
    ).toBe(true);
  });

  it("accepts every normalized task status", () => {
    for (const status of [
      "waiting_approval",
      "waiting_input",
      "done",
      "failed",
      "canceled",
      "still_running",
      "no_run",
      "unknown",
    ]) {
      expect(accepts(HostedBotsOverview, overview({ tasks: [task({ status })] }))).toBe(true);
    }
  });

  it("rejects a status outside the enum", () => {
    expect(accepts(HostedBotsOverview, overview({ tasks: [task({ status: "running" })] }))).toBe(
      false,
    );
  });

  it("rejects lists longer than 50 items", () => {
    const tasks = Array.from({ length: 51 }, (_, index) => task({ id: `task-${index}` }));
    expect(accepts(HostedBotsOverview, overview({ tasks }))).toBe(false);
    expect(
      accepts(HostedBotsConversationPage, {
        untrusted: true,
        conversationId: "conv-1",
        messages: Array.from({ length: 51 }, (_, index) => message(`m-${index}`)),
        nextBefore: null,
      }),
    ).toBe(false);
  });

  it("rejects links with an invalid protocol", () => {
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,x",
      "/relative",
    ]) {
      expect(accepts(HostedBotsOverview, overview({ tasks: [task({ url })] }))).toBe(false);
    }
  });

  it("rejects undeclared content fields", () => {
    expect(accepts(HostedBotsOverview, overview({ html: "<b>x</b>" }))).toBe(false);
    expect(accepts(HostedBotsOverview, overview({ tasks: [task({ body: "raw" })] }))).toBe(false);
    expect(
      accepts(HostedBotsConversationPage, {
        untrusted: true,
        conversationId: "conv-1",
        messages: [{ ...message("m-1"), html: "<i>x</i>" }],
        nextBefore: null,
      }),
    ).toBe(false);
  });

  it("requires the untrusted marker and bounds message text", () => {
    expect(accepts(HostedBotsOverview, overview({ untrusted: false }))).toBe(false);
    expect(
      accepts(HostedBotsConversationPage, {
        untrusted: true,
        conversationId: "conv-1",
        messages: [{ ...message("m-1"), text: "x".repeat(HOSTED_BOTS_MAX_MESSAGE_LENGTH + 1) }],
        nextBefore: null,
      }),
    ).toBe(false);
  });
});

describe("HostedBotsReadInput", () => {
  it("accepts each view", () => {
    expect(accepts(HostedBotsReadInput, { view: "overview", connectorId: "c-1" })).toBe(true);
    expect(
      accepts(HostedBotsReadInput, {
        view: "conversation",
        connectorId: "c-1",
        conversationId: "conv-1",
      }),
    ).toBe(true);
    expect(
      accepts(HostedBotsReadInput, {
        view: "conversation",
        connectorId: "c-1",
        conversationId: "conv-1",
        before: "m-9",
      }),
    ).toBe(true);
    expect(accepts(HostedBotsReadInput, { view: "wikiList", connectorId: "c-1" })).toBe(true);
    expect(
      accepts(HostedBotsReadInput, { view: "wikiPage", connectorId: "c-1", pageId: "page-1" }),
    ).toBe(true);
  });

  it("rejects unknown views, missing ids and extra fields", () => {
    expect(accepts(HostedBotsReadInput, { view: "board", connectorId: "c-1" })).toBe(false);
    expect(accepts(HostedBotsReadInput, { view: "wikiPage", connectorId: "c-1" })).toBe(false);
    expect(accepts(HostedBotsReadInput, { view: "overview", connectorId: "" })).toBe(false);
    expect(
      accepts(HostedBotsReadInput, { view: "overview", connectorId: "c-1", tool: "send_to_agent" }),
    ).toBe(false);
  });
});
