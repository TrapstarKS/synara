import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { agentGatewayCapabilitiesFor, captureAgentGatewayCapabilityInput } from "./sessionLease.ts";

const SESSION_START_INPUT = "input";

interface LeaseSiteExpectation {
  readonly file: string;
  readonly capabilityArguments: readonly string[];
}

const LEASE_SITES: readonly LeaseSiteExpectation[] = [
  { file: "AntigravityAdapter.ts", capabilityArguments: [SESSION_START_INPUT] },
  { file: "ClaudeAdapter.ts", capabilityArguments: [SESSION_START_INPUT] },
  {
    file: "CodexAdapter.ts",
    capabilityArguments: ["capabilityInput ?? AGENT_GATEWAY_NO_CAPABILITIES"],
  },
  { file: "CursorAdapter.ts", capabilityArguments: [SESSION_START_INPUT] },
  { file: "DevinAdapter.ts", capabilityArguments: [SESSION_START_INPUT] },
  { file: "DroidAdapter.ts", capabilityArguments: [SESSION_START_INPUT] },
  { file: "GrokAdapter.ts", capabilityArguments: [SESSION_START_INPUT] },
  { file: "OmpAdapter.ts", capabilityArguments: [SESSION_START_INPUT] },
  { file: "OpenCodeAdapter.ts", capabilityArguments: [SESSION_START_INPUT] },
  {
    file: "PiAdapter.ts",
    capabilityArguments: ["context.gatewayCapabilityInput", SESSION_START_INPUT],
  },
];

const ADAPTER_SOURCE_ROOT = new URL("../provider/Layers/", import.meta.url);

function readAdapterSource(file: string): string {
  return readFileSync(fileURLToPath(new URL(file, ADAPTER_SOURCE_ROOT)), "utf8");
}

function stripLineComments(source: string): string {
  return source
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");
}

function splitArguments(argumentList: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let current = "";
  for (const character of argumentList) {
    if (quote !== undefined) {
      current += character;
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      current += character;
      continue;
    }
    if (character === "(" || character === "[" || character === "{") depth += 1;
    if (character === ")" || character === "]" || character === "}") depth -= 1;
    if (character === "," && depth === 0) {
      args.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  if (current.trim().length > 0) args.push(current.trim());
  return args;
}

function capabilityArgumentsIn(source: string): string[] {
  const withoutComments = stripLineComments(source);
  const calls = [...withoutComments.matchAll(/(?:acquire|prepare)AgentGatewaySessionLease\(/g)];
  const call = "AgentGatewaySessionLease(";
  const capabilityArguments: string[] = [];
  let cursor = calls.shift()?.index ?? -1;
  while (cursor !== -1) {
    let depth = 1;
    let index = withoutComments.indexOf("(", cursor) + 1;
    const start = index;
    while (index < withoutComments.length && depth > 0) {
      const character = withoutComments[index];
      if (character === "(") depth += 1;
      if (character === ")") depth -= 1;
      index += 1;
    }
    expect(depth, `unbalanced ${call} call`).toBe(0);
    const args = splitArguments(withoutComments.slice(start, index - 1));
    expect(
      args.length,
      `expected capability input, got: ${args.join(" | ")}`,
    ).toBeGreaterThanOrEqual(4);
    expect(args.length).toBeLessThanOrEqual(5);
    capabilityArguments.push(args[3]!.replace(/\s+/g, " "));
    cursor = calls.shift()?.index ?? -1;
  }
  return capabilityArguments;
}

describe("agent gateway lease call sites", () => {
  it("covers every provider adapter that acquires a gateway lease", () => {
    const adapters = readdirSync(ADAPTER_SOURCE_ROOT).filter(
      (file) =>
        file.endsWith("Adapter.ts") &&
        readAdapterSource(file).match(/(?:acquire|prepare)AgentGatewaySessionLease\(/),
    );
    expect(LEASE_SITES.map((site) => site.file).toSorted()).toEqual(adapters.toSorted());
  });

  it.each(LEASE_SITES)("$file passes the session-start capability facts", (site) => {
    const source = readAdapterSource(site.file);
    expect(capabilityArgumentsIn(source)).toEqual(site.capabilityArguments);
  });

  it.each(
    LEASE_SITES.flatMap((site) =>
      site.capabilityArguments
        .filter((argument) => argument.startsWith("context."))
        .map((argument) => ({ file: site.file, field: argument.slice("context.".length) })),
    ),
  )("$file captures $field from the start input for its re-lease", ({ file, field }) => {
    expect(readAdapterSource(file)).toContain(
      `${field}: captureAgentGatewayCapabilityInput(input)`,
    );
  });

  it("hands the Codex app-server manager the same captured facts", () => {
    expect(readAdapterSource("CodexAdapter.ts")).toContain(
      "agentGatewayCapabilityInput: captureAgentGatewayCapabilityInput(input)",
    );
  });

  it("preserves Pi's prepared connector policy when rotating its credential", () => {
    expect(readAdapterSource("PiAdapter.ts")).toMatch(
      /context\.gatewayCapabilityInput,\s*outgoingLease\.connectorIds,/,
    );
  });

  it("grants computer control through every carrier a site uses", () => {
    const enabled = { enableComputerControl: true, cwd: "/tmp/project" };
    expect(agentGatewayCapabilitiesFor(enabled)).toContain("computer:control");
    expect(agentGatewayCapabilitiesFor(captureAgentGatewayCapabilityInput(enabled))).toContain(
      "computer:control",
    );

    const disabled = { enableComputerControl: false, cwd: "/tmp/project" };
    expect(agentGatewayCapabilitiesFor(disabled)).toEqual([]);
    expect(agentGatewayCapabilitiesFor(captureAgentGatewayCapabilityInput(disabled))).toEqual([]);
    expect(agentGatewayCapabilitiesFor(captureAgentGatewayCapabilityInput({}))).toEqual([]);
  });
});
