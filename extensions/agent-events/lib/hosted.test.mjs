import assert from "node:assert/strict";
import test from "node:test";
import { pollHosted, validateWorker } from "./hosted.mjs";

const worker = {
  origin: "https://bots.example.com",
  token: "a".repeat(40),
  discordCliPath: "/approved/discord.mjs",
  googleContainer: "google-workspace",
};

test("hosted polling authenticates only to the configured origin and injects local adapter paths", async () => {
  let sent;
  const result = await pollHosted(worker, [], {
    fetchImpl: async (url, options) => {
      sent = { url, options };
      return Response.json({
        sources: [
          { id: "one", type: "discord", cliPath: "/untrusted", enabled: false },
          { id: "two", type: "gmail", container: "untrusted", enabled: false },
        ],
      });
    },
  });
  assert.equal(sent.url, "https://bots.example.com/api/app/synara-event-worker/poll");
  assert.equal(sent.options.redirect, "error");
  assert.equal(sent.options.headers.authorization, `Bearer ${worker.token}`);
  assert.equal(result[0].cliPath, worker.discordCliPath);
  assert.equal(result[1].container, worker.googleContainer);
});

test("hosted polling fails closed and never includes response credentials in errors", async () => {
  assert.throws(() => validateWorker({ ...worker, origin: "http://bots.example.com" }), /HTTPS/);
  await assert.rejects(
    pollHosted(worker, [], {
      fetchImpl: async () => new Response("private-token", { status: 401 }),
    }),
    { message: "Cannot synchronize hosted triggers; no events delivered" },
  );
});
