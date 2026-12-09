import "../../index.css";
import type { DecisionRequestedActivityPayload } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ decisions: { resolve: harness.resolve } }),
}));

import type { WorkLogDecisionRequest } from "../../workLog";
import { DecisionRequestCard } from "./DecisionRequestCard";

const request = (
  spec: DecisionRequestedActivityPayload["spec"],
  extra: Partial<DecisionRequestedActivityPayload> = {},
) =>
  ({
    decisionId: "dec-1",
    question: "Which map ships first?",
    spec,
    deadlineAt: "2026-12-10T00:00:00.000Z",
    ...extra,
  }) as DecisionRequestedActivityPayload;

const choice = request(
  {
    type: "single_choice",
    options: [
      { id: "alpha", label: "Alpha" },
      { id: "beta", label: "Beta" },
    ],
  },
  {
    context: "Two maps are ready.",
    recommendation: { type: "single_choice", optionId: "beta" },
    why: "Beta has fewer bugs.",
  },
);

const resolvedRecord = (value: unknown) => ({
  decision: {
    decisionId: "dec-1",
    status: "resolved",
    value,
    resolvedBy: { kind: "human", resolverId: "me" },
  },
});

let mounted: { unmount(): void | Promise<void> } | null = null;
let client: QueryClient | null = null;

async function mount(decision: WorkLogDecisionRequest) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={client}>
      <DecisionRequestCard decision={decision} />
    </QueryClientProvider>,
  );
  return page.getByRole("region", { name: "Decision request", exact: true });
}

describe("DecisionRequestCard", () => {
  beforeEach(() => {
    harness.resolve.mockReset();
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    client?.clear();
    client = null;
  });

  it("sends the chosen option once and shows who answered", async () => {
    harness.resolve.mockImplementation(async (input: { value: unknown }) =>
      resolvedRecord(input.value),
    );
    const card = await mount({ request: choice });
    await expect.element(card.getByText("Two maps are ready.", { exact: true })).toBeVisible();
    await expect
      .element(card.getByText("The agent recommends: Beta. Beta has fewer bugs.", { exact: true }))
      .toBeVisible();
    await expect.element(card.getByText("Recommended", { exact: true })).toBeVisible();
    const send = card.getByRole("button", { name: "Send answer", exact: true });
    await expect.element(send).toBeDisabled();

    await card.getByRole("button", { name: /Alpha/ }).click();
    await send.click();
    await expect.element(card.getByText("Answered: Alpha", { exact: true })).toBeVisible();
    expect(harness.resolve).toHaveBeenCalledTimes(1);
    expect(harness.resolve).toHaveBeenCalledWith({
      decisionId: "dec-1",
      value: { type: "single_choice", optionId: "alpha" },
    });
    expect(card.getByRole("button", { name: "Send answer", exact: true }).query()).toBeNull();
  });

  it("names the bound bot that asked (DEC-21)", async () => {
    const card = await mount({ request: { ...choice, requestedByBot: "agent-bcb" } });
    await expect
      .element(
        card.getByText(
          "Asked by bound bot agent-bcb, not this thread's agent. The bot reads your answer.",
          { exact: true },
        ),
      )
      .toBeVisible();
  });

  it("closes on already_resolved when another answer won", async () => {
    harness.resolve.mockRejectedValue(
      Object.assign(new Error("already resolved"), { code: "already_resolved" }),
    );
    const card = await mount({ request: choice });
    await card.getByRole("button", { name: /Beta/ }).click();
    await card.getByRole("button", { name: "Send answer", exact: true }).click();
    await expect
      .element(card.getByText("This decision was already answered.", { exact: true }))
      .toBeVisible();
    expect(card.getByRole("button", { name: "Send answer", exact: true }).query()).toBeNull();
  });

  it("maps multi choice, boolean and scale onto the question form", async () => {
    harness.resolve.mockImplementation(async (input: { value: unknown }) =>
      resolvedRecord(input.value),
    );
    let card = await mount({
      request: request({
        type: "multi_choice",
        options: [
          { id: "a", label: "Alpha" },
          { id: "b", label: "Beta" },
          { id: "c", label: "Gamma" },
        ],
        min: 2,
      }),
    });
    const send = () => card.getByRole("button", { name: "Send answer", exact: true });
    await card.getByRole("button", { name: /Alpha/ }).click();
    // Below `min`: the answer would not fit the spec, so it cannot be sent.
    await expect.element(send()).toBeDisabled();
    await card.getByRole("button", { name: /Gamma/ }).click();
    await send().click();
    expect(harness.resolve).toHaveBeenLastCalledWith({
      decisionId: "dec-1",
      value: { type: "multi_choice", optionIds: ["a", "c"] },
    });
    await mounted?.unmount();

    card = await mount({
      request: request({ type: "boolean", trueCriteria: "Ship", falseCriteria: "Wait" }),
    });
    await card.getByRole("button", { name: /No/ }).click();
    await send().click();
    expect(harness.resolve).toHaveBeenLastCalledWith({
      decisionId: "dec-1",
      value: { type: "boolean", value: false },
    });
    await mounted?.unmount();

    card = await mount({ request: request({ type: "scale", levels: 5 }) });
    await card.getByRole("button", { name: /^4/ }).click();
    await send().click();
    expect(harness.resolve).toHaveBeenLastCalledWith({
      decisionId: "dec-1",
      value: { type: "scale", level: 4 },
    });
  });

  it("shows settled states and keeps a provisional answer open", async () => {
    let card = await mount({
      request: choice,
      settlement: { decisionId: "dec-1" as never, status: "expired" },
    });
    await expect
      .element(card.getByText("Expired without an answer.", { exact: true }))
      .toBeVisible();
    expect(card.getByRole("button", { name: "Send answer", exact: true }).query()).toBeNull();
    await mounted?.unmount();

    card = await mount({
      request: choice,
      settlement: {
        decisionId: "dec-1" as never,
        status: "provisional",
        value: { type: "single_choice", optionId: "beta" },
        fromRecommendation: true,
      },
    });
    await expect
      .element(
        card.getByText(
          "Provisional answer: Beta, the agent's recommendation. You can still answer.",
          { exact: true },
        ),
      )
      .toBeVisible();
    await expect
      .element(card.getByRole("button", { name: "Send answer", exact: true }))
      .toBeVisible();
    await mounted?.unmount();

    card = await mount({
      request: choice,
      settlement: {
        decisionId: "dec-1" as never,
        status: "resolved",
        value: { type: "single_choice", optionId: "alpha" },
        resolvedByKind: "jev",
      },
    });
    await expect.element(card.getByText("Answered by Jev: Alpha", { exact: true })).toBeVisible();
  });
  it("sends percent, number, split, ranking and structured answers (DEC-20)", async () => {
    harness.resolve.mockImplementation(async (input: { value: unknown }) =>
      resolvedRecord(input.value),
    );
    const sendButton = (card: ReturnType<typeof page.getByRole>) =>
      card.getByRole("button", { name: "Send answer", exact: true });

    let card = await mount({ request: request({ type: "percent" }) });
    await expect.element(sendButton(card)).toBeDisabled();
    await card.getByRole("spinbutton", { name: "Percent", exact: true }).fill("120");
    await expect.element(sendButton(card)).toBeDisabled();
    await card.getByRole("spinbutton", { name: "Percent", exact: true }).fill("37.5");
    await sendButton(card).click();
    expect(harness.resolve).toHaveBeenLastCalledWith({
      decisionId: "dec-1",
      value: { type: "percent", value: 37.5 },
    });
    await mounted?.unmount();

    card = await mount({
      request: request({ type: "number", min: 0, max: 10, step: 0.5, unit: "GB" }),
    });
    await expect
      .element(card.getByText("Between 0 and 10, in steps of 0.5", { exact: true }))
      .toBeVisible();
    await card.getByRole("spinbutton", { name: "Value", exact: true }).fill("4.4");
    await sendButton(card).click();
    // Snapped to the nearest step by normalizeAnswer.
    expect(harness.resolve).toHaveBeenLastCalledWith({
      decisionId: "dec-1",
      value: { type: "number", value: 4.5 },
    });
    await mounted?.unmount();

    card = await mount({
      request: request({
        type: "weighted_split",
        options: [
          { id: "a", label: "Alpha" },
          { id: "b", label: "Beta" },
        ],
      }),
    });
    await card.getByRole("spinbutton", { name: "Weight for Alpha", exact: true }).fill("60");
    await card.getByRole("spinbutton", { name: "Weight for Beta", exact: true }).fill("38");
    // 98 would be rescaled by the server; a person must reach 100 exactly.
    await expect
      .element(card.getByText("Total: 98% · The weights must add up to 100.", { exact: true }))
      .toBeVisible();
    await expect.element(sendButton(card)).toBeDisabled();
    await card.getByRole("spinbutton", { name: "Weight for Beta", exact: true }).fill("40");
    await expect.element(card.getByText("Total: 100%", { exact: true })).toBeVisible();
    await sendButton(card).click();
    expect(harness.resolve).toHaveBeenLastCalledWith({
      decisionId: "dec-1",
      value: { type: "weighted_split", weights: { a: 60, b: 40 } },
    });
    await mounted?.unmount();

    card = await mount({
      request: request({
        type: "ranking",
        options: [
          { id: "a", label: "Alpha" },
          { id: "b", label: "Beta" },
          { id: "c", label: "Gamma" },
        ],
      }),
    });
    await expect
      .element(card.getByRole("button", { name: "Move Alpha up", exact: true }))
      .toBeDisabled();
    await card.getByRole("button", { name: "Move Gamma up", exact: true }).click();
    await card.getByRole("button", { name: "Move Alpha down", exact: true }).click();
    await sendButton(card).click();
    expect(harness.resolve).toHaveBeenLastCalledWith({
      decisionId: "dec-1",
      value: { type: "ranking", order: ["c", "a", "b"] },
    });
    await mounted?.unmount();

    card = await mount({
      request: request({
        type: "structured",
        jsonSchema: {
          type: "object",
          properties: { name: { type: "string" } },
          required: ["name"],
          additionalProperties: false,
        },
      }),
    });
    const json = card.getByRole("textbox", { name: "JSON answer", exact: true });
    await json.fill("{ nope");
    await expect.element(card.getByText("This is not valid JSON.", { exact: true })).toBeVisible();
    await json.fill('{"other": 1}');
    await expect
      .element(card.getByText("The JSON does not match the requested shape.", { exact: true }))
      .toBeVisible();
    await expect.element(sendButton(card)).toBeDisabled();
    await json.fill('{"name": "Ada"}');
    await sendButton(card).click();
    expect(harness.resolve).toHaveBeenLastCalledWith({
      decisionId: "dec-1",
      value: { type: "structured", value: { name: "Ada" } },
    });
  });
});
