import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import type { ProjectSeedMessage } from "@synara/contracts";

const MAX_PROJECT_KEY_LENGTH = 200;

/**
 * Claude Code's directory name for a working directory under `projects/`.
 * Mirrors the CLI (sdk.mjs `qc`): non-alphanumerics become "-", and long keys are
 * cut and suffixed with a 32-bit string hash so they stay unique.
 */
export function claudeProjectKey(cwd: string): string {
  const key = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (key.length <= MAX_PROJECT_KEY_LENGTH) return key;
  let hash = 0;
  for (let index = 0; index < cwd.length; index++) {
    hash = ((hash << 5) - hash + cwd.charCodeAt(index)) | 0;
  }
  return `${key.slice(0, MAX_PROJECT_KEY_LENGTH)}-${Math.abs(hash).toString(36)}`;
}

/**
 * Writes `messages` as a native Claude session so `resume: sessionId` starts the
 * thread with them already in its history. The turns are never shown in Synara.
 */
export async function writeClaudeSeedSession(input: {
  readonly configDir: string | undefined;
  readonly cwd: string;
  readonly sessionId: string;
  readonly messages: ReadonlyArray<ProjectSeedMessage>;
}): Promise<void> {
  // The CLI keys sessions by its real working directory (process.cwd()), NFC on macOS.
  const realCwd = await NodeFs.realpath(input.cwd);
  const cwd = process.platform === "darwin" ? realCwd.normalize("NFC") : realCwd;
  const configDir = input.configDir?.trim() || NodePath.join(NodeOs.homedir(), ".claude");
  const directory = NodePath.join(configDir, "projects", claudeProjectKey(cwd));
  const timestamp = new Date().toISOString();
  let parentUuid: string | null = null;
  const lines = input.messages.map((message) => {
    const uuid = NodeCrypto.randomUUID();
    const entry = {
      parentUuid,
      isSidechain: false,
      type: message.role,
      uuid,
      timestamp,
      userType: "external",
      entrypoint: "sdk-ts",
      cwd,
      sessionId: input.sessionId,
      message:
        message.role === "user"
          ? { role: "user", content: message.text }
          : {
              id: `msg_seed_${uuid.replaceAll("-", "")}`,
              type: "message",
              role: "assistant",
              model: "<synthetic>",
              content: [{ type: "text", text: message.text }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
    };
    parentUuid = uuid;
    return JSON.stringify(entry);
  });
  await NodeFs.mkdir(directory, { recursive: true });
  await NodeFs.writeFile(
    NodePath.join(directory, `${input.sessionId}.jsonl`),
    `${lines.join("\n")}\n`,
    { flag: "wx" },
  );
}
