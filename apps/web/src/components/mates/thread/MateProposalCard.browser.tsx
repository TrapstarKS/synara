import "../../../index.css";
import "../kit/holobot.css";
import "./thread.css";

import { ProjectId, ThreadId, type MateCard } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { page } from "vitest/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { EMPTY_MATES_DATA } from "~/mates/matesState.logic";
import { buildThemeCssVariables, DEFAULT_THEME_STATE, resolveThemePack } from "~/theme/theme.logic";
import { useMatesStore } from "~/mates/matesStore";

const api = vi.hoisted(() => ({
  cardAction: vi.fn(async () => undefined),
}));

vi.mock("../matesNav", () => ({
  useOpenMate: () => vi.fn(),
  useOpenTask: () => vi.fn(),
}));
vi.mock("~/nativeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/nativeApi")>()),
  readNativeApi: () => ({ mates: api }),
}));

import { MatesNoticeRow } from "../MatesNoticeRow";

function renderInApp(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <div style={{ padding: 24, maxWidth: 560 }}>{children}</div>
      </QueryClientProvider>
    ),
  });
}

const THREAD = ThreadId.makeUnsafe("thread-plain");
const appliedThemeVariables: string[] = [];

const card: MateCard = {
  id: "mates:card:propose:abc",
  kind: "mate-proposal",
  mateId: ProjectId.makeUnsafe("mate-main"),
  title: 'Create "Reviewer" as a mate?',
  body: "You asked for someone to review every pull request before it merges.",
  options: [
    { id: "create:0", label: "Create mate", tone: "primary" },
    { id: "dismiss", label: "Not now", tone: "dismiss" },
  ],
  drafts: [
    {
      name: "Reviewer",
      role: "Reviews pull requests",
      mascot: { shape: "star", color: "#8b5cf6" },
      instructions:
        "Read each diff end to end, run the affected tests and report correctness bugs first, then risky changes. Never push or merge.",
      scope: { projects: "all", paths: ["apps/web/**"] },
      modelSelection: { provider: "codex", model: "gpt-5.5" },
      taskModelSelection: { provider: "claudeAgent", model: "claude-sonnet-5-5" },
      autonomy: "ask",
    },
  ],
  createdAt: "2026-12-11T12:00:00.000Z",
};

describe("MateProposalCard", () => {
  beforeEach(() => {
    api.cardAction.mockClear();
    useMatesStore.setState(useMatesStore.getInitialState(), true);
    useMatesStore.setState({ data: EMPTY_MATES_DATA });
  });
  afterEach(() => {
    useMatesStore.setState(useMatesStore.getInitialState(), true);
    document.documentElement.classList.remove("dark");
    for (const name of appliedThemeVariables.splice(0)) {
      document.documentElement.style.removeProperty(name);
    }
    document.body.style.background = "";
  });

  it("shows the mate the user approves and creates it on Create mate", async () => {
    await renderInApp(
      <MatesNoticeRow
        entryId="entry-1"
        notice={{ kind: "mates.card", payload: card }}
        threadId={THREAD}
      />,
    );
    const proposal = page.getByRole("article", { name: "Proposed mate Reviewer" });
    await expect.element(proposal.getByText("Reviewer", { exact: true })).toBeVisible();
    await expect.element(proposal.getByText("Reviews pull requests")).toBeVisible();
    await expect.element(proposal.getByText(/review every pull request/)).toBeVisible();
    await expect.element(proposal.getByText(/Read each diff/)).toBeVisible();
    await expect.element(proposal.getByText("All projects")).toBeVisible();
    await expect.element(proposal.getByText("apps/web/**")).toBeVisible();
    await expect.element(proposal.getByText("After you press Start")).toBeVisible();
    await expect.element(proposal.getByText(/^Codex · /)).toBeVisible();
    await expect.element(proposal.getByText(/^Claude · /)).toBeVisible();
    await page.screenshot({ path: "./__screenshots__/mate-proposal-card.png" });

    await proposal.getByRole("button", { name: "Create mate" }).click();
    expect(api.cardAction).toHaveBeenCalledWith({
      threadId: THREAD,
      cardId: card.id,
      optionId: "create:0",
    });
  });

  it("folds to one quiet line after Not now", async () => {
    await renderInApp(
      <MatesNoticeRow
        entryId="entry-1"
        notice={{
          kind: "mates.card",
          payload: card,
          resolution: { optionId: "dismiss", label: "Not now" },
        }}
        threadId={THREAD}
      />,
    );
    await expect.element(page.getByText("Not created")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Create mate" })).not.toBeInTheDocument();
  });

  it("sends Not now from the card's own button", async () => {
    await renderInApp(
      <MatesNoticeRow
        entryId="entry-1"
        notice={{ kind: "mates.card", payload: card }}
        threadId={THREAD}
      />,
    );
    await page.getByRole("button", { name: "Not now", exact: true }).first().click();
    expect(api.cardAction).toHaveBeenCalledWith({
      threadId: THREAD,
      cardId: card.id,
      optionId: "dismiss",
    });
  });

  it("reads in the dark theme the app uses", async () => {
    // The app's default dark theme, applied as useTheme does.
    const root = document.documentElement;
    const build = buildThemeCssVariables(resolveThemePack(DEFAULT_THEME_STATE, "dark"), "dark");
    root.classList.add("dark");
    for (const [name, value] of Object.entries(build.variables)) {
      if (value.trim()) root.style.setProperty(name, value);
      appliedThemeVariables.push(name);
    }
    document.body.style.background = "var(--background)";
    await page.viewport(720, 640);
    await renderInApp(
      <MatesNoticeRow
        entryId="entry-1"
        notice={{ kind: "mates.card", payload: card }}
        threadId={THREAD}
      />,
    );
    await expect.element(page.getByRole("button", { name: "Create mate" })).toBeVisible();
    await page.screenshot({ path: "./__screenshots__/mate-proposal-card-dark.png" });
  });
});
