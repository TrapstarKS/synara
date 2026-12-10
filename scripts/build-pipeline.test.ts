import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const turbo = fileURLToPath(new URL("../node_modules/turbo/bin/turbo", import.meta.url));
const execFileAsync = promisify(execFile);

/**
 * Every task `<package>#<task>` waits for. `turbo query` reads the same task
 * graph as `turbo run` without hashing inputs; a dry run hashes every input of
 * every task in the graph, several seconds of CPU per call.
 */
function taskDependencies(packageName: string, task: string): string[] {
  const query = `query { package(name: ${JSON.stringify(packageName)}) { tasks { items { fullName allDependencies { items { fullName } } } } } }`;
  const result = JSON.parse(
    execFileSync(process.execPath, [turbo, "query", query], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  ) as {
    data: {
      package: {
        tasks: {
          items: Array<{ fullName: string; allDependencies: { items: { fullName: string }[] } }>;
        };
      };
    };
  };
  const entry = result.data.package.tasks.items.find(
    (item) => item.fullName === `${packageName}#${task}`,
  );
  expect(entry, `${packageName}#${task}`).toBeDefined();
  return entry!.allDependencies.items.map((dependency) => dependency.fullName);
}

/** The cache hash turbo would give `<package>#build` under `env`. */
async function buildHash(packageName: string, env: NodeJS.ProcessEnv) {
  // --only leaves the dependencies' builds out of the graph, so turbo hashes
  // the inputs of one task instead of three. Environment handling is global.
  const { stdout } = await execFileAsync(
    process.execPath,
    [turbo, "run", "build", `--filter=${packageName}`, "--only", "--dry=json"],
    // The dry-run JSON lists every input file and exceeds Node's 1 MiB default.
    { cwd: repoRoot, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  const { tasks } = JSON.parse(stdout) as { tasks: Array<{ taskId: string; hash: string }> };
  return tasks.find((task) => task.taskId === `${packageName}#build`)?.hash;
}

describe("build pipeline", () => {
  it("runs source tests without compiling the production web/desktop bundles", () => {
    const dependencies = taskDependencies("@synara/cli", "test");
    expect(dependencies).toContain("@synara/contracts#build");
    expect(dependencies).not.toContain("@synara/web#build");
    expect(dependencies).not.toContain("@synara/desktop#build");
  });

  it("still builds the web client before packaging the server", () => {
    expect(taskDependencies("@synara/cli", "build")).toContain("@synara/web#build");
  });

  it("reuses builds across runtime port changes but invalidates the embedded publisher", async () => {
    const hash = (port: string, publisher: string) =>
      buildHash("@synara/desktop", {
        ...process.env,
        PORT: port,
        AZURE_TRUSTED_SIGNING_SUBJECT_DN: publisher,
      });

    const [original, otherPort, otherPublisher] = await Promise.all([
      hash("5733", "CN=Synara"),
      hash("5734", "CN=Synara"),
      hash("5733", "CN=Changed Publisher"),
    ]);
    expect(original).toBeTruthy();
    expect(otherPort).toBe(original);
    expect(otherPublisher).not.toBe(original);
  });
});
