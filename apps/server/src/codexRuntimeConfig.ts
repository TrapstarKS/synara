// Process-scoped integration settings for the official Codex app-server.
import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { parse } from "smol-toml";
import { activeCodexProfile } from "./codexProcessEnv.ts";
import {
  compareCodexCliVersions,
  MINIMUM_CODEX_ASYNC_COMPACTION_CLI_VERSION,
} from "./provider/codexCliVersion.ts";
import { buildCodexMcpConfigOverrides } from "./agentGateway/mcpInjection.ts";

export const SYNARA_COMPETING_BROWSER_PLUGIN_NAMES = [
  "browser@openai-bundled",
  "chrome@openai-bundled",
  "computer-use@openai-bundled",
] as const;

export async function buildCodexRuntimeConfig(input: {
  readonly homePath: string;
  /** Present only for opted-in sessions with a known CLI version. */
  readonly compactionCliVersion?: string;
  readonly endpointUrl?: string;
}): Promise<{ readonly configOverrides: string[]; readonly gatewayMcpServerName?: string }> {
  const source = await fs
    .readFile(path.join(input.homePath, "config.toml"), "utf8")
    .catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    });
  const config = parse(source);
  const { plugins } = config;
  const names = new Set<string>(SYNARA_COMPETING_BROWSER_PLUGIN_NAMES);
  if (plugins && typeof plugins === "object" && !Array.isArray(plugins)) {
    for (const name of Object.keys(plugins)) {
      if (/^[a-z0-9][a-z0-9-]{5}-browser@local$/.test(name)) names.add(name);
    }
  }
  // CLI dotted keys are not TOML headers: quoting a segment would become part
  // of its literal name. These known plugin keys contain no dots or '='.
  const configOverrides = [...names].map((name) => `plugins.${name}.enabled=false`);
  // One app-server belongs to one session. Its native compactor owns the cut,
  // merge and cancellation, including across in-process gateway renewals.
  // Preserve explicit overrides, including a table with custom thresholds.
  if (
    input.compactionCliVersion &&
    // Only pass experimental flags to versions verified to recognize them.
    compareCodexCliVersions(
      input.compactionCliVersion,
      MINIMUM_CODEX_ASYNC_COMPACTION_CLI_VERSION,
    ) >= 0 &&
    ![config.features, activeCodexProfile(config)?.features].some(
      (features) =>
        features && typeof features === "object" && Object.hasOwn(features, "async_compaction"),
    )
  ) {
    configOverrides.push("features.async_compaction=true");
  }
  if (!input.endpointUrl) return { configOverrides };
  // A fresh namespace avoids merging an old stdio entry (including a project
  // entry) with our HTTP transport. No native user configuration is rewritten.
  const gatewayMcpServerName = `synara_${randomBytes(4).toString("hex")}`;
  configOverrides.push(...buildCodexMcpConfigOverrides(input.endpointUrl, gatewayMcpServerName));
  return { configOverrides, gatewayMcpServerName };
}
