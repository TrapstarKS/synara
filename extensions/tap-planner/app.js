"use strict";
const $ = (id) => document.getElementById(id);
const node = (name, content, cls) => {
  const el = document.createElement(name);
  if (content != null) el.textContent = content;
  if (cls) el.className = cls;
  return el;
};
const money = (n) =>
  n == null
    ? "Não informado"
    : (n / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const date = (s) => (s ? s.split("-").toReversed().join("/") : "Não informada");
const utc = (s) => new Date(s + "T12:00:00Z");
const shortDay = (s) =>
  utc(s)
    .toLocaleDateString("pt-BR", { day: "numeric", month: "short", timeZone: "UTC" })
    .replace(" de ", " ")
    .replace(".", "");
const monthLabel = (s) =>
  utc(s + "-01").toLocaleDateString("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" });
function savingsText(row) {
  if (row.documentedSavings == null) return "A apurar";
  const value = row.documentedSavings;
  return (
    money(Math.abs(value)) +
    (value < 0 ? " a mais" : "") +
    (row.realSavings == null ? " (parcial)" : "")
  );
}
const iso = (d) => d.toISOString().slice(0, 10);
const add = (s, n) => iso(new Date(+utc(s) + n * 86400000));
const remaining = (start, end) => Math.round((utc(end) - utc(start)) / 86400000);
const inside = (d, ranges) => ranges.some(([a, b]) => a <= d && d < b);
const btn = (label, fn) => {
  const b = node("button", label);
  b.type = "button";
  b.addEventListener("click", fn);
  return b;
};
let state, month, selected, editing;
async function api(path, data) {
  const opt = data
    ? {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }
    : {};
  const r = await fetch(path, opt);
  if (!r.ok) {
    const msg = await r.text();
    let why;
    try {
      why = JSON.parse(msg).error;
    } catch {
      why = msg;
    }
    throw Error(why || "Falha ao atualizar o painel.");
  }
  return r.json();
}
let requestNumber = 0;
async function load() {
  const request = ++requestNumber;
  try {
    const next = await api("state");
    if (request !== requestNumber) return;
    const initialLoad = document.querySelector("main").classList.contains("loading");
    const changed =
      initialLoad ||
      !state ||
      next.revision !== state.revision ||
      next.asOf !== state.asOf ||
      next.ready !== state.ready ||
      next.agentUrl !== state.agentUrl;
    state = next;
    if (changed) {
      month ??= state.asOf.slice(0, 7);
      selected ??= state.asOf;
      render();
    } else syncTheme();
    document.querySelector("main").classList.remove("loading");
    $("load-error").hidden = true;
    if (initialLoad) requestAnimationFrame(() => window.scrollTo(0, 0));
  } catch (e) {
    if (request !== requestNumber) return;
    $("load-error").hidden = false;
    $("error").textContent =
      (state ? "Não foi possível atualizar. " : "Não foi possível abrir o painel. ") + e.message;
    if (!state) $("updated").textContent = "Dados indisponíveis";
  }
}
$("reload").addEventListener("click", load);
const labels = {
  limit: "Limite de contas (1 a 12)",
  monthOffset: "Mês de comparação",
  expires: "Primeiro dia sem acesso",
  resubscribe: "Data da reassinatura",
  resubPrice: "Preço da reassinatura",
  resubCycle: "Ciclo após reassinar",
  resubFixed: "Duração do novo ciclo em dias",
  receipt: "Identificador do lançamento",
  name: "Nome da conta",
  identifier: "Identificação",
  start: "Data de início",
  plan: "Nome do plano",
  price: "Preço por ciclo",
  original: "Primeira renovação prevista",
  renewal: "Próxima renovação no TAP",
  changed: "Data da última troca de plano",
  serviceUntil: "Primeiro dia fora do período pago",
  status: "Situação",
  cycle: "Ciclo de cobrança",
  fixed: "Duração do ciclo em dias",
  anchor: "Dia de cobrança do mês",
  eligibility: "Oferta na próxima renovação",
  signup: "Data planejada para assinar",
  account: "Conta",
  end: "Primeiro dia sem promoção",
  date: "Data do pagamento",
  amount: "Valor pago",
  baseline: "Preço pelo mesmo acesso sem a estratégia",
  note: "Observação",
  regular: "Preço integral",
  cheaper: "Preço do plano inferior",
};
const inclusiveLabels = {
  expires: "Último dia com acesso antes de reassinar",
  serviceUntil: "Último dia de acesso pago",
  end: "Último dia da promoção",
};
const kinds = {
  resubscribe: "Reassinatura confirmada",
  accounts: "Conta",
  payments: "Pagamento",
  promos: "Promoção confirmada",
  scenario: "Simulação",
};
const formGroups = {
  accounts: [
    ["", ["name", "status", "renewal", "price"]],
    ["Assinatura e acesso", ["identifier", "plan", "start", "expires", "serviceUntil", "signup"]],
    ["Cobrança e oferta", ["cycle", "fixed", "anchor", "eligibility", "original", "changed"]],
    ["Planejar reassinatura", ["resubscribe", "resubPrice", "resubCycle", "resubFixed"]],
  ],
  resubscribe: [
    ["", ["date", "amount", "renewal", "plan"]],
    ["Calcular economia", ["baseline"]],
  ],
  payments: [
    ["", ["account", "date", "amount", "note"]],
    ["Calcular economia", ["baseline"]],
  ],
  promos: [["", ["account", "start", "end"]]],
  scenario: [
    ["", ["limit", "monthOffset"]],
    ["Preços e ciclo da simulação", ["regular", "cheaper", "cycle", "fixed"]],
  ],
};
const options = {
  monthOffset: [
    ["0", "Este mês"],
    ["1", "Próximo mês"],
    ["2", "Daqui a dois meses"],
  ],
  cycle: [
    ["desconhecido", "A confirmar"],
    ["mensal", "Todo mês"],
    ["fixo", "A cada X dias"],
  ],
  status: [
    ["ativa", "Ativa"],
    ["planejada", "Planejada"],
    ["pausada", "Pausada"],
    ["encerrada", "Encerrada"],
  ],
  eligibility: [
    ["desconhecida", "A confirmar"],
    ["confirmada", "Confirmada"],
    ["indisponível", "Indisponível"],
  ],
};
const dates = new Set([
  "start",
  "original",
  "renewal",
  "signup",
  "changed",
  "serviceUntil",
  "end",
  "date",
  "expires",
  "resubscribe",
]);
const cash = new Set(["price", "amount", "baseline", "regular", "cheaper", "resubPrice"]);
const numbers = new Set(["fixed", "anchor", "resubFixed", "limit", "monthOffset"]);
function openForm(kind, id, defaults = {}) {
  const old =
    (kind === "resubscribe" ? null : kind === "scenario" ? state.scenario : state[kind][id]) || {};
  const row = { ...old, ...defaults };
  const existing = Object.keys(old).length > 0;
  const initial = new Map();
  editing = { kind, id, rev: state.revision, old, op: crypto.randomUUID(), initial, defaults };
  const form = $("form");
  const fields = $("fields");
  fields.replaceChildren();
  $("form-error").textContent = "";
  $("dialog-title").textContent =
    kind === "accounts" && existing
      ? "Editar " + (old.name || "conta")
      : kind === "resubscribe"
        ? "Registrar reassinatura paga"
        : kind === "scenario"
          ? "Ajustar simulação"
          : (existing ? "Editar " : "Registrar ") + kinds[kind].toLowerCase();
  form.querySelector("[type=submit]").disabled = false;
  const wrappers = {};
  for (const [title, keys] of formGroups[kind]) {
    const grid = node("div", null, "form-grid");
    if (title) {
      const group = node("details", null, "form-group");
      group.append(node("summary", title), grid);
      fields.append(group);
    } else {
      fields.append(grid);
    }
    for (const k of keys) {
      const wrap = node("div", null, "form-field");
      wrappers[k] = wrap;
      const label = node("label", (inclusiveLabels[k] || labels[k]) + (cash.has(k) ? " (R$)" : ""));
      const choices =
        k === "account"
          ? Object.entries(state.accounts).map(([key, a]) => [key, a.name])
          : options[k === "resubCycle" ? "cycle" : k];
      const input = node(choices ? "select" : "input");
      input.name = k;
      input.id = "tap-edit-" + k;
      label.htmlFor = input.id;
      if (choices) {
        for (const [value, text] of choices) {
          if (kind === "scenario" && value === "desconhecido") continue;
          input.add(new Option(text, value));
        }
        if (row[k] != null) input.value = row[k];
      } else {
        input.type = dates.has(k) ? "date" : cash.has(k) || numbers.has(k) ? "number" : "text";
        if (dates.has(k)) {
          input.min = inclusiveLabels[k] ? "1999-12-31" : "2000-01-01";
          input.max = k === "date" ? state.asOf : inclusiveLabels[k] ? "2199-12-30" : "2199-12-31";
        } else if (cash.has(k) || numbers.has(k)) {
          input.step = cash.has(k) ? "0.01" : "1";
          input.min = cash.has(k) ? "0" : "1";
          input.max = cash.has(k) ? "100000" : k === "limit" ? "12" : k === "anchor" ? "31" : "366";
        }
        if (row[k] != null) {
          input.value = cash.has(k)
            ? (row[k] / 100).toFixed(2)
            : inclusiveLabels[k]
              ? add(row[k], -1)
              : row[k];
        }
      }
      input.required =
        ["name", "account", "amount", "date", "regular"].includes(k) ||
        (kind === "promos" && dates.has(k));
      initial.set(k, input.value);
      wrap.append(label, input);
      grid.append(wrap);
      let hint = "";
      if (k === "resubscribe") hint = "O lembrete avisa quando chegar a hora de reassinar.";
      if (k === "end" || k === "expires")
        hint = "Inclua o último dia inteiro em que o acesso vale.";
      if (kind === "resubscribe" && k === "renewal")
        hint = "Se o TAP ainda não mostrou a nova data, deixe em branco.";
      if (k === "baseline")
        hint =
          "Informe quanto pagaria normalmente. Use zero para uma conta que só contratou por causa da oferta, ou deixe em branco se ainda não souber.";
      if (hint) {
        const help = node("small", hint);
        help.id = input.id + "-help";
        input.setAttribute("aria-describedby", help.id);
        wrap.append(help);
      }
      if (k === "baseline") {
        wrap.classList.add("reference-field");
        wrap.append(
          btn("Usar preço integral de " + money(state.scenario.regular), () => {
            input.value = (state.scenario.regular / 100).toFixed(2);
            input.focus();
          }),
        );
      }
    }
  }
  const controls = form.elements;
  const updateCycle = (cycleKey, fixedKey) => {
    const fixed = controls[cycleKey].value === "fixo";
    wrappers[fixedKey].hidden = !fixed;
    controls[fixedKey].disabled = !fixed;
    controls[fixedKey].required = fixed;
    if (cycleKey === "cycle" && wrappers.anchor) {
      wrappers.anchor.hidden = controls.cycle.value !== "mensal";
      controls.anchor.disabled = wrappers.anchor.hidden;
    }
  };
  for (const [cycle, fixed] of [
    ["cycle", "fixed"],
    ["resubCycle", "resubFixed"],
  ]) {
    if (!wrappers[cycle]) continue;
    controls[cycle].addEventListener("change", () => updateCycle(cycle, fixed));
    updateCycle(cycle, fixed);
  }
  if (kind === "accounts") {
    const placeNextDate = () => {
      const planned = controls.status.value === "planejada";
      wrappers.price.before(planned ? wrappers.signup : wrappers.renewal);
      wrappers.serviceUntil.after(planned ? wrappers.renewal : wrappers.signup);
    };
    controls.status.addEventListener("change", placeNextDate);
    placeNextDate();
  }
  if (kind === "promos") {
    const limitEnd = () => {
      controls.end.min = controls.start.value || "2000-01-01";
    };
    controls.start.addEventListener("input", limitEnd);
    limitEnd();
  }
  $("edit").showModal();
  fields.querySelector("input, select")?.focus();
}
$("form").addEventListener(
  "invalid",
  (ev) => {
    const group = ev.target.closest("details");
    if (group) group.open = true;
  },
  true,
);
$("form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const attempt = editing;
  const { kind, id, rev, old, op, initial, defaults } = attempt;
  const submit = $("form").querySelector("[type=submit]");
  if (submit.disabled) return;
  const fields = {};
  for (const [k, raw] of new FormData($("form"))) {
    if (Object.keys(old).length && !Object.hasOwn(defaults, k) && raw === initial.get(k)) continue;
    let value = raw;
    if (raw === "" && old[k] == null) continue;
    if (raw === "" && (dates.has(k) || cash.has(k) || numbers.has(k))) value = null;
    else if (cash.has(k)) value = Math.round(Number(raw) * 100);
    else if (numbers.has(k)) value = Number(raw);
    else if (inclusiveLabels[k] && raw) value = add(raw, 1);
    if ((old[k] ?? null) !== value) fields[k] = value;
  }
  if (kind === "resubscribe") {
    fields.receipt = op;
    fields.renewal ??= null;
  }
  if (!Object.keys(fields).length) {
    $("edit").close();
    return;
  }
  submit.disabled = true;
  try {
    await api("change", { kind, id, revision: rev, operation: op, fields });
    if (editing === attempt) $("edit").close();
    await load();
  } catch (e) {
    await load();
    if (editing === attempt) {
      $("form-error").textContent =
        e.message + (state.revision !== rev ? " Feche e reabra para ver as mudanças." : "");
    }
  } finally {
    if (editing === attempt) submit.disabled = false;
  }
});
const acct = (k) => state.accounts[k]?.name || "Nova conta";
const daysLabel = (count) => count + (count === 1 ? " dia" : " dias");
function gapsText(gaps) {
  if (!gaps.length) return "Nenhum intervalo.";
  return gaps
    .map(([a, b]) => {
      const n = remaining(a, b);
      return n === 1
        ? date(a) + " (1 dia)"
        : date(a) + " a " + date(add(b, -1)) + " (" + n + " dias)";
    })
    .join(" · ");
}
function gapDetails(gaps) {
  const n = gaps.reduce((sum, [a, b]) => sum + remaining(a, b), 0);
  if (!n) return "0 dias";
  const element = node("details");
  element.append(node("summary", n + " dias"), node("small", gapsText(gaps)));
  return element;
}
function planFold(id, title, hint, ...children) {
  const section = node("details", null, "plan-fold");
  section.id = id;
  section.open = $(id)?.open ?? false;
  const summary = node("summary");
  summary.append(node("strong", title));
  if (hint) summary.append(node("small", hint));
  const body = node("div", null, "fold-body");
  body.append(...children);
  section.append(summary, body);
  return section;
}
function planFacts(pairs) {
  const list = node("dl", null, "plan-facts");
  for (const [label, value] of pairs) {
    const detail = node("dd");
    if (value instanceof Node) detail.append(value);
    else detail.textContent = value;
    const pair = node("div");
    pair.append(node("dt", label), detail);
    list.append(pair);
  }
  return list;
}
function renderGapPlan() {
  const a = state.assessment;
  const rotation = a.rotation;
  const comparison = [
    ["Período", date(a.from) + " a " + date(add(a.until, -1))],
    ["Com promoção no limite atual", a.cap.distinctScenarioDays + " de " + a.days + " dias"],
    ["Sem promoção", gapsText(a.cap.gaps)],
    ["Maior intervalo sem promoção", daysLabel(a.cap.longestGap)],
    ["Sem acesso confirmado", gapsText(a.serviceUnconfirmed)],
    [
      "Sem acesso previsto com as contas ativas e a reassinatura planejada",
      gapsText(a.serviceScenarioGaps),
    ],
  ];
  const comparisonRows = state.finance.comparison.filter(
    (row) => Math.abs(row.count - state.scenario.limit) <= 1,
  );
  const body = [];
  if (rotation) {
    body.push(node("p", date(rotation.firstDay) + " a " + date(rotation.lastDayInclusive)));
    body.push(
      planFacts(
        comparisonRows.map((row) => [
          row.count +
            (row.count === 1 ? " conta" : " contas") +
            (row.count === state.scenario.limit ? " · limite atual" : ""),
          daysLabel(row.rotationPromoDays) + " com promoção",
        ]),
      ),
    );
  }
  body.push(
    node(
      "p",
      "Cada conta adicional custa " + money(state.scenario.regular) + " no ciclo integral.",
    ),
  );
  body.push(node("h4", "Cobertura em " + monthLabel(a.from.slice(0, 7))), planFacts(comparison));
  body.push(
    node(
      "p",
      "Entre as sequências comparadas até o limite, " +
        a.efficientCount +
        (a.efficientCount === 1 ? " conta alcança" : " contas alcançam") +
        " a maior cobertura promocional deste mês.",
    ),
  );
  body.push(node("p", state.advice));
  $("gaps").replaceChildren(
    planFold(
      "compare-coverage",
      "Comparar limites de contas",
      state.scenario.limit + " no plano atual",
      ...body,
    ),
  );
}

const sections = ["visao", "contas", "calendario", "planejamento", "financas", "historico"];
function showSection(event) {
  const name = location.hash.slice(1);
  const current = sections.includes(name) ? name : "visao";
  for (const id of sections) $(id).hidden = id !== current;
  const parent = { calendario: "planejamento", historico: "contas" }[current];
  for (const a of document.querySelectorAll(".view-nav a")) {
    if (a.hash === "#" + current) a.setAttribute("aria-current", "page");
    else if (a.hash === "#" + parent) a.setAttribute("aria-current", "location");
    else a.removeAttribute("aria-current");
  }
  const section = $(current);
  if (event && section.contains(document.activeElement)) return;
  if (event && !document.activeElement?.closest(".view-nav")) {
    const heading = section.querySelector("h2");
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  window.scrollTo(0, 0);
}
function jumpToAccount(id) {
  location.hash = "contas";
  showSection();
  const card = document.getElementById("account-" + id);
  if (!card) return;
  card.querySelector("details").open = true;
  card.querySelector("summary").focus();
}
function nextStep() {
  if (!Object.keys(state.accounts).length) return null;
  const candidates = [];
  for (const [id, a] of Object.entries(state.accounts)) {
    const propose = (day, title, detail, label = "Ver conta", run = () => jumpToAccount(id)) =>
      candidates.push({ day, title, detail, label, run, group: "Próxima ação" });
    if (a.status === "planejada" && a.signup) {
      propose(
        a.signup,
        a.signup <= state.asOf ? "Confirmar contratação" : "Revisar contratação",
        a.name + " · Assinatura planejada para " + date(a.signup) + ".",
      );
    }
    if (a.status !== "ativa") continue;
    const rp = state.repurchases[id];
    if (rp) {
      const due = rp.signup <= state.asOf;
      propose(
        rp.signup,
        due ? "Confirmar reassinatura" : "Reassinar " + a.name,
        (due ? a.name + " · Confirme se já pagou." : "Reassinatura manual.") +
          (rp.price != null ? " Valor previsto de " + money(rp.price) + "." : ""),
        due ? "Registrar se já paguei" : "Ver conta",
        due ? () => openForm("resubscribe", id, { amount: rp.price }) : () => jumpToAccount(id),
      );
    }
    if (a.awaitingRenewal || (!rp && (!a.renewal || a.renewal < state.asOf))) {
      propose(
        a.renewal && a.renewal < state.asOf ? a.renewal : state.asOf,
        "Atualizar a renovação",
        a.name + " · Informe a data que aparece no TAP.",
        "Atualizar conta",
        () => openForm("accounts", id),
      );
    }
    if (a.renewal && a.renewal >= state.asOf && (!rp || a.renewal < rp.signup)) {
      propose(
        a.renewal,
        "Conferir a cobrança",
        a.name + " · Veja no TAP se houve cobrança em " + shortDay(a.renewal) + ".",
      );
    }
    for (const w of state.calendar.intervals) {
      if (
        w.account !== id ||
        w.status !== "estimada" ||
        w.start < state.asOf ||
        w.source === "reassinaturaPlanejada" ||
        (a.awaitingRenewal && w.start === a.renewal)
      )
        continue;
      const when = add(w.start, -1);
      if (when < state.asOf) continue;
      propose(
        when,
        "Conferir oferta da " + a.name,
        "Veja se o TAP oferece os sete dias antes de trocar o plano.",
      );
    }
  }
  const first = candidates.toSorted((a, b) => a.day.localeCompare(b.day))[0];
  const suggestion = state.future[0];
  if (suggestion && (!first || suggestion.signup < first.day)) {
    return {
      day: suggestion.signup,
      group: "Sugestão do plano",
      title: "Avaliar " + acct(suggestion.account),
      detail: "A contratação é opcional. Confira as datas e o custo no planejamento.",
      label: "Ver sugestão",
      run: () => {
        location.hash = "planejamento";
        showSection();
        $("slots").querySelector(".rotation-item button")?.focus();
      },
    };
  }
  if (first) return first;
  const r = state.nextAction;
  return r
    ? {
        day: r.day,
        group: "Próximo lembrete",
        title: "Conferir o planejamento",
        detail: r.message,
        label: "Ver lembretes",
        run: () => {
          location.hash = "planejamento";
          showSection();
          const fold = $("plan-reminders");
          fold.open = true;
          fold.querySelector("summary").focus();
        },
      }
    : null;
}
function drawOverview() {
  $("quick-limit").textContent = "Ajustar limite · " + state.scenario.limit + " contas";
  const id = state.nextAccount;
  const a = state.accounts[id];
  const promo =
    a?.status === "ativa" &&
    Object.values(state.promos)
      .filter((p) => p.account === id && p.start <= state.asOf && state.asOf < p.end)
      .toSorted((x, y) => y.end.localeCompare(x.end))[0];
  const end = a?.status === "ativa" && (a.serviceUntil || a.expires);
  const usable = Boolean(promo || (end && end > state.asOf && (!a.start || a.start <= state.asOf)));
  $("today-account").textContent = usable ? a.name : "Acesso a confirmar";
  $("today-status").textContent = promo ? "Em promoção" : usable ? "Acesso pago" : "Pendente";
  $("today-status").classList.toggle("available", usable);
  $("today-detail").textContent = promo
    ? "Promoção confirmada até " + shortDay(add(promo.end, -1)) + ", inclusive."
    : usable
      ? "Acesso registrado até " + shortDay(add(end, -1)) + ", inclusive."
      : "Confira o período de acesso de uma conta no TAP.";
  const resub = usable && state.repurchases[id];
  $("today-resub").hidden = !resub;
  $("today-resub").textContent = resub
    ? "Reassinatura planejada · " +
      shortDay(resub.signup) +
      (resub.price != null ? " · " + money(resub.price) : "")
    : "";
  $("today-link").replaceChildren(
    btn(usable ? "Detalhes da conta" : "Ver contas", () =>
      usable ? jumpToAccount(id) : (location.hash = "contas"),
    ),
  );
  const next = nextStep();
  $("next-label").textContent = next?.group || "Próxima ação";
  $("next-title").textContent = next?.title || "Nenhuma ação agendada";
  $("next-date").hidden = !next;
  $("next-date").textContent = next
    ? (next.day < state.asOf ? "Pendente · " : next.day === state.asOf ? "Hoje · " : "") +
      shortDay(next.day)
    : "";
  $("next-detail").textContent =
    next?.detail || "As próximas datas aparecem quando você registra uma conta ou define um plano.";
  $("next-control").replaceChildren(...(next ? [btn(next.label, next.run)] : []));
  const r = state.assessment.rotation;
  const preview = $("rotation-preview");
  preview.replaceChildren();
  if (!r || !Object.keys(state.accounts).length) {
    preview.append(node("p", "Ainda não há datas para montar a rotação."));
    return;
  }
  const heading = node("div", null, "rotation-caption");
  heading.append(
    node("strong", r.promoDays + " de " + r.days + " dias com promoção"),
    node(
      "small",
      shortDay(r.firstDay) +
        (r.firstDay.slice(0, 4) !== r.lastDayInclusive.slice(0, 4)
          ? " " + r.firstDay.slice(0, 4)
          : "") +
        " – " +
        shortDay(r.lastDayInclusive) +
        " " +
        r.lastDayInclusive.slice(0, 4),
    ),
  );
  preview.append(heading);
  const spans = [
    ...state.calendar.intervals.filter((x) => x.start <= r.lastDayInclusive && x.end > r.firstDay),
    ...state.future.map((x) => ({ account: x.account, start: x.renewal, end: x.end })),
  ].toSorted((a, b) => a.start.localeCompare(b.start));
  for (const p of spans) {
    const row = btn("", () => {
      selected = p.start < r.firstDay ? r.firstDay : p.start;
      month = selected.slice(0, 7);
      $("include-slots").checked = true;
      renderCalendar();
      location.hash = "calendario";
    });
    row.className = "rotation-row";
    const track = node("span", null, "rotation-track");
    track.setAttribute("aria-hidden", "true");
    for (let i = 0; i < r.days; i++) {
      const d = add(r.firstDay, i);
      const cell = node("i");
      if (p.start <= d && d < p.end)
        cell.className = inside(d, r.overlap) ? "shared-day" : "offer-day";
      track.append(cell);
    }
    row.append(
      node("span", acct(p.account), "rotation-name"),
      track,
      node("small", shortDay(p.start) + " – " + shortDay(add(p.end, -1))),
    );
    preview.append(row);
  }
  const notes = node("p", null, "rotation-notes");
  notes.append(
    node("span", daysLabel(r.gapDays) + " sem promoção"),
    node("span", daysLabel(r.overlapDays) + " de sobreposição"),
  );
  preview.append(notes);
}
function accountCard(id, a) {
  const art = node("article", null, "account-card");
  art.id = "account-" + id;
  const det = node("details"),
    summary = node("summary");
  const mark = node("span", a.name.match(/\d+/)?.[0] || a.name.slice(0, 1), "account-mark");
  mark.setAttribute("aria-hidden", "true");
  const info = node("span", null, "account-info");
  info.append(node("strong", a.name));
  if (a.identifier || a.plan) info.append(node("small", a.identifier || a.plan));
  const summaryText =
    a.status === "planejada"
      ? a.signup
        ? (a.signup < state.asOf ? "Contratação a confirmar · " : "Contratação prevista · ") +
          shortDay(a.signup)
        : "Sem data marcada"
      : a.status !== "ativa"
        ? a.status
        : a.renewal
          ? (a.renewal < state.asOf ? "Renovação a confirmar · " : "Renovação · ") +
            shortDay(a.renewal)
          : "Renovação a confirmar";
  summary.append(mark, info, node("small", summaryText, "account-due"));
  const dl = node("dl");
  const until = state.accessEnds[id],
    rp = state.repurchases[id];
  const rows = [
    ["Plano", a.plan],
    ["Valor atual", a.price != null && money(a.price)],
    ["Início", a.start && date(a.start)],
    ["Última contratação", a.latestStart && date(a.latestStart)],
    ["Renovação original", a.original && date(a.original)],
    ["Renovação atual", a.renewal && date(a.renewal)],
    ["Última troca", a.changed && date(a.changed)],
    ["Ciclo", a.cycle !== "desconhecido" && a.cycle],
    ["Oferta", a.eligibility !== "desconhecida" && a.eligibility],
    [
      "Acesso até o fim de",
      until
        ? date(until.lastDayWithAccessInclusive)
        : a.serviceUntil && date(add(a.serviceUntil, -1)),
    ],
    ["Reassinatura planejada", rp && date(rp.signup)],
    ["Valor previsto", rp?.price != null && money(rp.price)],
    ["Renovação estimada após reassinar", rp?.firstRenewal && date(rp.firstRenewal)],
  ];
  for (const [label, value] of rows) if (value) dl.append(node("dt", label), node("dd", value));
  const actions = node("div", null, "account-actions");
  actions.append(
    btn("Editar conta", () => openForm("accounts", id)),
    btn("Registrar promoção", () => openForm("promos", crypto.randomUUID(), { account: id })),
  );
  if (rp)
    actions.append(
      btn("Registrar reassinatura paga", () =>
        openForm("resubscribe", id, { date: state.asOf, amount: rp.price }),
      ),
    );
  det.open = document.getElementById(art.id)?.querySelector("details")?.open ?? false;
  det.append(summary);
  if (dl.childElementCount) det.append(dl);
  det.append(actions);
  art.append(det);
  return art;
}
function syncTheme() {
  const embedded = window.parent !== window;
  document.documentElement.classList.toggle("embedded", embedded);
  if (!embedded) {
    document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
    return;
  }
  try {
    const parentDoc = window.parent.document,
      root = parentDoc.documentElement;
    document.documentElement.dataset.theme =
      parentDoc.querySelector("[data-theme]")?.dataset.theme || root.dataset.theme || "dark";
  } catch {
    document.documentElement.dataset.theme = "dark";
  }
}
syncTheme();
showSection();
window.addEventListener("hashchange", showSection);
$("quick-limit").addEventListener("click", () => openForm("scenario", "default"));
function render() {
  syncTheme();
  $("updated").textContent =
    utc(state.asOf).toLocaleDateString("pt-BR", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }) + " · São Paulo";
  $("connect").hidden = state.ready;
  $("chat").hidden = false;
  $("chat").href = state.agentUrl;
  const f = state.finance;
  const current = state.asOf.slice(0, 7);
  const m = f.byMonth[current];
  const period = monthLabel(current);
  $("money-month").textContent =
    "Gastos de " + utc(state.asOf).toLocaleDateString("pt-BR", { month: "long", timeZone: "UTC" });
  $("base-price").textContent =
    "Plano integral por conta · " +
    money(state.scenario.regular) +
    (state.scenario.cycle === "mensal" ? " por mês" : " a cada " + state.scenario.fixed + " dias");
  const metrics = [
    [
      "Pago no mês",
      money(m.paid),
      m.entries
        ? m.entries + (m.entries === 1 ? " pagamento registrado" : " pagamentos registrados")
        : "Sem pagamentos registrados",
    ],
    [
      "Economia no mês",
      savingsText(m),
      m.compared
        ? m.compared === m.entries
          ? m.entries === 1
            ? "1 lançamento comparado"
            : m.entries + " lançamentos comparados"
          : m.compared + " de " + m.entries + " lançamentos comparados"
        : "Falta o valor de referência",
    ],
    [
      "Ainda previsto",
      !m.scheduledCount
        ? "Sem previsão"
        : m.scheduledCount === m.unknownPrices
          ? "A confirmar"
          : money(m.scheduledAmount),
      m.unknownPrices
        ? m.unknownPrices +
          (m.unknownPrices === 1 ? " cobrança com valor pendente" : " cobranças com valor pendente")
        : "Até o fim do mês",
    ],
  ];
  drawOverview();
  $("stats").replaceChildren(
    ...metrics.map(([l, v, hint]) => {
      const a = node("div", null, "metric");
      a.append(node("small", l), node("strong", v), node("small", hint));
      return a;
    }),
  );
  const groups = new Map();
  for (const [id, account] of Object.entries(state.accounts)) {
    const group =
      account.status === "ativa"
        ? "Ativas"
        : account.status === "planejada"
          ? "Planejadas"
          : "Pausadas e encerradas";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(accountCard(id, account));
  }
  $("cards").replaceChildren();
  for (const title of ["Ativas", "Planejadas", "Pausadas e encerradas"]) {
    const list = groups.get(title);
    if (list) $("cards").append(node("h3", title + " · " + list.length), ...list);
  }
  if (!groups.size)
    $("cards").append(node("p", "Nenhuma conta cadastrada. Use Adicionar conta para começar."));
  renderCalendar();
  renderGapPlan();
  const fixed = state.scenario.cycle === "fixo";
  const rotation = state.assessment.rotation;
  const slots = $("slots");
  const sectionHeading = node("div", null, "heading rotation-heading");
  sectionHeading.append(node("h3", "Sequência de promoções"));
  slots.replaceChildren(sectionHeading);
  if (rotation) {
    sectionHeading.append(
      node("small", date(rotation.firstDay) + " a " + date(rotation.lastDayInclusive)),
    );
    slots.append(
      planFacts([
        ["Cobertura estimada", rotation.promoDays + " de " + rotation.days + " dias"],
        ["Sem promoção", daysLabel(rotation.gapDays)],
        ["Sobreposição", daysLabel(rotation.overlapDays)],
      ]),
    );
    const coverage = [
      ["Dias sem promoção", gapsText(rotation.gaps)],
      ["Duas ou mais contas em promoção", gapsText(rotation.overlap)],
      [
        "Acesso ao executar o plano",
        rotation.serviceScenarioGaps.length
          ? "Sem cobertura prevista em " + gapsText(rotation.serviceScenarioGaps)
          : "Previsto durante todo o período.",
      ],
    ];
    slots.append(
      planFold("rotation-coverage", "Ver datas de cobertura", null, planFacts(coverage)),
    );
  }
  const sequence = [
    ...state.calendar.intervals.filter((p) => p.end > state.asOf),
    ...state.future.map((x) => ({
      account: x.account,
      start: x.renewal,
      end: x.end,
      signup: x.signup,
      status: "simulada",
    })),
  ].toSorted((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  const ongoing = node("ol", null, "rotation-list");
  const upcoming = node("ol", null, "rotation-list");
  let previousEnd;
  for (const x of sequence) {
    const inProgress = x.start <= state.asOf;
    const row = node("li", null, "rotation-item");
    row.dataset.status = x.status;
    const heading = node("div", null, "rotation-line");
    const identity = node("div", null, "rotation-identity");
    const status =
      x.status === "confirmada"
        ? "Promoção confirmada"
        : x.status === "simulada"
          ? "Sugestão de assinatura"
          : x.source === "reassinaturaPlanejada"
            ? "Depende da reassinatura e da oferta"
            : x.source === "contratacaoPendente"
              ? "Assinatura a confirmar"
              : x.source === "contratacaoPlanejada"
                ? "Assinatura planejada"
                : x.source === "cicloEstimado"
                  ? "Ciclo e oferta a confirmar"
                  : "Oferta a confirmar";
    identity.append(node("strong", acct(x.account)), node("small", status));
    const end = add(x.end, -1);
    const range = node("div", null, "rotation-date");
    range.append(
      node("strong", shortDay(x.start) + " a " + shortDay(end)),
      node(
        "small",
        x.start.slice(0, 4) === end.slice(0, 4)
          ? end.slice(0, 4)
          : x.start.slice(0, 4) + " – " + end.slice(0, 4),
      ),
    );
    heading.append(identity, range);
    row.append(heading);
    const actions = node("div", null, "rotation-actions");
    const signup = x.signup || state.accounts[x.account]?.signup;
    if (signup && x.status !== "confirmada") {
      const verb = x.source === "reassinaturaPlanejada" ? "Reassinar" : "Assinar";
      const text =
        signup < state.asOf
          ? (x.source === "reassinaturaPlanejada" ? "Reassinatura" : "Assinatura") +
            " em " +
            date(signup) +
            (["contratacaoPendente", "reassinaturaPlanejada"].includes(x.source)
              ? " · confirmar"
              : "")
          : verb + " em " + date(signup);
      actions.append(node("span", text));
    }
    if (x.status !== "confirmada")
      actions.append(node("span", "Conferir a troca em " + date(add(x.start, -1))));
    if (actions.childElementCount) row.append(actions);
    if (!inProgress) {
      if (previousEnd) {
        const gap = remaining(previousEnd, x.start);
        if (gap !== 0)
          row.append(
            node(
              "small",
              gap > 0
                ? daysLabel(gap) + " sem promoção desde a janela anterior"
                : daysLabel(Math.min(-gap, remaining(x.start, x.end))) + " de sobreposição",
              "rotation-exception",
            ),
          );
      }
      if (!previousEnd || previousEnd < x.end) previousEnd = x.end;
    }
    if (x.status === "simulada") {
      const plan = btn("Planejar assinatura", () =>
        openForm("accounts", x.account || crypto.randomUUID(), {
          signup: x.signup,
          status: "planejada",
          name: acct(x.account),
        }),
      );
      plan.setAttribute(
        "aria-label",
        "Planejar assinatura de " + acct(x.account) + " em " + date(x.signup),
      );
      row.append(plan);
    }
    (inProgress ? ongoing : upcoming).append(row);
  }
  if (ongoing.childElementCount) slots.append(node("h4", "Neste momento"), ongoing);
  if (upcoming.childElementCount) slots.append(node("h4", "Próximas promoções"), upcoming);
  if (!sequence.length)
    slots.append(node("p", "Nenhuma janela de promoção para as contas deste plano."));
  if (sequence.length)
    slots.append(
      planFold(
        "rotation-dates",
        "Quando reassinar se o acesso expirar",
        null,
        node(
          "p",
          "A simulação considera a oferta até o fim do último dia exibido. Se o acesso vencer nessa data, a reassinatura manual pode ser feita no dia seguinte.",
        ),
        planFacts(
          sequence.map((x) => [
            acct(x.account) + " · promoção até " + date(add(x.end, -1)),
            date(x.end),
          ]),
        ),
        ...(state.future.length
          ? [
              node(
                "small",
                "As sugestões consideram a primeira cobrança " +
                  (fixed ? "após " + state.scenario.fixed + " dias" : "após um mês civil") +
                  " e uma oferta de sete dias por nova conta.",
              ),
            ]
          : []),
      ),
    );
  $("warnings").replaceChildren(
    ...(state.warnings.length
      ? [
          planFold(
            "plan-warnings",
            "Dados para conferir",
            String(state.warnings.length),
            ...state.warnings.map((w) => node("p", w, "warning")),
          ),
        ]
      : []),
  );
  const reminders = node("ul", null, "finance-list");
  for (const r of state.reminders) {
    const item = node("li");
    item.append(node("strong", date(r.day)), node("span", r.message));
    reminders.append(item);
  }
  $("reminders").replaceChildren(
    planFold(
      "plan-reminders",
      "Lembretes agendados",
      String(state.reminders.length),
      node("p", "Avisos às 9h de São Paulo. As datas acompanham as alterações do plano."),
      reminders.childElementCount ? reminders : node("p", "Nenhum lembrete agendado."),
    ),
  );

  const currentFinance = planFacts([
    ["Pagamentos registrados", m.entries ? money(m.paid) : "Sem lançamentos"],
    ["Economia realizada", savingsText(m)],
    [
      "Cobranças ainda previstas",
      !m.scheduledCount
        ? "Sem previsão"
        : m.scheduledCount === m.unknownPrices
          ? "A confirmar"
          : money(m.scheduledAmount) + (m.unknownPrices ? " + valor pendente" : ""),
    ],
  ]);
  currentFinance.classList.add("finance-totals");
  const payments = Object.entries(state.payments).toSorted(([, a], [, b]) =>
    b.date.localeCompare(a.date),
  );
  const receipts = node("ul", null, "finance-list");
  for (const [id, p] of payments) {
    const item = node("li");
    const who = node("div");
    who.append(node("strong", acct(p.account)), node("small", date(p.date)));
    const cost = node("div");
    cost.append(
      node("strong", money(p.amount)),
      node(
        "small",
        p.baseline == null ? "Referência a informar" : "Referência de " + money(p.baseline),
      ),
    );
    const edit = btn("Editar", () => openForm("payments", id));
    edit.setAttribute(
      "aria-label",
      "Editar pagamento de " + acct(p.account) + " em " + date(p.date),
    );
    item.append(who, cost, edit);
    receipts.append(item);
  }
  const history = Object.entries(f.byMonth)
    .filter(([k, r]) => k === current || r.entries || r.promoDays)
    .toSorted(([a], [b]) => b.localeCompare(a))
    .flatMap(([k, r]) => [
      node("h4", monthLabel(k)),
      planFacts([
        ["Pago", r.entries ? money(r.paid) : "Sem lançamentos"],
        ["Economia", savingsText(r)],
        ["Dias promocionais", daysLabel(r.promoDays)],
        ["Valor desses dias", money(r.promoValue)],
      ]),
    ]);
  const annual = Object.entries(f.yearly)
    .toSorted(([a], [b]) => b.localeCompare(a))
    .map(([k, v]) => [k, money(v)]);
  const forecast = Object.entries(f.forecast)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .flatMap(([key, items]) => {
      const known = items.filter((x) => x.price != null);
      const sum = money(known.reduce((t, x) => t + x.price, 0));
      const title =
        monthLabel(key) +
        " · " +
        (!known.length
          ? "Valor a confirmar"
          : sum + (known.length < items.length ? " + valor pendente" : ""));
      return [
        node("h4", title),
        planFacts(
          items
            .toSorted((a, b) => a.date.localeCompare(b.date))
            .map((x) => [
              acct(x.account) + " · " + shortDay(x.date),
              (x.price == null ? "Valor a confirmar" : money(x.price)) +
                (x.planned
                  ? " · reassinatura planejada"
                  : x.conditional
                    ? " · se reassinar e mantiver o ciclo"
                    : x.estimatedDate
                      ? " · data estimada"
                      : ""),
            ]),
        ),
      ];
    });
  const comparisons = f.comparison.map((x) =>
    planFold(
      "limit-cost-" + x.count,
      x.count + (x.count === 1 ? " conta" : " contas"),
      money(x.gross) + " no plano integral",
      planFacts([
        ["Total no plano inferior", money(x.cheaperTotal)],
        ["Dias somados com uma oferta por conta", daysLabel(x.maxPromo)],
        ["Dias distintos com promoção no mês", daysLabel(x.distinctScenarioDays)],
        ["Variação com uma conta a mais que o cenário anterior", daysLabel(x.marginalDays)],
        ["Sem promoção no mês", gapDetails(x.gaps)],
        ["Saldo contra uma conta integral", money(x.differenceVsOneRegular)],
      ]),
    ),
  );
  $("finance").replaceChildren(
    node("h3", period),
    node(
      "p",
      "Plano integral de " +
        money(state.scenario.regular) +
        (fixed ? " a cada " + state.scenario.fixed + " dias por conta" : " por mês e por conta") +
        ".",
      "muted",
    ),
    currentFinance,
    ...(m.entries > m.compared
      ? [
          node(
            "p",
            "Para calcular a economia completa do mês, informe o custo de referência nos pagamentos pendentes.",
            "muted",
          ),
        ]
      : []),
    planFold(
      "payment-list",
      "Pagamentos",
      payments.length ? String(payments.length) : "Sem lançamentos",
      payments.length
        ? receipts
        : node("p", "Registre uma cobrança já paga para acompanhar o gasto do mês."),
    ),
    planFold(
      "payment-forecast",
      "Próximas cobranças",
      "91 dias",
      ...(forecast.length ? forecast : [node("p", "Nenhuma cobrança prevista.")]),
      node(
        "small",
        "Os totais incluem as cobranças possíveis e as reassinaturas planejadas, inclusive quando caem no mesmo mês.",
      ),
    ),
    planFold(
      "payment-periods",
      "Histórico mensal e anual",
      null,
      ...history,
      node("h4", "Totais anuais"),
      annual.length ? planFacts(annual) : node("p", "Nenhum pagamento registrado."),
      planFacts([
        ["Média mensal registrada", money(f.average)],
        ["Economia acumulada", savingsText(f)],
        ["Lançamentos com referência", f.comparable + " de " + f.entries],
      ]),
    ),
    planFold(
      "savings-method",
      "Como a economia é calculada",
      null,
      node(
        "p",
        "Informe quanto teria pago pelo mesmo acesso ao registrar um pagamento. A diferença entre essa referência e o valor pago é a economia realizada.",
      ),
      node(
        "p",
        "Os dias promocionais têm um valor estimado pelo preço integral de referência dividido pelos dias do ciclo. Cada dia conta uma vez, mesmo quando duas contas têm promoção.",
      ),
      node(
        "p",
        f.estimatedPlanSavings == null
          ? "O preço do plano inferior permite estimar a economia por troca."
          : "Economia possível por troca de plano: " +
              money(f.estimatedPlanSavings) +
              " se a cobrança inferior substituir uma integral.",
      ),
    ),
    planFold(
      "payment-comparison",
      "Custo por quantidade de contas",
      monthLabel(state.assessment.from.slice(0, 7)),
      node(
        "p",
        "Uma cobrança por conta neste cenário. Os dias de promoção dependem das datas e da elegibilidade de cada conta.",
      ),
      ...comparisons,
    ),
  );
  const historyDate = new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "America/Sao_Paulo",
  });
  $("history").replaceChildren(
    ...state.history.map((r) => {
      const entry = node("details"),
        dl = node("dl");
      const account = ["accounts", "resubscribe"].includes(r.kind)
        ? r.ident
        : r.patch.account || state[r.kind]?.[r.ident]?.account;
      entry.append(
        node(
          "summary",
          (account ? acct(account) + " · " : "") +
            (kinds[r.kind] || "Alteração") +
            " · " +
            historyDate.format(new Date(r.at)),
        ),
      );
      const value = (k, v) => {
        if (v == null || v === "") return "—";
        if (cash.has(k)) return money(v);
        if (dates.has(k)) return date(v);
        if (k === "account") return acct(v);
        return String(v);
      };
      for (const [k, v] of Object.entries(r.patch)) {
        if (k === "receipt") continue;
        const previous = r.previous?.[k];
        dl.append(
          node("dt", labels[k] || k),
          node(
            "dd",
            (previous != null && previous !== "" ? value(k, previous) + " → " : "") + value(k, v),
          ),
        );
      }
      entry.append(node("small", r.actor), dl);
      return entry;
    }),
  );
  if (!state.history.length)
    $("history").append(node("p", "As alterações salvas aparecerão aqui."));
}
const color = (l) =>
  l.length > 1
    ? "overlap"
    : l.length
      ? l[0][1] === "confirmada"
        ? "confirmed"
        : "possible"
      : "gap";
function renderCalendar() {
  const first = month + "-01",
    n = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate(),
    c = state.calendar;
  $("month").textContent = utc(first).toLocaleDateString("pt-BR", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const calendar = $("calendar");
  calendar.replaceChildren(
    ...["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"].map((d) => node("small", d)),
  );
  for (let j = 0; j < utc(first).getUTCDay(); j++) calendar.append(node("span"));
  const dates = Array.from({ length: n }, (_, j) => add(first, j));
  const simulate = $("include-slots").checked;
  const intervals = [...c.intervals];
  if (simulate) {
    state.future.forEach((slot, i) =>
      intervals.push({
        account: slot.account || "simulada-" + (i + 1),
        start: slot.renewal,
        end: slot.end,
        status: "simulada",
      }),
    );
  }
  const marks = (d) =>
    intervals
      .filter(
        (p) =>
          p.start <= d &&
          d < p.end &&
          (!simulate ||
            p.status === "simulada" ||
            p.status === "confirmada" ||
            state.accounts[p.account]?.status === "planejada" ||
            state.assessment.cap.selectedExisting.includes(p.account)),
      )
      .map((p) => [p.account, p.status]);

  for (const d of dates) {
    const m = marks(d);
    const b = btn(String(+d.slice(8)), () => {
      selected = d;
      renderCalendar();
      calendar.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
    });
    b.className = color(m) + (d === state.asOf ? " today" : "");
    b.setAttribute(
      "aria-label",
      date(d) +
        " " +
        (m.map(([id, s]) => acct(id) + " " + s).join(", ") || "sem promoção conhecida"),
    );
    if (d === state.asOf) b.setAttribute("aria-current", "date");
    b.setAttribute("aria-pressed", String(selected === d));
    calendar.append(b);
  }
  const accessNotes = [];
  for (const [id, end] of Object.entries(state.accessEnds ?? {})) {
    if (selected === end.lastDayWithAccessInclusive)
      accessNotes.push(acct(id) + " tem acesso até o fim deste dia.");
    if (selected === end.firstDayWithoutAccessUnlessRenewed)
      accessNotes.push(acct(id) + " fica sem acesso a partir deste dia até a reassinatura.");
  }
  $("day-detail").textContent = [
    date(selected),
    ...accessNotes,
    marks(selected)
      .map(([id, s]) => acct(id) + " (" + s + ")")
      .join(" + ") || "Sem promoção registrada ou prevista.",
  ].join(" · ");
  $("timeline").replaceChildren(
    ...Object.entries(state.accounts).map(([id, a]) => {
      const l = node("div", null, "line"),
        t = node("div", null, "track");
      l.append(node("span", a.name), t);
      for (const d of dates) {
        const cell = node("i", null, color(marks(d).filter(([k]) => k === id)));
        cell.title = date(d);
        t.append(cell);
      }
      return l;
    }),
  );
  const gaps = [];
  for (const d of dates) {
    if (d < c.from || d >= c.until || marks(d).length) continue;
    const last = gaps.at(-1);
    if (last && last[1] === d) last[1] = add(d, 1);
    else gaps.push([d, add(d, 1)]);
  }
  if (gaps.length)
    $("timeline").append(
      node(
        "small",
        (simulate
          ? "Intervalos sem promoção na sequência simulada: "
          : "Intervalos sem oferta conhecida neste mês: ") +
          gaps
            .map(
              ([a, b]) =>
                date(a < first ? first : a) +
                " a " +
                date(b > add(dates[n - 1], 1) ? dates[n - 1] : add(b, -1)),
            )
            .join(", ") +
          ".",
      ),
    );
  for (const [id, p] of Object.entries(state.promos))
    if (p.end > first && p.start <= dates[n - 1])
      $("timeline").append(
        btn(
          acct(p.account) +
            " · " +
            date(p.start) +
            " até " +
            date(add(p.end, -1)) +
            " (inclusive) · Editar",
          () => openForm("promos", id),
        ),
      );
}
$("include-slots").addEventListener("change", renderCalendar);
const moveMonth = (i) => {
  const d = utc(month + "-01");
  d.setUTCMonth(d.getUTCMonth() + i);
  month = iso(d).slice(0, 7);
  selected = month + "-01";
  renderCalendar();
};
$("prev").addEventListener("click", () => moveMonth(-1));
$("next").addEventListener("click", () => moveMonth(1));
for (const id of ["close", "cancel"]) $(id).addEventListener("click", () => $("edit").close());
$("add").addEventListener("click", () =>
  openForm("accounts", crypto.randomUUID(), { status: "planejada" }),
);
$("payment").addEventListener("click", () =>
  openForm("payments", crypto.randomUUID(), { date: state.asOf }),
);
$("scenario").addEventListener("click", () => openForm("scenario", "default"));
$("connect").addEventListener("click", async () => {
  $("connect").disabled = true;
  try {
    await api("setup", {});
    await load();
  } catch (e) {
    $("error").textContent = e.message;
    $("load-error").hidden = false;
  } finally {
    $("connect").disabled = false;
  }
});
load();
setInterval(() => {
  if (!document.hidden && !$("edit").open) load();
}, 30000);
