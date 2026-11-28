import { describe, expect, it } from "vitest";

import { blockingWaitDenial } from "./blockingWaitGuard.ts";

describe("blockingWaitDenial", () => {
  it.each([
    "sleep 180",
    "sleep 3m && gh run view",
    "for i in $(seq 1 20); do sleep 10; done",
    "until grep -q done log; do sleep 10; done",
    "while true; do curl -s x || true\n sleep 5\ndone",
    "sleep 20; echo a; sleep 20",
    "timeout 300 bash -c 'until test -f x; do sleep 1; done'",
  ])("blocks %s in the foreground", (command) => {
    expect(blockingWaitDenial(command, false)).toMatch(/^Synara blocked/);
  });

  it.each([
    "sleep 5 && curl localhost:3000",
    "sleep 30",
    "timeout 60 bash -c 'until test -f x; do sleep 1; done'",
    "for f in *.ts; do echo $f; done",
    "grep -rn sleepy src",
    "bun run test",
  ])("allows %s", (command) => {
    expect(blockingWaitDenial(command, false)).toBeNull();
  });

  it("leaves background commands alone", () => {
    expect(blockingWaitDenial("until test -f x; do sleep 10; done", true)).toBeNull();
    expect(blockingWaitDenial("sleep 600", true)).toBeNull();
  });
});
