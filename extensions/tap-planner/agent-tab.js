// The host provides these two route identifiers; no account data is embedded in the shell.
(() => {
  let routes = [],
    scopeOrg,
    loading = false;
  let frame,
    tabs,
    root,
    routeObserver,
    scheduled = false;
  const match = () => routes.includes(location.pathname.replace(/\/$/, ""));
  function cleanup() {
    root?.classList.remove("tap-is-open");
    frame?.remove();
    tabs?.remove();
    frame = tabs = root = undefined;
  }
  function select(show, moveFocus = false) {
    if (!root) return;
    if (show && !frame) {
      frame = document.createElement("iframe");
      frame.title = "Gerenciamento de assinaturas TAP";
      frame.id = "tap-agent-panel";
      const section = location.hash.startsWith("#assinaturas/")
        ? location.hash.split("/")[1]
        : "visao";
      frame.src = "/tap/?embed=1#" + encodeURIComponent(section);
      root.append(frame);
    }
    root.classList.toggle("tap-is-open", show);
    const controls = tabs.querySelectorAll("button");
    controls.forEach((b, i) => {
      b.setAttribute("aria-pressed", String(Boolean(i) === show));
    });
    if (moveFocus) controls[Number(show)].focus();
  }
  function connect() {
    scheduled = false;
    if (!match()) {
      cleanup();
      return;
    }
    const header = document.querySelector("main.shell__main--chat > .channel__header");
    if (!header?.querySelector(".dm-who")) {
      cleanup();
      return;
    }
    if (root === header.parentElement && tabs?.isConnected) {
      select(location.hash.startsWith("#assinaturas"));
      return;
    }
    cleanup();
    root = header.parentElement;
    tabs = document.createElement("div");
    tabs.className = "tap-agent-tabs";
    tabs.setAttribute("role", "group");
    tabs.setAttribute("aria-label", "Gestor TAP");
    for (const [i, label] of ["Conversa", "Assinaturas"].entries()) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", () => {
        const target = i ? "#assinaturas" : "";
        if (location.hash !== target) {
          if (i) location.hash = "assinaturas";
          else history.replaceState(history.state, "", location.pathname + location.search);
        }
        select(Boolean(i), true);
      });
      tabs.append(b);
    }
    header.after(tabs);
    select(location.hash.startsWith("#assinaturas"));
  }
  function schedule() {
    if (!scheduled) {
      scheduled = true;
      requestAnimationFrame(connect);
    }
  }
  function route() {
    const org = location.pathname.match(/^\/org\/([^/]+)/)?.[1];
    if (!org) {
      scopeOrg = undefined;
      routes = [];
    }
    if (org && scopeOrg !== org && !loading) {
      loading = true;
      fetch("/tap/scope", { credentials: "same-origin" })
        .then(async (r) => {
          if (!r.ok) {
            scopeOrg = org;
            routes = [];
            return;
          }
          routes = (await r.json()).routes;
          scopeOrg = org;
        })
        .catch(() => {})
        .finally(() => {
          loading = false;
          if (scopeOrg) route();
        });
      return;
    }
    if (!match()) {
      routeObserver?.disconnect();
      routeObserver = undefined;
      cleanup();
      return;
    }
    if (!routeObserver) {
      routeObserver = new MutationObserver(() => {
        if (!tabs?.isConnected || !root?.isConnected) schedule();
      });
      routeObserver.observe(document.body, { childList: true, subtree: true });
    }
    schedule();
  }
  window.navigation?.addEventListener("navigatesuccess", route);
  window.navigation?.addEventListener("currententrychange", route);
  window.addEventListener("popstate", route);
  window.addEventListener("hashchange", route);
  if (!window.navigation) {
    document.addEventListener("click", () => setTimeout(route, 0), true);
  }
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = "/tap/agent-tab.css";
  document.head.append(link);
  route();
})();
