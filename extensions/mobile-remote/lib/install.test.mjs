import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
const source = readFileSync(new URL("../public/install.js", import.meta.url), "utf8");
function run({ fine = true, native = false, mates = false } = {}) {
  let callback;
  const link = {
    isConnected: false,
    dataset: {},
    setAttribute() {},
    remove() {
      this.isConnected = false;
    },
  };
  const trigger = {
    className: "trigger",
    parentElement: {},
    after(item) {
      item.isConnected = true;
    },
  };
  vm.runInNewContext(source, {
    navigator: {},
    matchMedia: () => ({ matches: fine }),
    document: {
      body: {},
      createElement: () => link,
      querySelector: (selector) => {
        if (selector === 'link[rel="manifest"]')
          return mates ? { getAttribute: () => "/mates/manifest.webmanifest" } : null;
        return selector === "[data-synara-computer-picker]" ? native : trigger;
      },
    },
    MutationObserver: class {
      constructor(fn) {
        callback = fn;
      }
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: (fn) => fn(),
  });
  return {
    link,
    showNative() {
      native = true;
      callback();
    },
  };
}
test("a desktop public hub links to computers instead of phone setup", () => {
  const { link } = run();
  assert.equal(link.href, "/mobile/computers");
  assert.equal(link.title, "Trocar de computador");
  assert.equal(link.isConnected, true);
});
test("touch devices retain their notification settings link", () => {
  assert.equal(run({ fine: false }).link.href, "/mobile");
});
test("Mates opens its own notifications even with the computer picker mounted", () => {
  const { link } = run({ fine: false, native: true, mates: true });
  assert.equal(link.href, "/mates/install");
  assert.equal(link.isConnected, true);
});
test("the React computer picker replaces the legacy injected link", () => {
  assert.equal(run({ native: true }).link.isConnected, false);
  const fixture = run();
  fixture.showNative();
  assert.equal(fixture.link.isConnected, false);
});
test("phones keep the notification link after the sidebar mounts the picker", () => {
  const fixture = run({ fine: false });
  fixture.showNative();
  assert.equal(fixture.link.isConnected, true);
});
