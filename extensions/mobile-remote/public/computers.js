// Desktop picker: the Synara app opens this page on the companion's loopback
// address and switches hosts with the same /mobile/host route as the phone.
const $ = (id) => document.getElementById(id);
const osLabels = { macOS: "macOS", windows: "Windows", linux: "Linux" };
// Inline glyphs: upstream-served icons would follow the currently selected host.
const glyphs = {
  laptop: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
};
const icon = (name) =>
  `<span class="computer-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">${glyphs[name]}</svg></span>`;
let timer;

async function api(path, value) {
  const response = await fetch("/mobile/api/" + path, {
    cache: "no-store",
    ...(value && {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
    }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Não foi possível conectar.");
  return result;
}

function card(host, current) {
  const item = document.createElement("li");
  item.className = "computer";
  item.dataset.state = host.online ? "online" : host.error ? "error" : "offline";
  if (current) item.setAttribute("aria-current", "true");
  const detail = [host.id === "local" ? "Este computador" : null, osLabels[host.os]]
    .filter(Boolean)
    .join(" · ");
  const state = host.online ? "Disponível" : host.error || "Offline";
  item.innerHTML = `${icon(host.os === "macOS" ? "laptop" : "monitor")}<div class="computer-text"><strong></strong><small></small></div><span class="computer-state"></span>`;
  item.querySelector("strong").textContent = host.name;
  item.querySelector("small").textContent = detail || "Computador";
  item.querySelector(".computer-state").textContent = current ? "Aberto" : state;
  const open = document.createElement("a");
  open.className = current ? "button secondary" : "button";
  open.href = "/mobile/host/" + encodeURIComponent(host.id) + "?to=/";
  open.textContent = current ? "Voltar" : "Abrir";
  open.setAttribute("aria-label", `${open.textContent} ${host.name}`);
  if (!host.online && !current) {
    open.removeAttribute("href");
    open.setAttribute("aria-disabled", "true");
  }
  // The main Synara window already shows this computer.
  if (host.id !== "local") item.append(open);
  return item;
}

async function refresh() {
  clearTimeout(timer);
  try {
    let status = await api("status");
    const code = new URLSearchParams(location.hash.slice(1)).get("pair");
    if (code) history.replaceState(null, "", location.pathname);
    if (!status.paired && code) {
      await api("pair", { code, name: "Synara desktop" });
      status = await api("status");
    }
    if (!status.paired) {
      $("connection").textContent = "Não conectado";
      if (status.hub) {
        location.replace("/mobile");
        return;
      }
      $("message").textContent =
        "Este app não está conectado ao serviço remoto. Feche esta janela e abra File → Remote Computers… de novo.";
      return;
    }
    if (status.hub) {
      $("intro").textContent =
        "Abra um dos seus computadores. As conversas, os projetos e os agentes continuam rodando lá.";
      $("empty-title").textContent = "Nenhum computador conectado";
      $("empty-help").textContent =
        "Conecte um computador ao hub e mantenha o Synara aberto para acessá-lo aqui.";
      $("network-footer").textContent = "Conectado ao seu hub privado Synara.";
    }
    $("message").textContent = "";
    const online = status.hosts.filter((host) => host.online).length;
    $("connection").textContent = `${online} de ${status.hosts.length} disponíveis`;
    $("computers").replaceChildren(
      ...status.hosts.map((host) => card(host, host.id === status.host && host.id !== "local")),
    );
    $("empty").hidden = status.hosts.some((host) => host.id !== "local");
  } catch (error) {
    $("connection").textContent = "Reconectando…";
    $("message").textContent = error.message;
  }
  if (!document.hidden) timer = setTimeout(refresh, 5000);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
window.addEventListener("online", () => void refresh());
void refresh();
