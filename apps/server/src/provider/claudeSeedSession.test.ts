import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vitest";

import { readProjectSeedConversation } from "../orchestration/projectSeedConversation.ts";
import { claudeProjectKey, writeClaudeSeedSession } from "./claudeSeedSession.ts";

describe("claudeSeedSession", () => {
  it("matches the Claude CLI project directory key", () => {
    expect(claudeProjectKey("/Users/x/my.repo")).toBe("-Users-x-my-repo");
    // Expected value computed with the CLI's own `qc` from sdk.mjs.
    expect(claudeProjectKey(`/Users/x/${"a".repeat(250)}`)).toBe(
      `-Users-x-${"a".repeat(191)}-bai2wj`,
    );
  });

  it("writes a resumable chained transcript from the project's seed file", async () => {
    const root = await NodeFs.realpath(
      await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "seed-")),
    );
    const workspace = NodePath.join(root, "work");
    await NodeFs.mkdir(NodePath.join(workspace, ".synara"), { recursive: true });
    await NodeFs.writeFile(
      NodePath.join(workspace, ".synara/seed-conversation.json"),
      JSON.stringify({
        messages: [
          { role: "user", text: "Use pnpm here." },
          { role: "assistant", text: "Understood." },
          { role: "user", text: "  " },
        ],
      }),
    );
    const messages = await readProjectSeedConversation(workspace);
    expect(messages).toHaveLength(2);
    expect(await readProjectSeedConversation(root)).toEqual([]);

    const configDir = NodePath.join(root, "claude");
    const sessionId = "11111111-1111-4111-8111-111111111111";
    await writeClaudeSeedSession({ configDir, cwd: workspace, sessionId, messages });
    const file = NodePath.join(
      configDir,
      "projects",
      claudeProjectKey(workspace),
      `${sessionId}.jsonl`,
    );
    const entries = (await NodeFs.readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(entries.map((entry) => entry.type)).toEqual(["user", "assistant"]);
    expect(entries[0].parentUuid).toBeNull();
    expect(entries[1].parentUuid).toBe(entries[0].uuid);
    expect(entries[1].message.content).toEqual([{ type: "text", text: "Understood." }]);
    expect(entries.every((entry) => entry.sessionId === sessionId)).toBe(true);
    await NodeFs.rm(root, { recursive: true, force: true });
  });
});
