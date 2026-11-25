import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const requireWeb = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { chromium } = requireWeb("playwright");
const dir = new URL("./", import.meta.url);
const fixture = JSON.parse(
  execFileSync(
    "python3",
    [
      "-c",
      `
import json
from planner import analyse, apply, day, empty
s = empty()
apply(s, "accounts", "a", {"name":"Conta 1","renewal":"2028-02-29","expires":"2028-03-01"})
apply(s, "promos", "p", {"account":"a","start":"2028-02-23","end":"2028-03-01"})
print(json.dumps(analyse(s,day("2028-02-26")) | {"revision":1,"history":[],"ready":True,"agentUrl":"/"}))
`,
    ],
    { cwd: fileURLToPath(dir), encoding: "utf8" },
  ),
);

test("refresh, navigation and inclusive dates in the TAP account flow", async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 800 } });
  await page.clock.install();
  let stateRequests = 0;
  const writes = [];
  await page.route("https://tap.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/tap/state") {
      stateRequests++;
      if (stateRequests === 1)
        return route.fulfill({ status: 503, json: { error: "Indisponível" } });
      return route.fulfill({ json: fixture });
    }
    if (path === "/tap/change") {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { revision: 2 } });
    }
    const file = { "/tap/": "index.html", "/tap/app.js": "app.js", "/tap/app.css": "app.css" }[
      path
    ];
    if (!file) return route.fulfill({ status: 404, body: "" });
    const contentType = {
      "index.html": "text/html",
      "app.js": "text/javascript",
      "app.css": "text/css",
    }[file];
    return route.fulfill({ contentType, body: await readFile(new URL(file, dir)) });
  });
  await page.goto("https://tap.test/tap/#visao");
  await page.getByRole("button", { name: "Tentar novamente" }).click();
  await page.getByRole("button", { name: "Detalhes da conta" }).click();
  const account = page.locator("#account-a details");
  await account.locator("summary").waitFor();
  assert.ok(await account.evaluate((el) => el.open));
  await account.getByRole("button", { name: "Editar conta" }).focus();
  const refreshed = page.waitForResponse((res) => res.url().endsWith("/tap/state"));
  await page.clock.fastForward(31_000);
  await refreshed;
  assert.ok(await account.evaluate((el) => el.open && el.contains(document.activeElement)));

  await account.getByRole("button", { name: "Editar conta" }).click();
  const expiry = page.getByLabel("Último dia com acesso antes de reassinar");
  await expiry.evaluate((el) => {
    el.closest("details").open = true;
  });
  assert.equal(await expiry.inputValue(), "2028-02-29");
  await expiry.fill("2028-03-01");
  await page.getByRole("button", { name: "Salvar", exact: true }).click();
  await page.locator("dialog").waitFor({ state: "hidden" });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].fields, { expires: "2028-03-02" });

  await page.getByRole("link", { name: "Resumo", exact: true }).click();
  await page.locator("#rotation-preview button").first().click();
  await page.getByRole("heading", { name: "Calendário de promoções" }).waitFor();
  assert.ok(await page.locator("#include-slots").isChecked());
  assert.ok(await page.locator("body").evaluate((el) => el.scrollWidth <= innerWidth));
});
