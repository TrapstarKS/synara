import { execFile } from "node:child_process";

// Exit codes from gmail-source.py; the helper never reports anything but this class.
const GMAIL_FAILURES = { 3: "auth_expired", 4: "transient", 5: "not_connected" };

class SourceReadError extends Error {
  constructor(exitCode) {
    super("Source read failed; verify its local credentials and configuration");
    this.exitCode = exitCode;
  }
}

export async function runJson(command, args, input) {
  try {
    return await new Promise((resolve, reject) => {
      const child = execFile(
        command,
        args,
        {
          encoding: "utf8",
          timeout: 45_000,
          killSignal: "SIGKILL",
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        },
        (error, output) => {
          if (error) reject(new SourceReadError(error.code));
          else {
            try {
              resolve(JSON.parse(output));
            } catch {
              reject(new Error("Source returned invalid JSON"));
            }
          }
        },
      );
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    });
  } catch (error) {
    // Keep only a numeric exit code; stdout, stderr and the command stay private.
    throw new SourceReadError(typeof error.exitCode === "number" ? error.exitCode : undefined);
  }
}

export function validateSource(source) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(source.id ?? "")) throw new Error("Invalid source id");
  if (["__proto__", "constructor", "prototype"].includes(source.id))
    throw new Error("Invalid source id");
  if (source.type === "discord") {
    if (!/^\d{15,22}$/.test(source.channelId ?? "")) throw new Error("Invalid Discord channel");
    if (source.guildId && !/^\d{15,22}$/.test(source.guildId))
      throw new Error("Invalid Discord server");
    if (typeof source.cliPath !== "string" || !source.cliPath.endsWith("/discord.mjs")) {
      throw new Error("Configure the approved Discord CLI's absolute path");
    }
    if (!source.cliPath.startsWith("/")) throw new Error("Discord CLI path must be absolute");
    if (
      source.authorIds &&
      (!Array.isArray(source.authorIds) || source.authorIds.some((id) => !/^\d{15,22}$/.test(id)))
    ) {
      throw new Error("Invalid Discord author filters");
    }
    if (
      source.contains !== undefined &&
      (typeof source.contains !== "string" || !source.contains.trim())
    ) {
      throw new Error("Invalid Discord text filter");
    }
  } else if (source.type === "gmail") {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(source.account ?? ""))
      throw new Error("Invalid Gmail account");
    if (!/^[a-zA-Z0-9_.-]+$/.test(source.container ?? ""))
      throw new Error("Invalid Google container");
    const filters = source.filters;
    if (
      !filters ||
      !Object.keys(filters).length ||
      Object.entries(filters).some(
        ([key, value]) =>
          !["from", "subjectContains", "labelsAll"].includes(key) ||
          !Array.isArray(value) ||
          !value.length ||
          value.some((item) => typeof item !== "string" || !item.trim()),
      )
    ) {
      throw new Error("Gmail requires explicit from, subjectContains or labelsAll filters");
    }
  } else throw new Error("Unknown event source");
  return source;
}

export function matches(source, event) {
  if (source.type === "discord") {
    return (
      event.authorId !== undefined &&
      (source.includeBots === true || !event.bot) &&
      (!source.authorIds?.length || source.authorIds.includes(event.authorId)) &&
      (!source.contains || event.text.toLowerCase().includes(source.contains.toLowerCase()))
    );
  }
  const filters = source.filters;
  const address = (event.from.match(/<([^>]+)>/)?.[1] ?? event.from).trim().toLowerCase();
  return (
    (!filters.from || filters.from.some((value) => address === value.trim().toLowerCase())) &&
    (!filters.subjectContains ||
      filters.subjectContains.some((value) =>
        event.subject.toLowerCase().includes(value.toLowerCase()),
      )) &&
    (!filters.labelsAll || filters.labelsAll.every((value) => event.labels.includes(value)))
  );
}

export function discordPage(source, cursor, result) {
  let messages = result.messages;
  if (
    !Array.isArray(messages) ||
    messages.some((item) => !/^\d{15,22}$/.test(item.id ?? "") || typeof item.text !== "string")
  )
    throw new Error("Invalid Discord response");
  // The same snowflake can appear twice when the CLI pages overlap; emit it once.
  const seen = new Set();
  messages = messages.filter((item) => !seen.has(item.id) && seen.add(item.id));
  messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  const newest = messages.at(-1)?.id;
  const nextCursor =
    newest && (cursor === undefined || BigInt(newest) > BigInt(cursor)) ? newest : cursor;
  return {
    cursor: nextCursor ?? "0",
    events:
      cursor === undefined
        ? []
        : messages
            .filter((item) => BigInt(item.id) > BigInt(cursor))
            .map((item) => ({
              id: item.id,
              channelId: source.channelId,
              authorId: item.authorId,
              author: String(item.author ?? "").slice(0, 200),
              bot: item.bot === true,
              text: item.text.slice(0, 6000),
              at: typeof item.at === "string" ? item.at.slice(0, 40) : undefined,
              url: `https://discord.com/channels/${source.guildId ?? "@me"}/${source.channelId}/${item.id}`,
              attachments: (item.attachments ?? []).slice(0, 10).map((attachment) => ({
                filename: String(attachment.filename ?? "").slice(0, 200),
              })),
            }))
            .map((event) => {
              // Keep quotes/control characters from overflowing the durable envelope.
              while (JSON.stringify(event).length > 11_000) {
                if (event.text.length)
                  event.text = event.text.slice(0, Math.floor(event.text.length / 2));
                else if (event.attachments.length) event.attachments.pop();
                else throw new Error("Discord event metadata is too large");
              }
              return event;
            }),
  };
}

export async function readSource(source, cursor, { run = runJson, gmailHelper } = {}) {
  if (source.type === "discord") {
    const args = [source.cliPath, "read", source.channelId];
    if (cursor && cursor !== "0") args.push("--after", cursor);
    const result = await run(process.execPath, args);
    // A channel that was initially empty still starts at the current snowflake,
    // otherwise the next read could import old messages after an outage.
    const page = discordPage(source, cursor, result);
    if (page.cursor === "0")
      page.cursor = ((BigInt(Date.now()) - 1420070400000n) << 22n).toString();
    return page;
  }
  const input = `${gmailHelper}\n`;
  try {
    return await run(
      "docker",
      [
        "exec",
        "-i",
        "-w",
        "/app",
        source.container,
        "/app/.venv/bin/python",
        "-",
        JSON.stringify({ account: source.account, cursor, filters: source.filters }),
      ],
      input,
    );
  } catch (error) {
    error.kind = GMAIL_FAILURES[error.exitCode] ?? "failed";
    throw error;
  }
}
