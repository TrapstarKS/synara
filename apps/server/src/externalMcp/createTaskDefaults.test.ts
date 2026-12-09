import {
  ExternalMcpCreateTaskInput,
  type ExternalMcpBotBinding,
  type ModelSelection,
} from "@synara/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { GatewayToolError } from "../agentGateway/toolRuntime.ts";
import {
  resolveExternalCreateTask,
  resolveExternalCreateTaskProject,
} from "./createTaskDefaults.ts";

const request = (fields: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(ExternalMcpCreateTaskInput)({
    requestId: "req-1",
    prompt: "do it",
    ...fields,
  });

type Binding = Pick<
  ExternalMcpBotBinding,
  "projectId" | "defaults" | "envCeiling" | "runtimeCeiling"
>;
const binding = (overrides: Partial<Binding> = {}): Binding => ({
  projectId: "project-abc" as Binding["projectId"],
  defaults: {},
  envCeiling: "worktree",
  runtimeCeiling: "approval-required",
  ...overrides,
});
const projectDefault = {
  provider: "codex",
  instanceId: "codex",
  model: "gpt-5.5",
  options: { reasoningEffort: "medium" },
} as unknown as ModelSelection;

function errorCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof GatewayToolError) return error.code;
    throw error;
  }
  return undefined;
}

describe("external create_task contract (BOT-98)", () => {
  it("accepts a request with only requestId and prompt", () => {
    const parsed = request();
    expect(parsed.projectId).toBeUndefined();
    expect(parsed.provider).toBeUndefined();
    expect(parsed.model).toBeUndefined();
  });

  it("still rejects unknown fields", () => {
    expect(() => request({ projectID: "typo" })).toThrow();
  });
});

describe("resolveExternalCreateTaskProject", () => {
  it("prefers the input, then the only bound project", () => {
    expect(resolveExternalCreateTaskProject({ projectId: "p-in" as never }, [binding()])).toBe(
      "p-in",
    );
    expect(resolveExternalCreateTaskProject({}, [binding(), binding()])).toBe("project-abc");
  });

  it("asks for projectId without a binding or with several bound projects", () => {
    expect(errorCode(() => resolveExternalCreateTaskProject({}, []))).toBe("project_required");
    expect(
      errorCode(() =>
        resolveExternalCreateTaskProject({}, [
          binding(),
          binding({ projectId: "project-aws" as Binding["projectId"] }),
        ]),
      ),
    ).toBe("project_required");
  });
});

describe("resolveExternalCreateTask", () => {
  const resolve = (
    fields: Record<string, unknown>,
    bound: Binding | null,
    fallback: ModelSelection | null = null,
  ) =>
    resolveExternalCreateTask({
      request: request(fields),
      projectId: "project-abc",
      binding: bound,
      projectDefault: fallback,
    });

  it("uses the binding defaults over the project default", () => {
    const resolved = resolve(
      {},
      binding({
        defaults: {
          provider: "claudeAgent",
          instanceId: "claude_alt" as never,
          model: "claude-opus-5-5",
          options: { effort: "high" },
        },
      }),
      projectDefault,
    );
    expect(resolved.target).toEqual({
      provider: "claudeAgent",
      instanceId: "claude_alt",
      model: "claude-opus-5-5",
      options: { effort: "high" },
    });
    expect(resolved.environment).toBeUndefined();
    expect(resolved.runtimeMode).toBeUndefined();
  });

  it("lets the input override the binding, field by field within one provider", () => {
    const bound = binding({
      defaults: { provider: "claudeAgent", model: "claude-opus-5-5", options: { effort: "high" } },
    });
    expect(resolve({ model: "claude-sonnet-5-5" }, bound).target).toEqual({
      provider: "claudeAgent",
      model: "claude-sonnet-5-5",
      options: { effort: "high" },
    });
    // Another provider in the input never borrows the binding's model or options.
    expect(resolve({ provider: "codex" }, bound, projectDefault).target).toEqual({
      provider: "codex",
      instanceId: "codex",
      model: "gpt-5.5",
      options: { reasoningEffort: "medium" },
    });
  });

  it("falls back to the project's default model without a binding", () => {
    expect(resolve({}, null, projectDefault).target.model).toBe("gpt-5.5");
  });

  it("refuses with model_required when nothing supplies a model", () => {
    expect(errorCode(() => resolve({}, null))).toBe("model_required");
    expect(errorCode(() => resolve({ provider: "claudeAgent" }, binding(), projectDefault))).toBe(
      "model_required",
    );
  });

  it("refuses environment or runtime above the binding ceiling", () => {
    expect(errorCode(() => resolve({ environment: "local" }, binding(), projectDefault))).toBe(
      "runtime_denied",
    );
    expect(
      errorCode(() => resolve({ runtimeMode: "full-access" }, binding(), projectDefault)),
    ).toBe("runtime_denied");
    // A default above the ceiling is refused too.
    expect(
      errorCode(() => resolve({}, binding({ defaults: { runtimeMode: "auto" } }), projectDefault)),
    ).toBe("runtime_denied");
  });

  it("applies binding environment/runtime defaults within the ceiling", () => {
    const resolved = resolve(
      {},
      binding({
        envCeiling: "local",
        runtimeCeiling: "full-access",
        defaults: { environment: "local", runtimeMode: "full-access" },
      }),
      projectDefault,
    );
    expect(resolved.environment).toBe("local");
    expect(resolved.runtimeMode).toBe("full-access");
  });

  it("applies no ceiling without a caller binding", () => {
    expect(resolve({ runtimeMode: "full-access" }, null, projectDefault).runtimeMode).toBe(
      "full-access",
    );
  });
});
