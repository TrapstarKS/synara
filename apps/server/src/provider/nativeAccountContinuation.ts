import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";

import type { ProviderStartOptions } from "@synara/contracts";

import { resolveActiveCodexHomeWritePath } from "../codexHomePaths.ts";
import { buildClaudeInstanceProcessEnv } from "./claudeEnvironment.ts";
import { claudeProjectKey } from "./claudeSeedSession.ts";

interface AccountScope {
  readonly providerInstanceId: string;
  readonly providerOptions?: ProviderStartOptions;
}

export interface NativeAccountContinuationInput {
  readonly provider: "codex" | "claudeAgent";
  readonly resumeCursor: unknown;
  readonly source: AccountScope;
  readonly target: AccountScope;
  readonly cwd?: string;
  readonly homeDir: string;
  readonly stateDir: string;
}

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;
const MAX_TRANSFER_BYTES = 512 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 100_000;
const MAX_SESSION_FILES = 4_096;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sessionId(input: NativeAccountContinuationInput): string {
  const cursor = input.resumeCursor;
  if (cursor === null || typeof cursor !== "object") {
    throw new Error("This account cannot be switched because its native session is missing.");
  }
  const value = cursor as Record<string, unknown>;
  const id = input.provider === "codex" ? value.threadId : (value.resume ?? value.sessionId);
  if (typeof id !== "string" || !SESSION_ID.test(id)) {
    throw new Error("This account cannot be switched because its native session ID is invalid.");
  }
  return id;
}

function accountHome(input: NativeAccountContinuationInput, scope: AccountScope): string {
  if (input.provider === "codex") {
    const options = scope.providerOptions?.codex;
    return path.resolve(
      resolveActiveCodexHomeWritePath({
        env: { ...process.env, ...options?.environment },
        ...(options?.homePath ? { homePath: options.homePath } : {}),
        ...(options?.shadowHomePath ? { shadowHomePath: options.shadowHomePath } : {}),
        ...(options?.accountId ? { accountId: options.accountId } : {}),
      }),
    );
  }
  const options = scope.providerOptions?.claudeAgent;
  const env = buildClaudeInstanceProcessEnv(options?.homePath, options?.environment, {
    homeDir: input.homeDir,
    isolationRootDir: input.stateDir,
    providerInstanceId: scope.providerInstanceId,
  });
  return path.resolve(
    env.CLAUDE_CONFIG_DIR?.trim() || path.join(env.HOME || input.homeDir, ".claude"),
  );
}

async function entries(directory: string) {
  try {
    const stat = await fs.lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("Native session storage contains an unsafe directory.");
    }
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

async function findTranscript(
  home: string,
  provider: NativeAccountContinuationInput["provider"],
  id: string,
) {
  const matches: string[] = [];
  let visited = 0;
  const walk = async (directory: string, depth: number): Promise<void> => {
    for (const entry of await entries(directory)) {
      if (++visited > MAX_DIRECTORY_ENTRIES) {
        throw new Error("Native session storage is too large to search safely.");
      }
      const filename = path.join(directory, entry.name);
      const matchesName =
        provider === "claudeAgent"
          ? entry.name === `${id}.jsonl`
          : entry.name.startsWith("rollout-") && entry.name.endsWith(`-${id}.jsonl`);
      if (matchesName) {
        if (!entry.isFile()) throw new Error("Native session transcript is not a regular file.");
        matches.push(filename);
      } else if (depth > 0 && entry.isDirectory()) {
        await walk(filename, depth - 1);
      }
    }
  };
  if (provider === "claudeAgent") {
    await walk(path.join(home, "projects"), 1);
  } else {
    await walk(path.join(home, "sessions"), 3);
    await walk(path.join(home, "archived_sessions"), 3);
  }
  if (matches.length > 1) {
    throw new Error(
      "Native session has multiple saved copies; resolve them before switching accounts.",
    );
  }
  return matches[0];
}

async function readRegularFile(filename: string): Promise<Buffer> {
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_TRANSCRIPT_BYTES) {
    throw new Error("Native session file is unsafe or too large to transfer.");
  }
  const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size !== stat.size || opened.ino !== stat.ino) {
      throw new Error("Native session changed while preparing the account switch.");
    }
    const content = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
      if (bytesRead === 0) {
        throw new Error("Native session changed while preparing the account switch.");
      }
      offset += bytesRead;
    }
    const settled = await handle.stat();
    if (settled.size !== opened.size || settled.mtimeMs !== opened.mtimeMs) {
      throw new Error("Native session changed while preparing the account switch.");
    }
    return content;
  } finally {
    await handle.close();
  }
}

async function ensureDirectory(home: string, directory: string): Promise<void> {
  const relative = path.relative(home, directory);
  if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error("Native session path escaped its account storage.");
  }
  let current = home;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      await fs.mkdir(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error("Native session storage contains an unsafe directory.");
    }
  }
}

/** Copy only one stopped native conversation; each account keeps its own credentials and settings. */
export async function transferNativeAccountContinuation(
  input: NativeAccountContinuationInput,
): Promise<void> {
  const id = sessionId(input);
  const sourceHome = await fs.realpath(accountHome(input, input.source));
  const sourceFile = await findTranscript(sourceHome, input.provider, id);
  if (!sourceFile) {
    throw new Error(
      "The original account's native session could not be found; the account was not changed.",
    );
  }
  const targetPath = accountHome(input, input.target);
  await fs.mkdir(targetPath, { recursive: true, mode: 0o700 });
  const targetHome = await fs.realpath(targetPath);
  if (sourceHome === targetHome) return;
  const existingTarget = await findTranscript(targetHome, input.provider, id);
  let targetFile = existingTarget ?? path.join(targetHome, path.relative(sourceHome, sourceFile));
  if (!existingTarget && input.provider === "claudeAgent" && input.cwd) {
    const realCwd = await fs.realpath(input.cwd);
    const cwd = process.platform === "darwin" ? realCwd.normalize("NFC") : realCwd;
    targetFile = path.join(targetHome, "projects", claudeProjectKey(cwd), `${id}.jsonl`);
  }

  const files: Array<{ source: string; target: string }> = [];
  if (input.provider === "claudeAgent") {
    const sourceAux = path.join(path.dirname(sourceFile), id);
    const targetAux = path.join(path.dirname(targetFile), id);
    let visited = 0;
    const collect = async (directory: string, relative: string, depth: number): Promise<void> => {
      for (const entry of await entries(directory)) {
        if (++visited > MAX_SESSION_FILES || depth === 0 || entry.isSymbolicLink()) {
          throw new Error(
            "Native session auxiliary files are unsafe or exceed the transfer limit.",
          );
        }
        const child = path.join(relative, entry.name);
        if (entry.isDirectory()) await collect(path.join(directory, entry.name), child, depth - 1);
        else if (entry.isFile())
          files.push({ source: path.join(sourceAux, child), target: path.join(targetAux, child) });
        else throw new Error("Native session auxiliary file is not a regular file.");
      }
    };
    await collect(sourceAux, "", 8);
  }
  // Publish the main transcript last, after all referenced tool outputs are available.
  files.push({ source: sourceFile, target: targetFile });
  const pending: Array<{ target: string; content: Buffer; previousHash?: string }> = [];
  let transferBytes = 0;
  for (const file of files) {
    const content = await readRegularFile(file.source);
    transferBytes += content.length;
    if (transferBytes > MAX_TRANSFER_BYTES)
      throw new Error("Native session exceeds the account-transfer size limit.");
    await ensureDirectory(targetHome, path.dirname(file.target));
    let previous: Buffer | undefined;
    try {
      previous = await readRegularFile(file.target);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (previous !== undefined) {
      if (
        previous.length > content.length ||
        !content.subarray(0, previous.length).equals(previous)
      ) {
        throw new Error(
          "The target account has a different version of this native session; its history was not overwritten.",
        );
      }
      if (previous.length === content.length) continue;
    }
    pending.push({
      target: file.target,
      content,
      ...(previous !== undefined
        ? { previousHash: createHash("sha256").update(previous).digest("hex") }
        : {}),
    });
  }
  for (const file of pending) {
    const temporary = path.join(path.dirname(file.target), `.synara-session-${randomUUID()}.tmp`);
    try {
      await fs.writeFile(temporary, file.content, { flag: "wx", mode: 0o600 });
      if (file.previousHash === undefined) {
        // An independently created target must never be replaced by this snapshot.
        await fs.link(temporary, file.target);
      } else {
        const current = await readRegularFile(file.target);
        if (createHash("sha256").update(current).digest("hex") !== file.previousHash) {
          throw new Error("The target native session changed during the account switch.");
        }
        await fs.rename(temporary, file.target);
      }
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
}
