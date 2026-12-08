import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as mirror from "./peer-scope.mjs";

test("peer-scope constants match packages/contracts", () => {
  const source = readFileSync(
    new URL("../../../packages/contracts/src/ws.ts", import.meta.url),
    "utf8",
  );
  const entries = Object.entries(mirror);
  assert.equal(entries.length, 3);
  for (const [name, value] of entries) {
    const match = source.match(new RegExp(`export const ${name} = "([^"]*)";`));
    assert.ok(match, `${name} is missing from contracts`);
    assert.equal(value, match[1], name);
  }
});
