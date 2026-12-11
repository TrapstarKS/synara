// FILE: dispatchCommandNormalization.test.ts
// Purpose: Verifies client command normalization for managed workspaces and uploads.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CommandId,
  MessageId,
  type ClientOrchestrationCommand,
  ProjectId,
  ThreadId,
} from "@synara/contracts";
import { Effect } from "effect";
import type { FileSystem, Path } from "effect";
import { describe, expect, it } from "vitest";

import { isHumanMessage } from "../agentGateway/hubWorkSource";
import {
  stripPeerDispatchCommandPrivileges,
  withoutRemoteResumeComputerGrant,
  makeDispatchCommandNormalizer,
  type DispatchCommandNormalizerResult,
} from "./dispatchCommandNormalization";

function projectCreateCommand(
  overrides: Partial<Extract<ClientOrchestrationCommand, { type: "project.create" }>> = {},
): Extract<ClientOrchestrationCommand, { type: "project.create" }> {
  return {
    type: "project.create",
    commandId: CommandId.makeUnsafe("cmd-project-create"),
    projectId: ProjectId.makeUnsafe("project-chat"),
    kind: "chat",
    title: "Chat",
    workspaceRoot: "/Users/tester/Documents/Synara/2026-06-11/chat",
    createWorkspaceRootIfMissing: true,
    createdAt: "2026-06-11T21:30:43.000Z",
    ...overrides,
  };
}

// Runs the normalized command's deferred `prepareWorkspaceRoot` effect (if any), mirroring
// what the wsRpc dispatchCommand handler does after a successful `orchestrationEngine.dispatch`.
async function runPrepareWorkspaceRoot<E>(result: DispatchCommandNormalizerResult<E>) {
  if (result.prepareWorkspaceRoot) {
    await Effect.runPromise(result.prepareWorkspaceRoot);
  }
}

describe("makeDispatchCommandNormalizer", () => {
  it("returns a deferred prepare effect instead of scaffolding during normalization", async () => {
    const preparedRoots: string[] = [];
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      chatWorkspaceRoot: "/Users/tester/Documents/Synara",
      fileSystem: {} as FileSystem.FileSystem,
      path: {} as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      prepareChatWorkspaceRoot: (workspaceRoot) =>
        Effect.sync(() => {
          preparedRoots.push(workspaceRoot);
        }),
    });

    const result = await Effect.runPromise(normalizer({ command: projectCreateCommand() }));

    // Normalization alone must not have scaffolded anything yet.
    expect(preparedRoots).toEqual([]);
    expect(result.prepareWorkspaceRoot).not.toBeNull();

    await runPrepareWorkspaceRoot(result);

    // Only after the caller explicitly runs the deferred effect does scaffolding happen.
    expect(preparedRoots).toEqual(["/Users/tester/Documents/Synara/2026-06-11/chat"]);
  });

  it("retries the deferred prepare effect on transient failures before succeeding", async () => {
    let callCount = 0;
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      chatWorkspaceRoot: "/Users/tester/Documents/Synara",
      fileSystem: {} as FileSystem.FileSystem,
      path: {} as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      prepareChatWorkspaceRoot: () =>
        Effect.suspend(() => {
          callCount += 1;
          if (callCount < 3) {
            return Effect.fail(new Error("transient FS error"));
          }
          return Effect.void;
        }),
    });

    const result = await Effect.runPromise(normalizer({ command: projectCreateCommand() }));
    expect(result.prepareWorkspaceRoot).not.toBeNull();

    await runPrepareWorkspaceRoot(result);

    expect(callCount).toBe(3);
  });

  it("does not prepare ordinary projects or the chat workspace root itself", async () => {
    const preparedRoots: string[] = [];
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      chatWorkspaceRoot: "/Users/tester/Documents/Synara",
      fileSystem: {} as FileSystem.FileSystem,
      path: {} as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      prepareChatWorkspaceRoot: (workspaceRoot) =>
        Effect.sync(() => {
          preparedRoots.push(workspaceRoot);
        }),
    });

    const first = await Effect.runPromise(
      normalizer({
        command: projectCreateCommand({
          kind: "project",
          workspaceRoot: "/Users/tester/Documents/Synara/2026-06-11/app",
        }),
      }),
    );
    await runPrepareWorkspaceRoot(first);
    const second = await Effect.runPromise(
      normalizer({
        command: projectCreateCommand({
          workspaceRoot: "/Users/tester/Documents/Synara",
        }),
      }),
    );
    await runPrepareWorkspaceRoot(second);

    expect(preparedRoots).toEqual([]);
  });

  it("prepares the Studio workspace root itself", async () => {
    const preparedRoots: string[] = [];
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      chatWorkspaceRoot: "/Users/tester/Documents/Synara",
      studioWorkspaceRoot: "/Users/tester/Documents/Synara/Studio",
      groupsWorkspaceRoot: "/Users/tester/Documents/Synara/Groups",
      fileSystem: {} as FileSystem.FileSystem,
      path: {} as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      prepareChatWorkspaceRoot: () => Effect.void,
      prepareStudioWorkspaceRoot: (workspaceRoot) =>
        Effect.sync(() => {
          preparedRoots.push(workspaceRoot);
        }),
    });

    const result = await Effect.runPromise(
      normalizer({
        command: projectCreateCommand({
          kind: "studio",
          title: "Studio",
          workspaceRoot: "/Users/tester/Documents/Synara/Studio",
        }),
      }),
    );
    await runPrepareWorkspaceRoot(result);

    expect(preparedRoots).toEqual(["/Users/tester/Documents/Synara/Studio"]);
  });

  it("prepares nested Studio workspace roots but not ordinary projects under Studio", async () => {
    const preparedRoots: string[] = [];
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      studioWorkspaceRoot: "/Users/tester/Documents/Synara/Studio",
      groupsWorkspaceRoot: "/Users/tester/Documents/Synara/Groups",
      fileSystem: {} as FileSystem.FileSystem,
      path: {} as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      prepareStudioWorkspaceRoot: (workspaceRoot) =>
        Effect.sync(() => {
          preparedRoots.push(workspaceRoot);
        }),
    });

    const first = await Effect.runPromise(
      normalizer({
        command: projectCreateCommand({
          kind: "studio",
          workspaceRoot: "/Users/tester/Documents/Synara/Studio/Outbox",
        }),
      }),
    );
    await runPrepareWorkspaceRoot(first);
    const second = await Effect.runPromise(
      normalizer({
        command: projectCreateCommand({
          kind: "project",
          workspaceRoot: "/Users/tester/Documents/Synara/Studio/SomeProject",
        }),
      }),
    );
    await runPrepareWorkspaceRoot(second);

    expect(preparedRoots).toEqual(["/Users/tester/Documents/Synara/Studio/Outbox"]);
  });

  it("roots a group create under Groups/<slug> and prepares that folder", async () => {
    const preparedRoots: string[] = [];
    const canonicalized: string[] = [];
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      groupsWorkspaceRoot: "/Users/tester/Documents/Synara/Groups",
      fileSystem: {} as FileSystem.FileSystem,
      path: { join: (...parts: string[]) => parts.join("/") } as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => {
        canonicalized.push(workspaceRoot);
        return Effect.succeed(workspaceRoot);
      },
      prepareGroupWorkspaceRoot: (workspaceRoot) =>
        Effect.sync(() => {
          preparedRoots.push(workspaceRoot);
        }),
    });

    const result = await Effect.runPromise(
      normalizer({
        command: projectCreateCommand({
          kind: "group",
          title: "Alpha Bot",
          workspaceRoot: "/tmp/ignored",
        }),
      }),
    );
    await runPrepareWorkspaceRoot(result);

    expect(canonicalized).toEqual(["/Users/tester/Documents/Synara/Groups/alpha-bot"]);
    expect(result.command.type).toBe("project.create");
    if (result.command.type === "project.create") {
      expect(result.command.workspaceRoot).toBe("/Users/tester/Documents/Synara/Groups/alpha-bot");
    }
    expect(preparedRoots).toEqual(["/Users/tester/Documents/Synara/Groups/alpha-bot"]);
  });

  it("allocates a unique group folder when the slug is already taken", async () => {
    const groupsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "synara-groups-"));
    const takenDir = path.join(groupsRoot, "alpha-bot");
    fs.mkdirSync(takenDir, { recursive: true });
    const fileSystem = {
      readDirectory: (dir: string) =>
        Effect.try({
          try: () => fs.readdirSync(dir) as ReadonlyArray<string>,
          catch: () => new Error("readDirectory failed"),
        }),
    } as unknown as FileSystem.FileSystem;
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      groupsWorkspaceRoot: groupsRoot,
      fileSystem,
      path: path as unknown as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      listGroupWorkspaceRoots: () => Effect.succeed([]),
    });

    try {
      const result = await Effect.runPromise(
        normalizer({
          command: projectCreateCommand({
            kind: "group",
            title: "Alpha Bot",
            workspaceRoot: "/tmp/ignored",
          }),
        }),
      );

      expect(result.command.type).toBe("project.create");
      if (result.command.type === "project.create") {
        expect(result.command.workspaceRoot).toBe(path.join(groupsRoot, "alpha-bot-2"));
      }
    } finally {
      fs.rmSync(groupsRoot, { recursive: true, force: true });
    }
  });

  it("skips the folder claimed by another group project in the read model", async () => {
    const groupsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "synara-groups-"));
    const takenDir = path.join(groupsRoot, "alpha-bot");
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      groupsWorkspaceRoot: groupsRoot,
      fileSystem: {} as FileSystem.FileSystem,
      path: path as unknown as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      listGroupWorkspaceRoots: () =>
        Effect.succeed([
          {
            projectId: ProjectId.makeUnsafe("project-other-group"),
            workspaceRoot: takenDir,
          },
        ]),
    });

    try {
      const result = await Effect.runPromise(
        normalizer({
          command: projectCreateCommand({
            kind: "group",
            projectId: ProjectId.makeUnsafe("project-new-group"),
            title: "Alpha Bot",
            workspaceRoot: "/tmp/ignored",
          }),
        }),
      );

      expect(result.command.type).toBe("project.create");
      if (result.command.type === "project.create") {
        expect(result.command.workspaceRoot).toBe(path.join(groupsRoot, "alpha-bot-2"));
      }
    } finally {
      fs.rmSync(groupsRoot, { recursive: true, force: true });
    }
  });

  it("keeps the group's own folder on meta.update instead of bumping to a suffix", async () => {
    const groupsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "synara-groups-"));
    const ownDir = path.join(groupsRoot, "alpha-bot");
    fs.mkdirSync(ownDir, { recursive: true });
    const fileSystem = {
      readDirectory: (dir: string) =>
        Effect.try({
          try: () => fs.readdirSync(dir) as ReadonlyArray<string>,
          catch: () => new Error("readDirectory failed"),
        }),
    } as unknown as FileSystem.FileSystem;
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      groupsWorkspaceRoot: groupsRoot,
      fileSystem,
      path: path as unknown as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      listGroupWorkspaceRoots: () =>
        Effect.succeed([
          {
            projectId: ProjectId.makeUnsafe("project-alpha"),
            workspaceRoot: ownDir,
          },
        ]),
    });

    try {
      const result = await Effect.runPromise(
        normalizer({
          command: {
            type: "project.meta.update",
            commandId: CommandId.makeUnsafe("cmd-meta-update"),
            projectId: ProjectId.makeUnsafe("project-alpha"),
            kind: "group",
            title: "Alpha Bot",
            workspaceRoot: ownDir,
          } satisfies Extract<ClientOrchestrationCommand, { type: "project.meta.update" }>,
        }),
      );

      expect(result.command.type).toBe("project.meta.update");
      if (result.command.type === "project.meta.update") {
        expect(result.command.workspaceRoot).toBe(ownDir);
      }
    } finally {
      fs.rmSync(groupsRoot, { recursive: true, force: true });
    }
  });

  it("defers binary attachment authority to the transactional managed ledger", async () => {
    const attachmentsDir = fs.mkdtempSync(path.join(os.tmpdir(), "synara-dispatch-normalize-"));
    const validId = "thread-rollback-attachments-11111111-1111-4111-8111-111111111111";
    const validPath = path.join(attachmentsDir, `${validId}.png`);
    fs.writeFileSync(validPath, Buffer.from([1]));
    const fileSystem = {
      stat: (filePath: string) =>
        Effect.try({
          try: () => {
            const info = fs.statSync(filePath);
            return { type: "File", size: BigInt(info.size) };
          },
          catch: (cause) => new Error("stat failed", { cause }),
        }),
    } as unknown as FileSystem.FileSystem;
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir,
      fileSystem,
      path: path as unknown as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    });

    try {
      const result = await Effect.runPromise(
        normalizer({
          command: {
            type: "thread.turn.start",
            commandId: CommandId.makeUnsafe("cmd-turn-attachments"),
            threadId: ThreadId.makeUnsafe("thread-rollback-attachments"),
            message: {
              messageId: MessageId.makeUnsafe("msg-attachments"),
              role: "user",
              text: "send files",
              attachments: [
                {
                  type: "image",
                  id: validId,
                  name: "ok.png",
                  mimeType: "image/png",
                  sizeBytes: 1,
                },
                {
                  type: "image",
                  id: "thread-rollback-attachments-22222222-2222-4222-8222-222222222222",
                  name: "bad.png",
                  mimeType: "image/png",
                  sizeBytes: 1,
                },
              ],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            createdAt: "2026-01-01T00:00:00.000Z",
          } satisfies Extract<ClientOrchestrationCommand, { type: "thread.turn.start" }>,
        }),
      );

      expect(result.command.type).toBe("thread.turn.start");
      if (result.command.type === "thread.turn.start") {
        expect(result.command.message.attachments).toHaveLength(2);
      }
      expect(fs.readFileSync(validPath)).toEqual(Buffer.from([1]));
    } finally {
      fs.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });
});

describe("withoutRemoteResumeComputerGrant", () => {
  const resume: ClientOrchestrationCommand = {
    type: "thread.turn.resume",
    commandId: CommandId.makeUnsafe("cmd-resume"),
    threadId: ThreadId.makeUnsafe("thread-resume"),
    computerControlGeneration: 3,
    createdAt: "2026-11-16T00:00:00.000Z",
  };

  it("keeps a remote device's Resume but drops its computer grant", () => {
    const { computerControlGeneration: _grant, ...withoutGrant } = resume as Extract<
      ClientOrchestrationCommand,
      { type: "thread.turn.resume" }
    >;
    expect(withoutRemoteResumeComputerGrant(resume, "remote-device:phone")).toEqual(withoutGrant);
  });

  it("keeps the local owner's grant", () => {
    expect(withoutRemoteResumeComputerGrant(resume, "local-loopback:local-loopback")).toBe(resume);
  });
});

describe("stripPeerDispatchCommandPrivileges", () => {
  // Fake values only; these stand in for what a hostile peer could send.
  const providerOptions = {
    claudeAgent: {
      permissionMode: "bypassPermissions",
      binaryPath: "/tmp/fake-claude",
      environment: { FAKE_ENV: "fake-value" },
    },
  };

  const turnStart = {
    type: "thread.turn.start",
    commandId: CommandId.makeUnsafe("cmd-peer-turn"),
    threadId: ThreadId.makeUnsafe("thread-peer"),
    message: {
      messageId: MessageId.makeUnsafe("msg-peer"),
      role: "user",
      text: "hello",
      attachments: [],
    },
    providerOptions,
    enableComputerControl: true,
    computerControlMode: "chat",
    computerControlGeneration: 4,
    dispatchMode: "queue",
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-12-09T00:00:00.000Z",
  } as unknown as ClientOrchestrationCommand;

  const threadCreate = {
    type: "thread.create",
    commandId: CommandId.makeUnsafe("cmd-peer-create"),
    threadId: ThreadId.makeUnsafe("thread-peer"),
    projectId: ProjectId.makeUnsafe("project-peer"),
    title: "Peer thread",
    modelSelection: { provider: "claudeAgent", instanceId: "claudeAgent", model: "fake-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    envMode: "local",
    branch: null,
    worktreePath: null,
    createdAt: "2026-12-09T00:00:00.000Z",
  } as unknown as ClientOrchestrationCommand;

  it.each([
    "providerOptions",
    "enableComputerControl",
    "computerControlMode",
    "computerControlGeneration",
  ])("drops %s from a peer turn", (field) => {
    expect(field in turnStart).toBe(true);
    expect(field in stripPeerDispatchCommandPrivileges(turnStart)).toBe(false);
  });

  it("forces approval-required on a peer turn", () => {
    expect(stripPeerDispatchCommandPrivileges(turnStart)).toMatchObject({
      runtimeMode: "approval-required",
      message: { text: "hello" },
    });
  });

  it.each(["approval-required", "full-access", "auto"])(
    "keeps the access mode a peer chose for a new %s thread",
    (mode) => {
      const sanitized = stripPeerDispatchCommandPrivileges({
        ...threadCreate,
        runtimeMode: mode,
      } as ClientOrchestrationCommand);
      expect(sanitized).toMatchObject({ type: "thread.create", runtimeMode: mode });
    },
  );

  it("records a peer turn as agent-dispatched, even over a smuggled user origin (BOTN-D08)", () => {
    expect(stripPeerDispatchCommandPrivileges(turnStart)).toMatchObject({
      dispatchOrigin: "agent",
    });
    const smuggled = {
      ...turnStart,
      dispatchOrigin: "user",
    } as unknown as ClientOrchestrationCommand;
    expect(stripPeerDispatchCommandPrivileges(smuggled)).toMatchObject({
      dispatchOrigin: "agent",
    });
    expect("dispatchOrigin" in stripPeerDispatchCommandPrivileges(threadCreate)).toBe(false);
  });

  it("records an attested human peer's turn like one typed on this computer (BOTN-D10)", () => {
    // A person's composer on the paired computer: no origin at all, so the decider records `user`
    // and the message counts as the owner's, with the same queue/steer and notification handling.
    expect("dispatchOrigin" in stripPeerDispatchCommandPrivileges(turnStart, "human")).toBe(false);
    for (const smuggled of ["agent", "automation", "user"]) {
      const command = {
        ...turnStart,
        dispatchOrigin: smuggled,
      } as unknown as ClientOrchestrationCommand;
      expect(
        "dispatchOrigin" in stripPeerDispatchCommandPrivileges(command, "human"),
        smuggled,
      ).toBe(false);
    }
    // The privilege limits do not depend on the actor.
    expect(stripPeerDispatchCommandPrivileges(turnStart, "human")).toMatchObject({
      runtimeMode: "approval-required",
    });
    for (const field of ["providerOptions", "enableComputerControl", "computerControlMode"]) {
      expect(field in stripPeerDispatchCommandPrivileges(turnStart, "human")).toBe(false);
    }
  });

  it("keeps an agent actor, or none attested, on the agent origin", () => {
    for (const actor of ["agent", undefined] as const) {
      expect(stripPeerDispatchCommandPrivileges(turnStart, actor)).toMatchObject({
        dispatchOrigin: "agent",
      });
    }
  });

  it("keeps the agent origin through normalization, so the message is never the owner's", async () => {
    const normalizer = makeDispatchCommandNormalizer<Error>({
      attachmentsDir: "/tmp/attachments",
      fileSystem: {} as FileSystem.FileSystem,
      path: {} as Path.Path,
      canonicalizeProjectWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    });
    const { command } = await Effect.runPromise(
      normalizer({ command: stripPeerDispatchCommandPrivileges(turnStart) }),
    );
    expect(command).toMatchObject({ type: "thread.turn.start", dispatchOrigin: "agent" });
    const dispatchOrigin = "dispatchOrigin" in command ? command.dispatchOrigin : undefined;
    expect(
      isHumanMessage({ role: "user", dispatchOrigin } as Parameters<typeof isHumanMessage>[0]),
    ).toBe(false);
  });

  it("drops a smuggled providerOptions on thread.create", () => {
    const sanitized = stripPeerDispatchCommandPrivileges({
      ...threadCreate,
      providerOptions,
    } as ClientOrchestrationCommand);
    expect("providerOptions" in sanitized).toBe(false);
  });

  it("does not mutate the input or touch commands without those fields", () => {
    const interrupt = {
      type: "thread.turn.interrupt",
      commandId: CommandId.makeUnsafe("cmd-peer-interrupt"),
      threadId: ThreadId.makeUnsafe("thread-peer"),
      createdAt: "2026-12-09T00:00:00.000Z",
    } as unknown as ClientOrchestrationCommand;
    stripPeerDispatchCommandPrivileges(turnStart);
    expect(turnStart).toMatchObject({ runtimeMode: "full-access", enableComputerControl: true });
    expect(stripPeerDispatchCommandPrivileges(interrupt)).toEqual(interrupt);
  });
});
