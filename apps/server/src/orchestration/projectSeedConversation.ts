import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  PROJECT_SEED_CONVERSATION_PATH,
  ProjectSeedConversation,
  type ProjectSeedMessage,
} from "@synara/contracts";
import { Schema } from "effect";

const decodeSeedConversation = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProjectSeedConversation),
);

/** A missing, unreadable, or malformed seed file means the project has no opening conversation. */
export async function readProjectSeedConversation(
  workspaceRoot: string,
): Promise<ReadonlyArray<ProjectSeedMessage>> {
  try {
    const raw = await NodeFs.readFile(
      NodePath.join(workspaceRoot, PROJECT_SEED_CONVERSATION_PATH),
      "utf8",
    );
    return decodeSeedConversation(raw).messages.filter((message) => message.text.trim() !== "");
  } catch {
    return [];
  }
}
