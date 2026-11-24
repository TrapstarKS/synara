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
const table = (head, rows) => {
  const wrap = node("div", null, "scroll"),
    t = node("table"),
    tr = node("tr");
  for (const h of head) tr.append(node("th", h));
  const th = node("thead");
  th.append(tr);
  t.append(th);
  const body = node("tbody");
  for (const r of rows) {
    const line = node("tr");
    for (const v of r) {
      const c = node("td");
      if (v instanceof Node) c.append(v);
      else c.textContent = v;
      line.append(c);
    }
    body.append(line);
  }
  t.append(body);
  wrap.append(t);
  return wrap;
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
async function load() {
  try {
    const next = await api("state");
    state = next;
    month ??= state.asOf.slice(0, 7);
    selected ??= state.asOf;
    render();
    $("error").hidden = true;
  } catch (e) {
    $("error").hidden = false;
    $("error").textContent = e.message;
  }
}
const labels = {
  limit: "Limite de contas (1 a 12)",
  monthOffset: "Mês de comparação",
  expires: "Primeiro dia sem acesso se não reassinar",
  resubscribe: "Reassinar manualmente em",
  resubPrice: "Preço da reassinatura",
  resubCycle: "Ciclo após reassinar (estimativa)",
  resubFixed: "Dias após reassinar (ciclo fixo)",
  receipt: "Identificador do lançamento",
  name: "Nome",
  identifier: "Identificação",
  start: "Início",
  plan: "Plano atual",
  price: "Valor atual",
  original: "Renovação original",
  renewal: "Renovação atual",
  changed: "Última troca",
  serviceUntil: "Serviço pago até (exclusivo)",
  status: "Status",
  cycle: "Ciclo",
  fixed: "Dias do ciclo fixo",
  anchor: "Dia-base mensal",
  eligibility: "Oferta na próxima renovação",
  signup: "Contratação planejada",
  account: "Conta",
  end: "Primeiro dia sem promoção",
  date: "Data",
  amount: "Valor pago",
  baseline: "Custo comparável sem estratégia",
  note: "Descrição",
  regular: "Preço integral",
  cheaper: "Preço do plano inferior",
};
const kinds = {
  resubscribe: "Reassinatura confirmada",
  accounts: "Conta",
  payments: "Pagamento",
  promos: "Promoção confirmada",
  scenario: "Simulação",
};
const keys = {
  resubscribe: ["date", "amount", "baseline", "renewal", "plan"],
  accounts: [
    "name",
    "identifier",
    "status",
    "start",
    "plan",
    "price",
    "original",
    "renewal",
    "changed",
    "serviceUntil",
    "cycle",
    "fixed",
    "anchor",
    "eligibility",
    "signup",
    "expires",
    "resubscribe",
    "resubPrice",
    "resubCycle",
    "resubFixed",
  ],
  promos: ["account", "start", "end"],
  payments: ["account", "date", "amount", "baseline", "note"],
  scenario: ["limit", "monthOffset", "cycle", "fixed", "regular", "cheaper"],
};
const options = {
  monthOffset: ["0", "1", "2"],
  resubCycle: ["desconhecido", "mensal", "fixo"],
  status: ["ativa", "planejada", "pausada", "encerrada"],
  cycle: ["desconhecido", "mensal", "fixo"],
  eligibility: ["desconhecida", "confirmada", "indisponível"],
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
  ]),
  cash = new Set(["price", "amount", "baseline", "regular", "cheaper", "resubPrice"]),
  numbers = new Set(["fixed", "anchor", "resubFixed", "limit", "monthOffset"]);
function openForm(kind, id, defaults = {}) {
  const old =
    (kind === "resubscribe" ? {} : kind === "scenario" ? state.scenario : state[kind][id]) || {};
  const row = { ...old, ...defaults };
  editing = { kind, id, rev: state.revision, old, op: crypto.randomUUID() };
  $("fields").replaceChildren();
  $("form-error").textContent = "";
  $("dialog-title").textContent =
    (Object.keys(old).length ? "Editar " : "Adicionar ") + kinds[kind].toLowerCase();
  for (const k of keys[kind]) {
    const label = node("label", (labels[k] || k) + (cash.has(k) ? " (R$)" : ""));
    let input;
    if (options[k] || k === "account") {
      input = node("select");
      const opts =
        k === "account"
          ? Object.entries(state.accounts).map(([id, a]) => [id, a.name])
          : options[k]
              .filter((v) => !(kind === "scenario" && v === "desconhecido"))
              .map((v) => [
                v,
                k === "monthOffset"
                  ? ["Este mês", "Próximo mês", "Daqui a dois meses"][Number(v)]
                  : v,
              ]);
      for (const [v, t] of opts) {
        const o = node("option", t);
        o.value = v;
        input.append(o);
      }
      if (row[k] != null) input.value = row[k];
    } else {
      input = node("input");
      input.type = dates.has(k) ? "date" : cash.has(k) || numbers.has(k) ? "number" : "text";
      if (cash.has(k)) {
        input.step = "0.01";
        input.min = "0";
      }
      if (numbers.has(k)) {
        input.step = "1";
        input.min = "1";
        if (k === "limit") input.max = "12";
      }
      input.value = row[k] == null ? "" : cash.has(k) ? (row[k] / 100).toFixed(2) : row[k];
    }
    if (
      ["name", "account", "amount", "date", "regular"].includes(k) ||
      (kind === "promos" && dates.has(k))
    )
      input.required = true;
    input.name = k;
    label.append(input);
    if (k === "baseline") {
      const field = node("div", null, "reference-field");
      const help = node(
        "small",
        "Quanto você teria pago pelo mesmo acesso. Use zero para uma conta que você não contrataria ou deixe em branco se ainda não souber.",
      );
      help.id = "reference-help";
      input.setAttribute("aria-describedby", help.id);
      const fullPrice = btn("Usar preço integral de " + money(state.scenario.regular), () => {
        input.value = (state.scenario.regular / 100).toFixed(2);
      });
      field.append(label, help, fullPrice);
      $("fields").append(field);
    } else {
      $("fields").append(label);
    }
  }
  $("edit").showModal();
}
$("form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const { kind, id, rev, old, op } = editing;
  const fields = {};
  for (const [k, raw] of new FormData($("form"))) {
    const v =
      raw === ""
        ? dates.has(k) || cash.has(k) || numbers.has(k)
          ? null
          : ""
        : cash.has(k)
          ? Math.round(Number(raw) * 100)
          : numbers.has(k)
            ? Number(raw)
            : raw;
    if ((old[k] ?? null) !== v) fields[k] = v;
  }
  if (kind === "resubscribe") {
    fields.receipt = op;
    fields.renewal ??= null;
  }
  if (!Object.keys(fields).length) {
    $("edit").close();
    return;
  }
  const submit = $("form").querySelector("[type=submit]");
  submit.disabled = true;
  try {
    await api("change", { kind, id, revision: rev, operation: op, fields });
    $("edit").close();
    await load();
  } catch (e) {
    $("form-error").textContent =
      e.message + " Feche e reabra para carregar a versão mais recente.";
    await load();
  } finally {
    submit.disabled = false;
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
function renderGapPlan() {
  const a = state.assessment,
    c = a.cap,
    x = a.next,
    wrap = $("gaps");
  const band = node("div", null, "line"),
    track = node("div", null, "track");
  band.append(node("strong", "Promoções possíveis"), track);
  for (let i = 0; i < a.days; i++) {
    const d = add(a.from, i),
      gap = inside(d, c.gaps);
    const item = node("i", null, gap ? "overlap" : "confirmed");
    item.title = date(d) + (gap ? " · sem promoção" : " · cobertura do cenário");
    track.append(item);
  }
  wrap.replaceChildren(
    node("h3", "Intervalos com o limite de " + c.count + " contas"),
    node(
      "p",
      date(a.from) +
        " a " +
        date(add(a.until, -1)) +
        " · " +
        c.distinctScenarioDays +
        " de " +
        a.days +
        " dias com promoção possível. Maior intervalo descoberto: " +
        c.longestGap +
        " dias.",
    ),
    band,
    node("p", "Sem promoção no cenário: " + gapsText(c.gaps)),
    node(
      "p",
      "Comparação com " +
        x.count +
        " contas: " +
        Math.abs(x.marginalDays) +
        (Math.abs(x.marginalDays) === 1 ? " dia" : " dias") +
        (x.marginalDays < 0 ? " a menos neste mês" : " a mais neste mês") +
        ", por " +
        money(x.gross - c.gross) +
        " a mais no cenário de cobrança integral. " +
        a.efficientCount +
        (a.efficientCount === 1 ? " conta já atinge" : " contas já atingem") +
        " o maior número de dias neste mês entre as sequências comparadas dentro do limite. A mesma sequência continua nos meses seguintes.",
    ),
    node("h3", "Disponibilidade do serviço"),
    node("p", "Sem acesso comprovado: " + gapsText(a.serviceUnconfirmed)),
    node(
      "p",
      "Sem acesso previsto mesmo contando as assinaturas ativas e a reassinatura planejada: " +
        gapsText(a.serviceScenarioGaps),
    ),
    node(
      "small",
      "Um dia sem evidência de acesso ainda precisa de confirmação no TAP. Uma conta acima do limite só entra no planejamento se você aumentar o limite.",
    ),
  );
}
const sections = ["visao", "contas", "calendario", "planejamento", "financas", "historico"];
function showSection() {
  const name = location.hash.slice(1);
  const current = sections.includes(name) ? name : "visao";
  for (const id of sections) $(id).hidden = id !== current;
  for (const a of document.querySelectorAll(".view-nav a")) {
    if (a.hash === "#" + current) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  window.scrollTo(0, 0);
}
function drawOverview() {
  const a = state.assessment,
    cap = a.cap;
  $("quick-limit").textContent = "Limite · " + cap.count + " contas";
  $("period").textContent = utc(a.from).toLocaleDateString("pt-BR", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  $("hero-days").textContent = cap.distinctScenarioDays;
  $("hero-unit").textContent = "de " + a.days + " dias no cenário";
  const more = a.next.marginalDays;
  $("hero-gap").textContent =
    cap.uncoveredScenarioDays +
    " dias sem promoção com o limite de " +
    cap.count +
    " contas. " +
    (more > 0
      ? "Outra conta cobriria mais " + more + (more === 1 ? " dia." : " dias.")
      : more < 0
        ? "Com outra conta, " +
          Math.abs(more) +
          " dia(s) de cobertura saem deste mês para manter a sequência."
        : "Adicionar outra conta não aumenta os dias de promoção neste mês.");
  const strip = $("coverage-strip"),
    items = [];
  for (let i = 0; i < a.days; i++) {
    const d = add(a.from, i),
      missing = inside(d, cap.gaps);
    const tile = btn(String(Number(d.slice(-2))), () => {
      month = d.slice(0, 7);
      selected = d;
      $("include-slots").checked = true;
      renderCalendar();
      location.hash = "calendario";
    });
    const title = date(d) + (missing ? " · Intervalo sem promoção" : " · Promoção possível");
    tile.title = title;
    tile.setAttribute("aria-label", title);
    tile.className = missing ? "uncovered" : "covered";
    items.push(tile);
  }
  strip.replaceChildren(...items);
  $("strip-axis").replaceChildren(
    node("span", date(a.from).slice(0, 5)),
    node("span", date(add(a.until, -1)).slice(0, 5)),
  );
  const feed = $("action-feed");
  const actions = state.reminders.slice(0, 3).map((r) => {
    const row = node("div", null, "action-row");
    const d = utc(r.day),
      cal = node("div", null, "date-tile");
    cal.append(
      node(
        "small",
        d.toLocaleDateString("pt-BR", { month: "short", timeZone: "UTC" }).replace(".", ""),
      ),
      node("strong", r.day.slice(-2)),
    );
    const who = node("div"),
      split = r.message.indexOf(":");
    who.append(
      node("strong", split > 0 ? r.message.slice(0, split) : "Assinaturas TAP"),
      node("p", split > 0 ? r.message.slice(split + 1).trim() : r.message),
    );
    row.append(cal, who);
    return row;
  });
  feed.replaceChildren(...(actions.length ? actions : [node("p", "Nenhum lembrete pendente.")]));
  const active = Object.entries(state.accounts).filter(([, r]) => r.status === "ativa");
  $("overview-accounts").replaceChildren(
    ...active.map(([id, r]) => {
      const row = btn("", () => openForm("accounts", id));
      row.className = "account-row";
      const avatar = node("span", r.name.match(/\d+/)?.[0] || r.name.slice(0, 1), "account-mark");
      const info = node("span");
      info.append(node("strong", r.name), node("small", r.plan || "Plano a confirmar"));
      const due = node("span", null, "right");
      due.append(node("small", "Renovação"), node("strong", date(r.renewal)));
      row.append(avatar, info, due, node("span", "›", "chevron"));
      return row;
    }),
  );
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
    const source = parentDoc.querySelector(".channel__header .ac-avatar__canvas"),
      out = $("portrait");
    if (source instanceof window.parent.HTMLCanvasElement && source.width) {
      const ctx = out.getContext("2d");
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, 36, 36);
      ctx.drawImage(source, 0, 0, 36, 36);
      out.hidden = false;
    }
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
    "Planejamento de " +
    utc(state.asOf).toLocaleDateString("pt-BR", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }) +
    " · São Paulo";
  $("connect").hidden = state.ready;
  $("chat").hidden = false;
  $("chat").href = state.agentUrl;
  const f = state.finance;
  const current = state.asOf.slice(0, 7);
  const m = f.byMonth[current];
  const period = monthLabel(current);
  const perCycle =
    state.scenario.cycle === "mensal" ? "por mês" : "a cada " + state.scenario.fixed + " dias";
  const metrics = [
    ["Plano integral", money(state.scenario.regular), perCycle + " · uma conta"],
    [
      "Pago registrado no mês",
      money(m.paid),
      m.entries
        ? "Pagamentos registrados em " + period
        : "Nenhum pagamento registrado em " + period,
    ],
    [
      "Economia no mês",
      savingsText(m),
      m.compared
        ? m.compared + " de " + m.entries + " lançamentos com referência"
        : "Compare a cobrança com o valor sem a estratégia",
    ],
    [
      "Ainda previsto no mês",
      !m.scheduledCount
        ? "Sem previsão"
        : m.scheduledCount === m.unknownPrices
          ? "Valor pendente"
          : money(m.scheduledAmount),
      m.unknownPrices
        ? m.unknownPrices + (m.unknownPrices === 1 ? " valor a confirmar" : " valores a confirmar")
        : "Datas de cobrança e reassinatura até o fim do mês",
    ],
    [
      "Valor dos dias promocionais",
      money(m.promoValue),
      m.promoDays + " dias confirmados em " + period + " ao preço integral",
    ],
    [
      "Conta em uso",
      state.nextAccount ? acct(state.nextAccount) : "A confirmar",
      f.uniqueDays + " dias promocionais confirmados no histórico",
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
  $("cards").replaceChildren(
    ...Object.entries(state.accounts).map(([id, a]) => {
      const art = node("article"),
        dl = node("dl");
      const heading = node("div", null, "card-heading");
      heading.append(node("h3", a.name), node("span", a.status, "pill"));
      art.append(
        heading,
        node(
          "p",
          a.status === "planejada"
            ? a.signup
              ? "Contratar em " + date(a.signup)
              : "Contratação em aberto"
            : "Renovação · " + date(a.renewal),
          "muted",
        ),
      );

      for (const [k, v] of [
        ["Identificação", a.identifier || id],
        ["Início", date(a.start)],
        ["Plano", a.plan || "Não informado"],
        ["Valor", money(a.price)],
        ["Renovação original", date(a.original)],
        ["Renovação atual", date(a.renewal)],
        [
          "Revisar troca",
          a.status === "ativa" && a.renewal && a.renewal >= state.asOf
            ? date(add(a.renewal, -1))
            : "A definir",
        ],
        ["Dias restantes", a.renewal ? remaining(state.asOf, a.renewal) : "—"],
        ["Ciclo", a.cycle],
        ["Elegibilidade", a.eligibility],
      ])
        dl.append(node("dt", k), node("dd", v));
      const end = state.accessEnds?.[id];
      if (end) {
        dl.append(
          node("dt", "Acesso até o fim do dia"),
          node("dd", date(end.lastDayWithAccessInclusive)),
          node("dt", "Primeiro dia sem acesso se não reassinar"),
          node("dd", date(end.firstDayWithoutAccessUnlessRenewed)),
        );
      }
      const rp = state.repurchases?.[id];
      if (rp) {
        for (const [k, v] of [
          ["Reassinar manualmente", date(rp.signup)],
          ["Valor planejado", money(rp.price)],
          ["Renovação estimada após reassinar", date(rp.firstRenewal)],
        ])
          dl.append(node("dt", k), node("dd", v));
      }
      const details = node("details");
      details.append(node("summary", "Dados da assinatura"), dl);
      art.append(
        details,
        btn("Editar conta", () => openForm("accounts", id)),
        btn("Registrar promoção", () => openForm("promos", crypto.randomUUID(), { account: id })),
      );
      if (rp)
        art.append(
          btn("Registrar reassinatura paga", () =>
            openForm("resubscribe", id, { date: state.asOf, amount: rp.price }),
          ),
        );
      return art;
    }),
  );
  renderCalendar();
  renderGapPlan();
  $("advice").textContent = state.advice;
  $("warnings").replaceChildren(...state.warnings.map((w) => node("p", w, "warning")));
  const fixed = state.scenario.cycle === "fixo";
  const sequence = [
    ...state.calendar.intervals
      .filter((p) => p.end > state.asOf)
      .map((p) => ({
        account: p.account,
        start: p.start,
        end: p.end,
        status: p.status,
        signup: p.signup ?? state.accounts[p.account]?.signup,
        source: p.source,
        change: p.status === "estimada" ? add(p.start, -1) : null,
      })),
    ...state.future.map((x) => ({ ...x, start: x.renewal, status: "simulada" })),
  ].toSorted((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  let previousEnd;
  const sequenceRows = sequence.map((x) => {
    const gap = previousEnd ? remaining(previousEnd, x.start) : null;
    if (!previousEnd || previousEnd < x.end) previousEnd = x.end;
    return [
      acct(x.account),
      x.signup
        ? date(x.signup) +
          (x.source === "contratacaoPendente" ||
          (x.source === "reassinaturaPlanejada" && x.signup < state.asOf)
            ? " · confirmar"
            : "")
        : "Já assinada",
      x.change ? date(x.change) : "—",
      date(x.start),
      date(add(x.end, -1)),
      date(x.end),
      gap == null
        ? "—"
        : gap === 0
          ? "Em seguida"
          : gap > 0
            ? gap + (gap === 1 ? " dia sem promoção" : " dias sem promoção")
            : daysLabel(Math.min(-gap, remaining(x.start, x.end))) + " de sobreposição",
      x.status === "simulada"
        ? btn("Planejar", () =>
            openForm("accounts", x.account || crypto.randomUUID(), {
              signup: x.signup,
              status: "planejada",
              name: x.account ? acct(x.account) : "Nova conta",
            }),
          )
        : x.status === "confirmada"
          ? "Confirmada"
          : x.source === "reassinaturaPlanejada"
            ? "Se reassinar e receber a oferta"
            : x.source === "cicloEstimado"
              ? "Se o ciclo e a oferta se confirmarem"
              : "Estimada",
    ];
  });
  const rotation = state.assessment.rotation;
  const previousLimit = state.finance.comparison.find(
    (row) => row.count === state.scenario.limit - 1,
  );
  $("slots").replaceChildren(
    node("h3", "Sequência de promoções"),
    ...(rotation
      ? [
          node(
            "p",
            date(rotation.firstDay) +
              " a " +
              date(rotation.lastDayInclusive) +
              " · " +
              rotation.promoDays +
              " de " +
              rotation.days +
              " dias com promoção estimada.",
          ),
          node(
            "p",
            daysLabel(rotation.gapDays) +
              " sem promoção · " +
              gapsText(rotation.gaps) +
              " | " +
              daysLabel(rotation.overlapDays) +
              " de sobreposição · " +
              gapsText(rotation.overlap),
          ),
          node(
            "p",
            rotation.serviceScenarioGaps.length
              ? "Sem acesso previsto se executar o plano · " +
                  gapsText(rotation.serviceScenarioGaps)
              : "Acesso previsto em todos esses dias se realizar as assinaturas planejadas.",
          ),
          ...(previousLimit
            ? [
                node(
                  "small",
                  "Nesse mesmo período, " +
                    previousLimit.count +
                    (previousLimit.count === 1 ? " conta cobre " : " contas cobrem ") +
                    previousLimit.rotationPromoDays +
                    " dias de promoção. Com " +
                    state.scenario.limit +
                    " contas, são " +
                    state.assessment.cap.rotationPromoDays +
                    " dias. Cada nova conta no plano integral custa " +
                    money(state.scenario.regular) +
                    " por ciclo.",
                ),
              ]
            : []),
        ]
      : []),
    node(
      "p",
      "Para novas contas, a simulação considera a primeira renovação " +
        (fixed ? "após " + state.scenario.fixed + " dias" : "após um mês civil") +
        " e uma oferta de sete dias. Uma nova oferta da conta reassinada depende da elegibilidade. Se o acesso acabar no último dia da promoção, a reassinatura manual ocorre no dia seguinte.",
    ),
    sequenceRows.length
      ? table(
          [
            "Conta",
            "Assinar em",
            "Conferir troca",
            "Primeiro dia",
            "Último dia",
            "Reassinar se expirar",
            "Encaixe",
            "Situação",
          ],
          sequenceRows,
        )
      : node("p", "Nenhuma promoção confirmada ou estimada para as próximas contas."),
  );
  $("reminders").replaceChildren(
    table(
      ["Data", "Ação"],
      state.reminders.map((r) => [date(r.day), r.message]),
    ),
  );
  const pairs = (m) =>
    Object.entries(m)
      .toSorted()
      .map(([k, v]) => [k, money(v)]);
  $("finance").replaceChildren(
    node("h3", "Gastos e economia por mês"),
    table(
      ["Mês", "Pago registrado", "Economia realizada", "Dias promocionais", "Valor desses dias"],
      Object.entries(f.byMonth)
        .filter(([k, r]) => k === current || r.entries || r.promoDays)
        .toSorted(([a], [b]) => b.localeCompare(a))
        .map(([k, r]) => [
          monthLabel(k),
          r.entries ? money(r.paid) : "Sem lançamentos",
          savingsText(r),
          r.promoDays,
          money(r.promoValue),
        ]),
    ),
    node(
      "small",
      "Economia realizada é a diferença entre o que você teria pago pelo mesmo acesso e o pagamento registrado. O valor dos dias promocionais usa o preço integral de referência atual dividido pelos dias do ciclo e conta cada dia uma vez, mesmo com duas contas em promoção.",
    ),
    node(
      "p",
      "Economia realizada: " +
        (f.realSavings == null ? "sem cobrança comparável" : money(f.realSavings)) +
        " · " +
        f.comparable +
        " de " +
        f.entries +
        " lançamentos com referência. Média mensal registrada: " +
        money(f.average) +
        ".",
    ),
    node(
      "p",
      "Economia estimada por troca, se evitar uma cobrança integral e pagar o plano inferior no mesmo ciclo: " +
        (f.estimatedPlanSavings == null
          ? "falta o valor do plano inferior"
          : money(f.estimatedPlanSavings)) +
        ". Dias extras por si só não comprovam economia.",
    ),
    node("h3", "Gastos por ano"),
    f.entries
      ? table(["Ano", "Total registrado"], pairs(f.yearly))
      : node("p", "Nenhum pagamento registrado."),
    node("h3", "Lançamentos"),
    table(
      ["Conta", "Data", "Pago", "Referência", ""],
      Object.entries(state.payments).map(([k, p]) => [
        acct(p.account),
        date(p.date),
        money(p.amount),
        money(p.baseline),
        btn("Editar", () => openForm("payments", k)),
      ]),
    ),
    node("h3", "Projeção de cobranças"),
    node(
      "p",
      "Próximos 91 dias. Reassinaturas planejadas e cobranças condicionais não entram nos gastos realizados. Se a cobrança anterior e a reassinatura aparecerem no mesmo mês, o total representa exposição às duas.",
    ),
    table(
      ["Mês", "Contas e datas", "Total possível"],
      Object.entries(f.forecast)
        .toSorted()
        .map(([k, v]) => [
          k,
          v
            .map(
              (x) =>
                acct(x.account) +
                " · " +
                date(x.date) +
                (x.planned
                  ? " (reassinatura planejada)"
                  : x.conditional
                    ? " (se reassinar e mantiver o ciclo)"
                    : x.estimatedDate
                      ? " (estimada)"
                      : ""),
            )
            .join("; "),
          v.some((x) => x.price == null)
            ? "Parcial: " +
              money(v.reduce((t, x) => t + (x.price || 0), 0)) +
              " + valor desconhecido"
            : money(v.reduce((t, x) => t + x.price, 0)),
        ]),
    ),
    node("h3", "Comparação por quantidade de contas"),
    node(
      "p",
      "Cenário de uma cobrança por conta. Quatro ofertas de sete dias somam 28 dias; para 29 a 31 dias, o mínimo teórico é cinco. Isso exige datas alinhadas e ofertas elegíveis.",
    ),
    table(
      [
        "Contas",
        "Integral / ciclo",
        "Inferior / ciclo",
        "Uma oferta por conta (dias)",
        "Dias distintos no período¹",
        "Ganho da conta adicional¹",
        "Dias sem promoção¹",
        "Saldo vs. 1 integral²",
      ],
      f.comparison.map((x) => [
        x.count,
        money(x.gross),
        money(x.cheaperTotal),
        x.maxPromo,
        x.distinctScenarioDays,
        x.marginalDays,
        gapDetails(x.gaps),
        money(x.differenceVsOneRegular),
      ]),
    ),
    node(
      "small",
      "¹ Simulação com as datas conhecidas, uma oportunidade por conta e sem repetir a oferta já usada. ² Uma cobrança no plano inferior por conta contra uma cobrança integral. Tarifas, acesso fora das promoções e elegibilidade precisam ser confirmados.",
    ),
  );
  $("history").replaceChildren(
    ...state.history.map((r) => {
      const det = node("details");
      det.append(
        node(
          "summary",
          new Intl.DateTimeFormat("pt-BR", {
            dateStyle: "short",
            timeStyle: "short",
            timeZone: "America/Sao_Paulo",
          }).format(new Date(r.at)) +
            " · " +
            r.actor +
            " · " +
            kinds[r.kind] +
            " · " +
            (r.kind === "accounts" ? acct(r.ident) : r.ident),
        ),
        node(
          "pre",
          Object.entries(r.patch)
            .map(
              ([k, v]) => (labels[k] || k) + "  " + (r.previous?.[k] ?? "—") + " → " + (v ?? "—"),
            )
            .join("\n"),
        ),
      );
      return det;
    }),
  );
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
    });
    b.className = color(m) + (d === state.asOf ? " today" : "");
    b.setAttribute(
      "aria-label",
      date(d) +
        " " +
        (m.map(([id, s]) => acct(id) + " " + s).join(", ") || "sem promoção conhecida"),
    );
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
    $("error").hidden = false;
  } finally {
    $("connect").disabled = false;
  }
});
load();
setInterval(() => {
  if (!document.hidden && !$("edit").open) load();
}, 30000);
