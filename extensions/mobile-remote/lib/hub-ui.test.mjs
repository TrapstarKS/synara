import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const element = () => ({
  textContent: "",
  hidden: false,
  value: "",
  dataset: {},
  children: [],
  elements: Object.fromEntries(
    ["completed", "failed", "approval", "input"].map((name) => [name, {}]),
  ),
  addEventListener() {},
  attributes: {},
  setAttribute(name, value) {
    this.attributes[name] = value;
  },
  removeAttribute() {},
  append(child) {
    this.children.push(child);
  },
  replaceChildren(...children) {
    this.children = children;
  },
  querySelector(name) {
    return (this[name] ??= element());
  },
});

async function render(script, status) {
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const location = {
    hash: "",
    origin: "https://hub.example.test",
    replace(path) {
      this.redirect = path;
    },
  };
  const context = vm.createContext({
    document: { hidden: false, getElementById: get, createElement: element, addEventListener() {} },
    window: { addEventListener() {} },
    navigator: { userAgent: "Android" },
    location,
    history: { replaceState() {} },
    matchMedia: () => ({ matches: true }),
    URL,
    URLSearchParams,
    Uint8Array,
    AbortController,
    setTimeout: () => 1,
    clearTimeout() {},
    fetch: async () => ({ ok: true, json: async () => status }),
  });
  vm.runInContext(readFileSync(new URL(`../public/${script}`, import.meta.url), "utf8"), context);
  await new Promise((resolve) => setImmediate(resolve));
  return { get, location };
}

test("hub preferences handle zero or one computer without requiring Tailscale", async () => {
  const status = {
    hub: true,
    paired: true,
    name: "Phone",
    monitor: { state: "hub" },
    preferences: {},
    hosts: [],
    host: null,
  };
  const empty = await render("app.js", status);
  assert.equal(empty.get("connection").textContent, "Nenhum computador conectado");
  assert.equal(empty.get("hosts-section").hidden, false);
  assert.equal(empty.get("message").textContent, "");
  assert.doesNotMatch(empty.get("connection-help").textContent, /Tailscale/);
  const one = await render("app.js", {
    ...status,
    hosts: [{ id: "mac", name: "Mac", online: true }],
  });
  assert.equal(one.get("hosts").children.length, 1);
  assert.equal(one.get("hosts").children[0].href, "/mobile/host/mac?to=/");
  assert.equal(one.get("connection").textContent, "Nenhum computador selecionado");
  const offline = await render("app.js", {
    ...status,
    hosts: [
      { id: "mac", name: "Mac", online: false },
      { id: "pc", name: "PC", online: false },
    ],
    host: "pc",
  });
  const [unavailable, current] = offline.get("hosts").children;
  assert.equal(unavailable.href, undefined);
  assert.equal(unavailable.attributes["aria-disabled"], "true");
  assert.equal(current.href, "/mobile/host/pc?to=/");
  assert.equal(offline.get("connection").textContent, "PC indisponível");
});

test("hub picker shows its empty state, opens a single peer and sends unpaired phones to pairing", async () => {
  const status = { hub: true, paired: true, hosts: [], host: null };
  const empty = await render("computers.js", status);
  assert.equal(empty.get("empty").hidden, false);
  assert.equal(empty.get("connection").textContent, "0 de 0 disponíveis");
  assert.doesNotMatch(empty.get("intro").textContent, /Tailscale/);
  const one = await render("computers.js", {
    ...status,
    hosts: [{ id: "mac", name: "Mac", online: true }],
  });
  assert.equal(one.get("empty").hidden, true);
  assert.equal(one.get("computers").children[0].children[0].href, "/mobile/host/mac?to=/");
  const unpaired = await render("computers.js", { hub: true, paired: false });
  assert.equal(unpaired.location.redirect, "/mobile");
});
