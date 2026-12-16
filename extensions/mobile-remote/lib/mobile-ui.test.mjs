import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
async function uiScenario({
  subscribed,
  subscription,
  permission = "granted",
  userAgent = "iPhone",
  standalone = true,
  initialStatus = {},
  statusReader,
  subscriptionReader,
  subscribeResponse,
  indexedDB,
  WebSocket,
  search = "",
  pathname = "/mobile",
  registrationScope = "/",
  fetchOverride,
}) {
  const elements = new Map();
  const writes = [];
  const reads = [];
  const timers = new Map();
  let nextTimer = 0;
  let remoteStatus = {
    paired: true,
    name: "iPhone",
    subscribed,
    preferences: { completed: true, failed: true, approval: true, input: true },
    monitor: { state: "connected" },
    ...initialStatus,
  };
  let permissionRequests = 0;
  const handlers = {};
  const clicks = {};
  const element = (id) => {
    if (!elements.has(id))
      elements.set(id, {
        textContent: "",
        hidden: false,
        disabled: false,
        value: "",
        firstChild: {},
        classList: { add() {} },
        replaceChildren(...children) {
          this.children = children;
        },
        setAttribute() {},
        elements: Object.fromEntries(
          ["completed", "failed", "approval", "input"].map((key) => [key, { checked: false }]),
        ),
        addEventListener(event, handler) {
          clicks[`${id}:${event}`] = handler;
        },
      });
    return elements.get(id);
  };
  const context = vm.createContext({
    document: {
      hidden: false,
      getElementById: element,
      querySelector: element,
      createElement: () => ({
        setAttribute() {},
        append(...children) {
          this.children = children;
        },
        addEventListener(event, handler) {
          this[`on${event}`] = handler;
        },
      }),
      addEventListener(name, handler) {
        handlers[name] = handler;
      },
    },
    window: {
      addEventListener(name, handler) {
        handlers[name] = handler;
      },
    },
    URLSearchParams,
    URL,
    Uint8Array,
    AbortController,
    matchMedia: () => ({ matches: standalone }),
    location: {
      hash: "",
      search,
      pathname,
      origin: "https://mobile.test",
      protocol: "https:",
      replace: (path) => {
        context.redirect = path;
      },
    },
    localStorage: { getItem: () => null, setItem() {} },
    ...(indexedDB ? { indexedDB } : {}),
    ...(WebSocket ? { WebSocket } : {}),
    crypto: { randomUUID: () => `id-${++nextTimer}` },
    history: { replaceState() {} },
    navigator: {
      userAgent,
      serviceWorker: {
        register: async () => ({}),
        getRegistration: async () => ({
          scope: "https://mobile.test" + registrationScope,
          pushManager: {
            getSubscription: async () => (subscriptionReader ? subscriptionReader() : subscription),
          },
        }),
      },
    },
    Notification: {
      permission,
      requestPermission() {
        permissionRequests++;
      },
    },
    fetch: async (url, options) => {
      if (fetchOverride) {
        const response = await fetchOverride(url, options);
        if (response) return response;
      }
      if (url.split("?")[0].endsWith("/subscribe")) {
        writes.push(JSON.parse(options.body));
        if (subscribeResponse) await subscribeResponse();
      }
      if (url.split("?")[0].endsWith("/status")) {
        reads.push(options);
        const value = statusReader ? await statusReader(options) : structuredClone(remoteStatus);
        return { ok: true, json: async () => value };
      }
      return {
        ok: true,
        json: async () => ({ ok: true }),
      };
    },
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });
  context.window.Notification = context.Notification;
  vm.runInContext(source, context);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  await flush();
  return {
    elements,
    writes,
    reads,
    timers,
    permissionRequests,
    handlers,
    clicks,
    context,
    flush,
    setStatus(value) {
      remoteStatus = { ...remoteStatus, ...value };
    },
    setStatusReader(value) {
      statusReader = value;
    },
    async poll() {
      const entry = [...timers.entries()].find(([, timer]) => timer.delay === 5000);
      assert.ok(entry, "availability must schedule another bounded status read");
      timers.delete(entry[0]);
      entry[1].callback();
      await flush();
    },
  };
}

test("Mates only reconciles its own subscription and falls back to an online computer", async () => {
  const requests = [];
  const input = {
    pathname: "/mates/launch",
    subscribed: true,
    subscription: { toJSON: () => ({ endpoint: "https://web.push.apple.com/app" }) },
    initialStatus: {
      app: "mates",
      hub: true,
      host: "mac",
      hosts: [
        { id: "mac", name: "Mac", online: false },
        { id: "pc", name: "PC", online: true },
      ],
    },
    fetchOverride: async (url) => {
      requests.push(url);
    },
  };
  const root = await uiScenario(input);
  assert.deepEqual(requests, ["/mobile/api/status?app=mates"]);
  assert.equal(root.writes.length, 0);
  assert.equal(root.context.redirect, undefined);
  const own = await uiScenario({ ...input, registrationScope: "/mates" });
  assert.equal(own.context.redirect, "/mates/host/pc?to=/mates");
  assert.equal(own.writes.length, 1);
  assert.equal(requests.at(-1), "/mobile/api/subscribe?app=mates");
  assert.equal(own.elements.get("preferences").hidden, true);
  const legacy = await uiScenario({ ...input, initialStatus: {}, registrationScope: "/mates" });
  assert.equal(legacy.writes.length, 0);
  assert.equal(legacy.elements.get("paired").hidden, true);
});

test("Mates push cannot open another origin or reuse Synara's active window", async () => {
  const handlers = {};
  const opened = [];
  const context = vm.createContext({
    URL,
    self: {
      location: { pathname: "/mates/sw.js", origin: "https://mobile.test" },
      addEventListener: (name, handler) => {
        handlers[name] = handler;
      },
      clients: {
        matchAll: async (options) => {
          assert.ok(!options.includeUncontrolled);
          return [];
        },
        openWindow: async (path) => opened.push(path),
      },
    },
  });
  vm.runInContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), context);
  const target = "/mates/host/pc?to=%2Fmates%3Fmate%3Done";
  for (const url of [
    target,
    "/mobile",
    "https://mobile.test//evil.example/path",
    "https://evil.example/",
  ]) {
    let work;
    handlers.notificationclick({
      notification: { data: { url }, close() {} },
      waitUntil(p) {
        work = p;
      },
    });
    await work;
  }
  assert.deepEqual(opened, [target, "/mates/install", "/mates/install", "/mates/install"]);
});

test("an open computer selector recovers without rewriting preferences or resubscribing", async () => {
  const hosts = [
    { id: "local", name: "Mac", online: true },
    { id: "windows", name: "Windows", online: false },
  ];
  const result = await uiScenario({
    subscribed: true,
    subscription: { toJSON: () => ({ endpoint: "https://web.push.apple.com/current" }) },
    initialStatus: { hosts, host: "windows" },
  });
  assert.equal(result.elements.get("connection").textContent, "Windows indisponível");
  result.elements.get("preferences").elements.completed.checked = false;
  const writes = result.writes.length;
  result.setStatus({ hosts: hosts.map((host) => ({ ...host, online: true })) });
  await result.poll();
  assert.equal(result.elements.get("connection").textContent, "Windows conectado");
  assert.equal(result.elements.get("preferences").elements.completed.checked, false);
  assert.equal(result.writes.length, writes, "availability reads must never renew push endpoints");
  assert.equal(result.reads.length, 2);
});

test("status refresh is single-flight and pauses when the page is hidden", async () => {
  const result = await uiScenario({});
  let release;
  result.setStatusReader(
    ({ signal }) =>
      new Promise((resolve, reject) => {
        release = resolve;
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );
  await result.poll();
  result.handlers.online();
  await result.flush();
  assert.equal(result.reads.length, 2);
  result.context.document.hidden = true;
  result.handlers.visibilitychange();
  await result.flush();
  assert.equal(result.reads.at(-1).signal.aborted, true);
  assert.equal(result.timers.size, 0);
  release({ paired: false });
  result.setStatusReader(undefined);
  result.context.document.hidden = false;
  result.handlers.visibilitychange();
  await result.flush();
  assert.equal(result.reads.length, 3);
  assert.equal(result.elements.get("paired").hidden, false);
});

test("a failed first request recovers and initializes controls without reopening the page", async () => {
  const result = await uiScenario({
    statusReader: async () => {
      throw new Error("offline");
    },
  });
  result.setStatusReader(undefined);
  await result.poll();
  assert.equal(result.elements.get("connection").textContent, "Computador conectado");
  assert.equal(result.elements.get("device-name").textContent, "iPhone");
  assert.equal(result.elements.get("preferences").elements.completed.checked, true);
  assert.equal(result.elements.get("message").textContent, "");
});

test("an unresponsive status request times out and allows the next recovery check", async () => {
  const result = await uiScenario({});
  result.setStatusReader(
    ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
      }),
  );
  await result.poll();
  await result.poll();
  assert.equal(result.reads.at(-1).signal.aborted, true);
  assert.equal(result.elements.get("connection").textContent, "Reconectando…");
  result.setStatusReader(undefined);
  await result.poll();
  assert.equal(result.elements.get("connection").textContent, "Computador conectado");
  assert.equal(result.reads.length, 3);
});

test("an old availability result cannot restore pairing after logout", async () => {
  const result = await uiScenario({});
  let release;
  result.setStatusReader(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  await result.poll();
  result.setStatusReader(undefined);
  result.setStatus({ paired: false });
  await result.clicks["logout:click"]({ preventDefault() {}, currentTarget: {} });
  release({ paired: true, monitor: { state: "connected" } });
  await result.flush();
  assert.equal(result.elements.get("paired").hidden, true);
  assert.equal(result.elements.get("connection").textContent, "Não conectado");
});

for (const blocked of ["browser subscription", "subscription POST"]) {
  test(`availability recovers while ${blocked} is pending`, async () => {
    const hosts = [
      { id: "local", name: "Mac", online: true },
      { id: "windows", name: "Windows", online: false },
    ];
    const pending = () => new Promise(() => {});
    const result = await uiScenario({
      subscribed: true,
      subscription: { toJSON: () => ({ endpoint: "https://web.push.apple.com/current" }) },
      initialStatus: { hosts, host: "windows" },
      ...(blocked === "browser subscription"
        ? { subscriptionReader: pending }
        : { subscribeResponse: pending }),
    });
    result.elements.get("preferences").elements.completed.checked = false;
    const writes = result.writes.length;
    result.setStatus({ hosts: hosts.map((host) => ({ ...host, online: true })) });
    await result.poll();
    assert.equal(result.reads.length, 2);
    assert.equal(result.elements.get("connection").textContent, "Windows conectado");
    assert.equal(result.elements.get("preferences").elements.completed.checked, false);
    assert.equal(result.writes.length, writes);
  });
}

test("Samsung Android offers installation only on a tap and hides it after installation", async () => {
  const result = await uiScenario({ userAgent: "Android SamsungBrowser", standalone: false });
  assert.equal(result.elements.get("install-ios").hidden, true);
  assert.equal(result.elements.get("install-android").hidden, false);
  assert.equal(result.elements.get("name").value, "Meu Android");
  let prompts = 0,
    prevented = 0;
  result.handlers.beforeinstallprompt({
    preventDefault() {
      prevented++;
    },
    async prompt() {
      prompts++;
    },
    userChoice: Promise.resolve({ outcome: "accepted" }),
  });
  assert.equal(prevented, 1);
  assert.equal(prompts, 0);
  assert.equal(result.elements.get("install-app").hidden, false);
  await result.clicks["install-app:click"]({ preventDefault() {}, currentTarget: {} });
  assert.equal(prompts, 1);
  result.handlers.appinstalled();
  assert.equal(result.elements.get("install").hidden, true);
});

test("a missing browser subscription exposes reactivation even if server still has one", async () => {
  const result = await uiScenario({ subscribed: true, subscription: null });
  assert.equal(result.elements.get("enable").hidden, false);
  assert.equal(result.elements.get("test").disabled, true);
  assert.equal(result.elements.get("push-state").textContent, "Reativar neste aparelho");
  assert.equal(result.permissionRequests, 0);
});

test("an already-granted rotated endpoint is synchronized without another permission prompt", async () => {
  const payload = { endpoint: "https://web.push.apple.com/renewed", keys: {} };
  const result = await uiScenario({ subscribed: true, subscription: { toJSON: () => payload } });
  assert.deepEqual(result.writes[0], payload);
  assert.equal(result.elements.get("enable").hidden, true);
  assert.equal(result.elements.get("test").disabled, false);
  assert.equal(result.permissionRequests, 0);
});

test("revoked permission does not claim the phone can receive notifications", async () => {
  const result = await uiScenario({
    subscribed: true,
    subscription: { toJSON: () => ({}) },
    permission: "denied",
  });
  assert.equal(result.elements.get("enable").hidden, false);
  assert.equal(result.writes.length, 0);
});

test("server opt-out wins over a residual browser subscription after failed cleanup", async () => {
  const result = await uiScenario({
    subscribed: false,
    subscription: { toJSON: () => ({ endpoint: "https://web.push.apple.com/residual" }) },
  });
  assert.equal(result.writes.length, 0);
  assert.equal(result.elements.get("enable").hidden, false);
  assert.equal(result.elements.get("test").disabled, true);
  assert.equal(result.elements.get("push-state").textContent, "Desativadas");
});

test("notification click follows only same-origin links and focuses an existing app", async () => {
  const handlers = {};
  const navigated = [];
  let focused = 0;
  const notifications = [];
  const context = vm.createContext({
    URL,
    self: {
      location: { origin: "https://mobile.test" },
      registration: {
        showNotification: async (title, options) => notifications.push({ title, ...options }),
      },
      addEventListener: (name, handler) => {
        handlers[name] = handler;
      },
      clients: {
        matchAll: async () => [
          {
            url: "https://mobile.test/mobile",
            navigate: async (path) => navigated.push(path),
            focus: async () => focused++,
          },
        ],
      },
    },
  });
  vm.runInContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), context);
  let delivery;
  handlers.push({
    data: {
      json: () => ({
        title: "Resposta necessária · Login",
        body: "Qual conta?",
        url: "/task-123",
        actionTitle: "Responder",
        tag: "synara:task-123:input",
      }),
    },
    waitUntil: (promise) => {
      delivery = promise;
    },
  });
  await delivery;
  assert.equal(notifications[0].title, "Resposta necessária · Login");
  assert.equal(notifications[0].body, "Qual conta?");
  assert.equal(notifications[0].actions[0].title, "Responder");
  async function click(url) {
    let work;
    handlers.notificationclick({
      notification: { data: { url }, close() {} },
      waitUntil: (promise) => {
        work = promise;
      },
    });
    await work;
  }
  await click("/task-123");
  await click("https://evil.test/steal");
  assert.deepEqual(navigated, ["/task-123", "/mobile"]);
  assert.equal(focused, 2);
});

test("thread filters combine computer and project and scope project chips", () => {
  const context = vm.createContext({
    document: { getElementById: () => ({}), addEventListener() {} },
    window: { addEventListener() {} },
    location: { hash: "" },
    fetch: () => new Promise(() => {}),
    setTimeout() {},
    clearTimeout() {},
    URLSearchParams,
  });
  vm.runInContext(
    readFileSync(new URL("../public/computers.js", import.meta.url), "utf8"),
    context,
  );
  const threads = [
    { id: "a", computerId: "local", computer: "Mac", project: "synara" },
    { id: "b", computerId: "win", computer: "PC", project: "synara" },
    { id: "c", computerId: "win", computer: "PC", project: "site" },
    { id: "d", computerId: "local", computer: "Mac", project: null },
  ];
  const ids = (filters) => [...context.filterThreads(threads, filters)].map((thread) => thread.id);
  assert.deepEqual(ids({ computer: null, project: null }), ["a", "b", "c", "d"]);
  assert.deepEqual(ids({ computer: "win", project: null }), ["b", "c"]);
  assert.deepEqual(ids({ computer: null, project: "synara" }), ["a", "b"]);
  assert.deepEqual(ids({ computer: "win", project: "synara" }), ["b"]);
  assert.deepEqual(ids({ computer: "local", project: "site" }), []);
  const facets = context.threadFacets(threads, null);
  assert.deepEqual(
    [...facets.computers].map((entry) => entry.id),
    ["local", "win"],
  );
  assert.deepEqual([...facets.projects], ["site", "synara"]);
  assert.deepEqual([...context.threadFacets(threads, "local").projects], ["synara"]);
});

// A minimal IndexedDB with one object store; rows outlive a scenario to model a reload.
function memoryIndexedDB(rows = new Map()) {
  const later = (fn) => Promise.resolve().then(fn);
  const store = {
    getAll: () => ({ result: [...rows.values()].map((row) => structuredClone(row)) }),
    put: (item) => (rows.set(item.commandId, structuredClone(item)), { result: item.commandId }),
    delete: (key) => (rows.delete(key), { result: undefined }),
    clear: () => (rows.clear(), { result: undefined }),
  };
  const db = {
    close() {},
    createObjectStore() {},
    transaction() {
      const transaction = {
        objectStore: () => ({
          ...Object.fromEntries(
            Object.entries(store).map(([name, operation]) => [
              name,
              (...args) => {
                const request = operation(...args);
                later(() => transaction.oncomplete?.());
                return request;
              },
            ]),
          ),
        }),
      };
      return transaction;
    },
  };
  return {
    rows,
    open() {
      const request = { result: db };
      later(() => {
        request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
}
// Answers the shell subscription with one thread and records every dispatched command.
function computerSocket(dispatched, { threadId = "thread-1", reply = "Success" } = {}) {
  return class {
    constructor(url) {
      this.url = String(url);
      Promise.resolve().then(() => this.onopen?.());
    }
    send(raw) {
      const frame = JSON.parse(raw);
      const answer = (value) =>
        Promise.resolve().then(() => this.onmessage?.({ data: JSON.stringify(value) }));
      if (frame.tag === "orchestration.subscribeShell")
        answer({
          _tag: "Chunk",
          requestId: "1",
          values: [
            {
              kind: "snapshot",
              snapshot: {
                threads: [
                  { id: threadId, runtimeMode: "approval-required", interactionMode: "default" },
                ],
              },
            },
          ],
        });
      if (frame.tag === "orchestration.dispatchCommand") {
        dispatched.push(frame.payload);
        answer({ _tag: "Exit", requestId: "2", exit: { _tag: reply } });
      }
    }
    close() {}
  };
}
const negotiation = async (url) =>
  url.startsWith("/ws/negotiate")
    ? { ok: true, json: async () => ({ negotiatedRevision: 3, serverInstanceId: "server-1" }) }
    : undefined;
const offline = async (url) => {
  if (url.startsWith("/ws/negotiate") || url.endsWith("/status")) throw new TypeError("offline");
};
const settle = async (flush) => {
  for (let index = 0; index < 20; index++) await flush();
};

test("offline queue survives reload and leaves once on reconnect", async () => {
  const database = memoryIndexedDB();
  const writing = await uiScenario({
    indexedDB: database,
    search: "?reply=thread-1",
    fetchOverride: offline,
  });
  assert.equal(writing.elements.get("reply-form").hidden, false);
  writing.context.document.getElementById("reply-text").value = "  continue with the tests  ";
  await writing.clicks["reply-form:submit"]({ preventDefault() {}, submitter: {} });
  await settle(writing.flush);
  const [queued] = database.rows.values();
  assert.equal(database.rows.size, 1);
  assert.equal(queued.text, "continue with the tests");
  assert.equal(queued.threadId, "thread-1");
  assert.equal(queued.host, "local");
  assert.match(writing.elements.get("message").textContent, /Sem conexão/);

  // Reload while still offline: the entry is still there and marked pending.
  const reloaded = await uiScenario({ indexedDB: database, fetchOverride: offline });
  await settle(reloaded.flush);
  assert.equal(reloaded.elements.get("outbox-section").hidden, false);
  assert.equal(reloaded.elements.get("outbox-state").textContent, "1 pendente");
  assert.equal(database.rows.size, 1);

  // Reconnect: the same commandId is dispatched once, with the thread's own modes.
  const dispatched = [];
  const online = await uiScenario({
    indexedDB: database,
    WebSocket: computerSocket(dispatched),
    fetchOverride: negotiation,
  });
  await settle(online.flush);
  await online.poll();
  await settle(online.flush);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, "thread.turn.start");
  assert.equal(dispatched[0].commandId, queued.commandId);
  assert.equal(dispatched[0].message.messageId, queued.messageId);
  assert.deepEqual(dispatched[0].message.attachments, []);
  assert.equal(dispatched[0].runtimeMode, "approval-required");
  assert.equal(database.rows.size, 0);
  assert.equal(online.elements.get("outbox-section").hidden, true);
});

test("a refused follow-up waits for a manual resend and other computers keep their queue", async () => {
  const database = memoryIndexedDB();
  const base = { threadId: "thread-1", text: "hi", createdAt: "2026-12-09T00:00:00.000Z" };
  database.rows.set("a", { ...base, commandId: "a", messageId: "m-a", host: "local" });
  database.rows.set("b", { ...base, commandId: "b", messageId: "m-b", host: "windows" });
  const dispatched = [];
  const result = await uiScenario({
    indexedDB: database,
    WebSocket: computerSocket(dispatched, { reply: "Failure" }),
    fetchOverride: negotiation,
  });
  await settle(result.flush);
  await result.poll();
  await settle(result.flush);
  assert.equal(dispatched.length, 1);
  assert.equal(database.rows.get("a").failed, "O computador recusou a mensagem.");
  assert.equal(database.rows.get("b").failed, undefined);
  await result.clicks["outbox-retry:click"]({ preventDefault() {}, currentTarget: {} });
  await settle(result.flush);
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1].commandId, "a");
});

test("logout clears the offline queue", async () => {
  const database = memoryIndexedDB();
  database.rows.set("a", {
    commandId: "a",
    messageId: "m-a",
    threadId: "thread-1",
    host: "local",
    text: "hi",
    createdAt: "2026-12-09T00:00:00.000Z",
  });
  const result = await uiScenario({
    indexedDB: database,
    initialStatus: { monitor: { state: "offline" } },
  });
  await settle(result.flush);
  assert.equal(database.rows.size, 1);
  result.setStatus({ paired: false });
  await result.clicks["logout:click"]({ preventDefault() {}, currentTarget: {} });
  await settle(result.flush);
  assert.equal(database.rows.size, 0);
});

test("an offline conversation link opens the cached shell as a reply target", async () => {
  const handlers = {};
  const cached = new Map([["/mobile", { cached: true }]]);
  let network = false;
  const context = vm.createContext({
    URL,
    Response: {
      redirect: (url, code) => ({ redirect: url, code }),
      error: () => ({ error: true }),
    },
    caches: {
      match: async (path) => cached.get(path),
      open: async () => ({
        addAll: async () => {},
        put: async (path, value) => cached.set(path, value),
      }),
    },
    fetch: async () => {
      if (!network) throw new TypeError("offline");
      return { ok: true, type: "basic", clone: () => ({ fresh: true }) };
    },
    self: {
      location: { origin: "https://mobile.test" },
      addEventListener: (name, handler) => {
        handlers[name] = handler;
      },
    },
  });
  vm.runInContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), context);
  async function navigate(path, mode = "navigate") {
    let response;
    handlers.fetch({
      request: { url: "https://mobile.test" + path, method: "GET", mode },
      respondWith: (value) => {
        response = value;
      },
    });
    return response;
  }
  assert.deepEqual(await navigate("/task-123"), {
    redirect: "/mobile?reply=task-123",
    code: 302,
  });
  assert.deepEqual(await navigate("/mobile?reply=task-123"), { cached: true });
  assert.equal(await navigate("/api/attachments/x", "cors"), undefined);
  network = true;
  const live = await navigate("/mobile");
  assert.equal(live.ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(cached.get("/mobile"), { fresh: true });
});

test("close push shows nothing and closes only alerts of the read thread", async () => {
  const handlers = {};
  const closed = [];
  let shown = 0;
  const alert = (tag) => ({ tag, close: () => closed.push(tag) });
  const context = vm.createContext({
    URL,
    self: {
      location: { origin: "https://mobile.test" },
      registration: {
        showNotification: async () => shown++,
        getNotifications: async () => [
          alert("synara:task-1:completed"),
          alert("synara:task-1:approval"),
          alert("synara:task-12:completed"),
        ],
      },
      addEventListener: (name, handler) => {
        handlers[name] = handler;
      },
    },
  });
  vm.runInContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), context);
  let work;
  handlers.push({
    data: { json: () => ({ close: "synara:task-1:" }) },
    waitUntil: (promise) => {
      work = promise;
    },
  });
  await work;
  assert.equal(shown, 0);
  assert.deepEqual(closed, ["synara:task-1:completed", "synara:task-1:approval"]);
});
