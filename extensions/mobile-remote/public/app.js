const $ = (id) => document.getElementById(id);
const mates = location.pathname === "/mates" || location.pathname?.startsWith("/mates/");
const appName = mates ? "Mates" : "Synara";
const scope = mates ? "/mates" : "/";
const worker = mates ? "/mates/sw.js" : "/mobile/sw.js";
const registerWorker = () => navigator.serviceWorker.register(worker, { scope });
// getRegistration("/mates") can return Synara's root worker until the narrower scope is active.
async function appRegistration() {
  const registration = await navigator.serviceWorker.getRegistration(scope);
  if (mates && registration?.scope !== location.origin + scope) return;
  return registration;
}
function showMatesSetup() {
  document.querySelector(".brand").textContent = appName;
  document.querySelector(".logo").classList.add("mates-logo");
  document.querySelector("h1").textContent = "Mates";
  $("intro").textContent = "Os Mates dos seus computadores em um só lugar.";
  $("alerts-help").textContent =
    "Receba um aviso quando um Mate responder. Toque para abrir a conversa. O texto da mensagem fica privado.";
  $("install-ios").textContent =
    "No Safari, toque em Compartilhar → Adicionar à Tela de Início. Abra pelo ícone do Mates e ative as notificações.";
  $("install-android").textContent =
    "No menu do navegador, escolha Adicionar à tela inicial. Depois, abra pelo ícone do Mates.";
  $("install-app").textContent = "Instalar Mates";
  $("install-mates").hidden = true;
  $("preferences").hidden = true;
  $("all-conversations").hidden = true;
  $("logout").hidden = true;
  const back = document.querySelector(".back");
  back.href = scope;
  back.setAttribute("aria-label", "Voltar ao Mates");
  const open = document.querySelector("#paired > .open-conversations");
  open.firstChild.textContent = "Abrir Mates ";
  open.href = scope;
  $("paired").addEventListener("click", (event) => {
    if (event.target.closest("a[href]")) {
      try {
        localStorage.setItem("mates:opened", "1");
      } catch {}
    }
  });
}
if (mates) showMatesSetup();
let status;
let statusRequest;
let refreshGeneration = 0;
let initialized = false;
let availabilityTimer;
let pageActive = true;
const connectionError = "Não foi possível conectar. Tentando reconectar…";
let standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
$("install-ios").hidden = !ios;
$("install-android").hidden = ios;
$("name").value = ios
  ? "Meu iPhone"
  : /Android/.test(navigator.userAgent)
    ? "Meu Android"
    : "Meu aparelho";
let installPrompt;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event;
  $("install-app").hidden = Boolean(standalone);
});
window.addEventListener("appinstalled", () => {
  standalone = true;
  installPrompt = null;
  $("install").hidden = true;
  $("install-app").hidden = true;
});
const code = new URLSearchParams(location.hash.slice(1)).get("pair");
if (code) {
  $("code").value = code;
  history.replaceState(null, "", mates ? "/mates/install" : "/mobile");
}
const message = (value) => {
  $("message").textContent = value;
};
async function api(path, value, signal) {
  const response = await fetch(
    "/mobile/api/" + path + (mates && path !== "pair" ? "?app=mates" : ""),
    value === undefined
      ? { signal, cache: "no-store" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(value),
        },
  );
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Não foi possível salvar. Tente novamente.");
  return result;
}
// Offline follow-ups (#316). Text only (D17): attachments never wait on the device.
// IndexedDB is per origin, so the Stable and Beta companions keep separate queues;
// each entry also records its computer and only leaves through that computer.
const replyThread = /^[\w-]{1,128}$/.exec(
  new URLSearchParams(location.search).get("reply") ?? "",
)?.[0];
const outboxRequest = (mode, operation) =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open("synara-mobile-outbox", 1);
    open.onupgradeneeded = () =>
      open.result.createObjectStore("followups", { keyPath: "commandId" });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const transaction = db.transaction("followups", mode);
      const request = operation(transaction.objectStore("followups"));
      transaction.oncomplete = () => {
        db.close();
        resolve(request.result);
      };
      transaction.onerror = transaction.onabort = () => {
        db.close();
        reject(transaction.error);
      };
    };
  });
const outbox = {
  all: () => outboxRequest("readonly", (store) => store.getAll()),
  put: (item) => outboxRequest("readwrite", (store) => store.put(item)),
  remove: (commandId) => outboxRequest("readwrite", (store) => store.delete(commandId)),
  clear: () => outboxRequest("readwrite", (store) => store.clear()),
};
const outboxAvailable = !mates && typeof indexedDB !== "undefined";
const currentHost = () => status?.host ?? lastHost ?? "local";
let lastHost;
try {
  lastHost = localStorage.getItem("synara-mobile-host-v1") ?? undefined;
} catch {}
class Rejected extends Error {}
// The phone talks to the selected computer through the same proxied /ws the app uses.
// The commandId is fixed at enqueue time, so a resend after a lost reply applies once (DEV-78).
async function dispatchFollowUp(item) {
  const negotiate = new URLSearchParams({
    "x-synara-client-build": "mobile-remote-1",
    "x-synara-protocol-epoch": "1",
    "x-synara-protocol-min-revision": "1",
    "x-synara-protocol-max-revision": "3",
  });
  const response = await fetch("/ws/negotiate?" + negotiate, { cache: "no-store" });
  if (!response.ok) throw new Error("Computador indisponível.");
  const body = await response.json();
  const url = new URL("/ws", location.origin);
  url.protocol = location.protocol === "http:" ? "ws:" : "wss:";
  for (const [key, value] of Object.entries({
    "client-build": "mobile-remote-1",
    "protocol-epoch": "1",
    "protocol-revision": String(body.negotiatedRevision),
    "server-instance": String(body.serverInstanceId),
  }))
    url.searchParams.set("x-synara-" + key, value);
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let sent = false;
    const finish = (error) => {
      clearTimeout(timer);
      ws.onclose = ws.onerror = ws.onmessage = null;
      ws.close();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error("O computador não respondeu.")), 15000);
    ws.onerror = ws.onclose = () => finish(new Error("Conexão interrompida."));
    ws.onopen = () =>
      ws.send(
        JSON.stringify({
          _tag: "Request",
          id: "1",
          tag: "orchestration.subscribeShell",
          payload: {},
          headers: [],
        }),
      );
    ws.onmessage = ({ data }) => {
      let frame;
      try {
        frame = JSON.parse(data);
      } catch {
        return finish(new Error("Resposta inválida do computador."));
      }
      if (frame?._tag === "Exit" && frame.requestId === "2")
        return finish(
          frame.exit?._tag === "Success"
            ? undefined
            : new Rejected("O computador recusou a mensagem."),
        );
      if (frame?._tag === "Exit") return finish(new Error("Conexão interrompida."));
      if (frame?._tag !== "Chunk" || frame.requestId !== "1" || sent) return;
      const snapshot = frame.values?.find((value) => value?.kind === "snapshot")?.snapshot;
      if (!snapshot) return;
      // Keep the thread's own modes: a queued reply must not change its permissions.
      const thread = snapshot.threads?.find((entry) => entry.id === item.threadId);
      if (!thread) return finish(new Rejected("Conversa não encontrada neste computador."));
      sent = true;
      ws.send(
        JSON.stringify({
          _tag: "Request",
          id: "2",
          tag: "orchestration.dispatchCommand",
          payload: {
            type: "thread.turn.start",
            commandId: item.commandId,
            threadId: item.threadId,
            message: {
              messageId: item.messageId,
              role: "user",
              text: item.text,
              attachments: [],
            },
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            createdAt: item.createdAt,
          },
          headers: [],
        }),
      );
    };
  });
}
let flushing;
function flushOutbox({ retryFailed = false } = {}) {
  if (!outboxAvailable) return Promise.resolve();
  flushing ??= (async () => {
    try {
      for (const item of await outbox.all()) {
        if (item.host !== currentHost() || (item.failed && !retryFailed)) continue;
        try {
          await dispatchFollowUp(item);
          await outbox.remove(item.commandId);
        } catch (error) {
          // Only a refusal stops automatic retries; transport errors wait for the next reconnect.
          if (error instanceof Rejected) await outbox.put({ ...item, failed: error.message });
          else break;
        }
      }
    } finally {
      flushing = undefined;
      await renderOutbox();
    }
  })();
  return flushing;
}
async function renderOutbox() {
  if (!outboxAvailable) return;
  const items = (await outbox.all()).filter((item) => item.host === currentHost());
  $("outbox-section").hidden = !replyThread && !items.length;
  $("reply-form").hidden = !replyThread;
  $("outbox-actions").hidden = !items.length;
  $("outbox-state").textContent = items.length
    ? items.length === 1
      ? "1 pendente"
      : items.length + " pendentes"
    : "";
  $("outbox").replaceChildren(
    ...items.map((item) => {
      const row = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = item.text + (item.failed ? " · " + item.failed : " · Aguardando envio");
      const discard = document.createElement("button");
      discard.className = "text-button";
      discard.textContent = "Descartar";
      discard.addEventListener("click", async () => {
        await outbox.remove(item.commandId);
        await renderOutbox();
      });
      row.append(label, discard);
      return row;
    }),
  );
}
function renderHosts() {
  const host = status.hosts.find((entry) => entry.id === status.host);
  $("connection").textContent = host
    ? host.name + (host.online ? " conectado" : " indisponível")
    : status.hosts.length
      ? "Nenhum computador selecionado"
      : "Nenhum computador conectado";
  $("hosts-section").hidden = false;
  $("hosts").replaceChildren(
    ...status.hosts.map((entry) => {
      const link = document.createElement("a");
      link.className = entry.id === status.host ? "button" : "button secondary";
      // Selecting an offline computer would strand the phone on a reconnect screen.
      if (entry.online || entry.id === status.host) link.href = hostLink(entry.id);
      else link.setAttribute("aria-disabled", "true");
      if (entry.id === status.host) link.setAttribute("aria-current", "true");
      link.textContent =
        entry.name + (entry.online ? "" : entry.error ? " · " + entry.error : " · offline");
      return link;
    }),
  );
}
function hostLink(id) {
  return (mates ? "/mates/host/" : "/mobile/host/") + encodeURIComponent(id) + "?to=" + scope;
}
function prepareMatesLaunch(launch = false) {
  const online = status.hosts.filter((host) => host.online);
  const current = online.find((host) => host.id === status.host);
  const target = current ? scope : online[0] && hostLink(online[0].id);
  const open = document.querySelector("#paired > .open-conversations");
  const back = document.querySelector(".back");
  open.hidden = back.hidden = !target;
  if (!target) return;
  open.href = back.href = target;
  if (location.pathname !== "/mates/launch" || !launch) return;
  try {
    if (status.subscribed || localStorage.getItem("mates:opened")) location.replace(target);
  } catch {}
}
async function refresh({ availabilityOnly = false } = {}) {
  if (availabilityOnly && statusRequest) return;
  const generation = availabilityOnly ? refreshGeneration : ++refreshGeneration;
  statusRequest?.controller.abort();
  const request = { controller: new AbortController(), availabilityOnly };
  statusRequest = request;
  let statusReadComplete = false;
  const timeout = setTimeout(() => request.controller.abort(), 5000);
  try {
    const nextStatus = await api("status", undefined, request.controller.signal);
    clearTimeout(timeout);
    if (statusRequest !== request || request.controller.signal.aborted) return;
    status = nextStatus;
    if (mates && status.paired && status.app !== "mates") {
      $("pair").hidden = $("paired").hidden = true;
      message("Atualize o hub do Synara para ativar o Mates.");
      return;
    }
    if (status.hub) {
      $("connection-help").textContent = "Mantenha o computador ligado, com o Synara aberto.";
      $("device-help").textContent =
        "Toque numa notificação para abrir a conversa e responder. O acesso remoto e as notificações precisam de internet.";
      $("network-footer").textContent = "Conectado ao seu hub privado Synara.";
    }
    // Notification reconciliation can wait on the browser or a POST. Only the
    // status GET owns the polling slot, so those waits cannot freeze availability.
    statusReadComplete = true;
    statusRequest = undefined;
    scheduleAvailability();
    if ($("message").textContent === connectionError) message("");
    $("pair").hidden = status.paired;
    $("paired").hidden = !status.paired;
    $("install").hidden = Boolean(standalone);
    $("hosts-section").hidden = true;
    $("connection").textContent = !status.paired
      ? "Não conectado"
      : status.monitor.state === "connected"
        ? "Computador conectado"
        : "Computador indisponível";
    if (!status.paired) {
      if (mates) document.querySelector(".back").hidden = true;
      initialized = false;
      refreshGeneration += 1;
      // A disconnected or revoked device must not keep messages for a computer it lost.
      if (outboxAvailable) await outbox.clear().then(renderOutbox);
      return;
    }
    if (mates) prepareMatesLaunch();
    if (!mates && status.host && status.host !== lastHost) {
      lastHost = status.host;
      try {
        localStorage.setItem("synara-mobile-host-v1", status.host);
      } catch {}
    }
    const host = status.hosts?.find((entry) => entry.id === status.host);
    if (host?.online ?? status.monitor.state === "connected") void flushOutbox();
    if (status.hub || status.hosts?.length > 1) renderHosts();
    // Availability polling must not reset unsaved preferences or renew push endpoints.
    if (availabilityOnly && initialized) return;
    $("device-name").textContent = status.name;
    for (const key of Object.keys(mates ? {} : status.preferences))
      $("preferences").elements[key].checked = status.preferences[key];
    const firstVisit = !initialized;
    initialized = true;
    let browserSubscription = null;
    if (
      "serviceWorker" in navigator &&
      "Notification" in window &&
      Notification.permission === "granted"
    ) {
      const registration = await appRegistration();
      browserSubscription = await registration?.pushManager?.getSubscription();
      if (generation !== refreshGeneration || request.controller.signal.aborted) return;
      // Reconcile a rotated endpoint without asking for permission outside a tap.
      if (browserSubscription && status.subscribed)
        await api("subscribe", browserSubscription.toJSON());
    }
    if (generation !== refreshGeneration || request.controller.signal.aborted) return;
    const active = status.subscribed && Boolean(browserSubscription);
    if (mates && firstVisit && (!status.subscribed || active)) prepareMatesLaunch(true);
    $("push-state").textContent = active
      ? "Ativadas"
      : status.subscribed
        ? "Reativar neste aparelho"
        : "Desativadas";
    $("test").disabled = !active;
    $("disable").hidden = !status.subscribed && !browserSubscription;
    $("enable").hidden = active;
    $("push-detail").textContent = status.pushError
      ? "A entrega falhou. Confira a internet do computador e envie um novo teste."
      : status.lastPushAt
        ? "Último envio: " + new Date(status.lastPushAt).toLocaleString("pt-BR")
        : "";
  } catch (error) {
    if (statusRequest === request || (statusReadComplete && generation === refreshGeneration))
      throw error;
  } finally {
    clearTimeout(timeout);
    if (statusRequest === request) statusRequest = undefined;
  }
}
function scheduleAvailability() {
  clearTimeout(availabilityTimer);
  if (pageActive && !document.hidden)
    availabilityTimer = setTimeout(() => void refreshAvailability(), 5000);
}
async function refreshAvailability() {
  clearTimeout(availabilityTimer);
  if (!pageActive || document.hidden) return;
  try {
    await refresh({ availabilityOnly: true });
  } catch {
    if (pageActive && !document.hidden) $("connection").textContent = "Reconectando…";
  } finally {
    scheduleAvailability();
  }
}
function pauseAvailability() {
  clearTimeout(availabilityTimer);
  if (statusRequest?.availabilityOnly) statusRequest.controller.abort();
}
function action(id, fn, event = "click") {
  $(id).addEventListener(event, async (e) => {
    e.preventDefault();
    const button = e.submitter || e.currentTarget;
    button.disabled = true;
    try {
      await fn();
    } catch (error) {
      message(error.message);
    } finally {
      button.disabled = false;
    }
  });
}
action("install-app", async () => {
  if (!installPrompt) return;
  const prompt = installPrompt;
  installPrompt = null;
  $("install-app").hidden = true;
  await prompt.prompt();
  await prompt.userChoice;
});
action(
  "pair-form",
  async () => {
    let pairingCode = $("code").value.trim();
    if (pairingCode.startsWith("https://")) {
      const link = new URL(pairingCode);
      if (link.origin !== location.origin)
        throw new Error("Use o link de conexão deste computador.");
      pairingCode = new URLSearchParams(link.hash.slice(1)).get("pair") ?? "";
    }
    await api("pair", { code: pairingCode, name: $("name").value.trim() });
    $("code").value = "";
    message("Aparelho conectado.");
    await refresh();
  },
  "submit",
);
action(
  "preferences",
  async () => {
    const preferences = Object.fromEntries(
      ["completed", "failed", "approval", "input"].map((key) => [
        key,
        $("preferences").elements[key].checked,
      ]),
    );
    await api("preferences", preferences);
    message("Preferências salvas para este aparelho.");
  },
  "submit",
);
action("enable", async () => {
  if (ios && !standalone)
    throw new Error(`Adicione o ${appName} à Tela de Início e abra pelo ícone antes de ativar.`);
  if (!("Notification" in window) || !("PushManager" in window))
    throw new Error(
      "Use Chrome ou Samsung Internet atualizado no Android, ou o app da Tela de Início no iOS 16.4 ou mais recente.",
    );
  // Request directly from the user's tap; iOS requires this gesture.
  const permission = await Notification.requestPermission();
  if (permission !== "granted")
    throw new Error(
      `Permita notificações do ${appName} nas configurações do aparelho ou navegador e tente novamente.`,
    );
  const registration = await registerWorker();
  await navigator.serviceWorker.ready;
  const raw = atob(status.publicKey.replace(/-/g, "+").replace(/_/g, "/"));
  const applicationServerKey = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  let existing = await registration.pushManager.getSubscription();
  if (existing && !status.subscribed) {
    await existing.unsubscribe();
    existing = await registration.pushManager.getSubscription();
    if (existing)
      throw new Error(
        "Não foi possível renovar a inscrição. Feche o app e tente ativar novamente.",
      );
  }
  const subscription =
    existing ||
    (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey }));
  await api("subscribe", subscription.toJSON());
  message("Notificações ativadas. Envie um teste para conferir.");
  await refresh();
});
action("test", async () => {
  await api("test", {});
  message("Teste na fila de envio. Confira a Central de Notificações.");
  setTimeout(() => refresh().catch(() => {}), 2500);
});
action("disable", async () => {
  await api("unsubscribe", {});
  // Server opt-out is authoritative even if browser cleanup fails offline.
  try {
    const registration = await appRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    await subscription?.unsubscribe();
  } catch {}
  message("Notificações desativadas neste aparelho.");
  await refresh();
});
action("logout", async () => {
  await api("logout", {});
  if (outboxAvailable) await outbox.clear();
  message("Aparelho desconectado.");
  await refresh();
});
action(
  "reply-form",
  async () => {
    const text = $("reply-text").value.trim();
    if (!text || !replyThread) return;
    if (!outboxAvailable) throw new Error("Este navegador não guarda mensagens offline.");
    const commandId = crypto.randomUUID();
    await outbox.put({
      commandId,
      messageId: crypto.randomUUID(),
      threadId: replyThread,
      host: currentHost(),
      text,
      createdAt: new Date().toISOString(),
    });
    $("reply-text").value = "";
    await renderOutbox();
    // A flush already in flight may have read the queue before this entry.
    await flushing;
    await flushOutbox();
    const queued = (await outbox.all()).find((item) => item.commandId === commandId);
    message(
      !queued
        ? "Mensagem enviada."
        : (queued.failed ?? "Sem conexão. A mensagem sai quando o aparelho reconectar."),
    );
  },
  "submit",
);
action("outbox-retry", () => flushOutbox({ retryFailed: true }));
void renderOutbox().catch(() => {});
if ("serviceWorker" in navigator) registerWorker().catch(() => {});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pauseAvailability();
  else void refreshAvailability();
});
window.addEventListener("online", () => void refreshAvailability());
window.addEventListener("pagehide", () => {
  pageActive = false;
  pauseAvailability();
});
window.addEventListener("pageshow", () => {
  pageActive = true;
  void refreshAvailability();
});
refresh()
  .catch(() => message(connectionError))
  .finally(scheduleAvailability);
