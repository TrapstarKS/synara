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
let threads = [];
const filters = { computer: null, project: null };
const stateLabels = {
  running: "Rodando",
  interrupted: "Interrompida",
  completed: "Concluída",
  error: "Falhou",
};
const unique = (values) => [...new Set(values.filter(Boolean))];

// Pure: the chips offered for a thread list. Projects follow the chosen computer.
function threadFacets(list, computer) {
  const computers = [];
  for (const thread of list)
    if (!computers.some((entry) => entry.id === thread.computerId))
      computers.push({ id: thread.computerId, name: thread.computer });
  const scoped = computer ? list.filter((thread) => thread.computerId === computer) : list;
  return { computers, projects: unique(scoped.map((thread) => thread.project)).toSorted() };
}

// Pure: both filters apply together; null means "all".
function filterThreads(list, { computer, project }) {
  return list.filter(
    (thread) =>
      (!computer || thread.computerId === computer) && (!project || thread.project === project),
  );
}

function threadStatus(thread) {
  if (thread.approval) return ["error", "Aguardando aprovação"];
  if (thread.input) return ["error", "Aguardando resposta"];
  return [
    thread.state === "running" ? "online" : thread.state === "error" ? "error" : "offline",
    stateLabels[thread.state] ?? "",
  ];
}

function chips(id, label, options, key) {
  const group = $(id);
  group.hidden = options.length < 2;
  group.replaceChildren(
    ...[{ value: null, name: label }, ...options].map(({ value, name }) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "secondary chip";
      chip.textContent = name;
      chip.setAttribute("aria-pressed", String(filters[key] === value));
      chip.addEventListener("click", () => {
        filters[key] = value;
        renderThreads();
      });
      return chip;
    }),
  );
}

function renderThreads() {
  const facets = threadFacets(threads, filters.computer);
  if (!facets.computers.some((entry) => entry.id === filters.computer)) filters.computer = null;
  if (!facets.projects.includes(filters.project)) filters.project = null;
  const several = facets.computers.length > 1;
  chips(
    "computer-filters",
    "Todos os computadores",
    facets.computers.map((entry) => ({ value: entry.id, name: entry.name })),
    "computer",
  );
  chips(
    "project-filters",
    "Todos os projetos",
    facets.projects.map((name) => ({ value: name, name })),
    "project",
  );
  $("threads-section").hidden = threads.length === 0;
  $("threads").replaceChildren(
    ...filterThreads(threads, filters).map((thread) => {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.className = "computer thread";
      // Server-built host switch; anything else is not followed.
      if (String(thread.url).startsWith("/mobile/host/")) link.href = thread.url;
      const [state, label] = threadStatus(thread);
      link.dataset.state = state;
      link.innerHTML = `<div class="computer-text"><strong></strong><small></small></div><span class="computer-state"></span>`;
      link.querySelector("strong").textContent = thread.title || "Sem título";
      link.querySelector("small").textContent =
        [thread.project, several ? thread.computer : null].filter(Boolean).join(" · ") ||
        "Sem projeto";
      link.querySelector(".computer-state").textContent = label;
      item.append(link);
      return item;
    }),
  );
}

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
    // Thread metadata is best effort; the computer list stays usable without it.
    threads = (await api("threads").catch(() => null))?.threads ?? threads;
    renderThreads();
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
