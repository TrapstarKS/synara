# Decisions

An agent can hand a typed choice to a **resolver** instead of picking alone: a
calibrated judge (Jev or Clef), OpenAI Decisions, your own HTTP endpoint, a seeded rule, or you. The
agent only chooses among options it was already allowed to take. A decision never grants
a permission, an approval, a runtime mode or a secret, and the answer reaches the agent as
untrusted data.

The feature stays inert until you register a resolver. It ships in Stable and Beta
without a flag.

## Resolvers and types

| Type             | What the agent asks for                               |   Jev / Clef   | OpenAI Decisions | OpenAI Responses | Custom HTTP | Rule | Human |
| ---------------- | ----------------------------------------------------- | :------------: | :--------------: | :--------------: | :---------: | :--: | :---: |
| `single_choice`  | One option, optionally a free "other" answer          |       ✓        |        ✓         |        ✓         |      ✓      |  ✓   |   ✓   |
| `multi_choice`   | Several options, with optional `min`/`max`            |       ✓        |        ✓         |        ✓         |      ✓      |  ✓   |   ✓   |
| `boolean`        | Yes or no, each with its criteria                     |       ✓        |        ✓         |        ✓         |      ✓      |  ✓   |   ✓   |
| `scale`          | A level from 1 to `levels` (2–11)                     |       ✓        |   2–10 levels    |        ✓         |      ✓      |  –   |   ✓   |
| `percent`        | A value from 0 to 100                                 |       ✓        |        ✓         |        ✓         |      ✓      |  –   |   ✓   |
| `weighted_split` | Whole-number weights over the options, summing to 100 |       ✓        |        ✓         |        ✓         |      ✓      |  ✓   |   ✓   |
| `ranking`        | Every option, in order                                |       ✓        |        ✓         |        ✓         |      ✓      |  ✓   |   ✓   |
| `number`         | A value between `min` and `max`, snapped to `step`    | up to 32 steps |  up to 10 steps  |        ✓         |      ✓      |  ✓   |   ✓   |
| `structured`     | JSON matching a small JSON Schema subset              |       –        |        –         |        ✓         |      ✓      |  –   |   ✓   |

A resolver that cannot answer a type is skipped for it (`unsupported_type` when you name
it); nothing is faked.

- **Jev** is TypeSafe's calibrated decision model (`POST /v1/systemone`). It runs on
  TypeSafe directly, on Experiential Labs, or through OpenRouter when the key starts with
  `sk-or-` or the provider is set to OpenRouter. A split or ranking comes from Jev's option
  probabilities.
- **Experiential Labs** is a provider of the Jev type. It serves the same System One
  protocol at `https://api.experientiallabs.ai/v1/systemone`, with the model ids
  `jev-latest` (default), `jev-1.14.0`, `jev-preview` and `clef`. Pick the provider
  **Experiential Labs** and paste your Experiential key; it is not OpenAI chat
  completions, and Jev and Clef are not chat models.
- **Clef (Experiential Labs)** is the same Jev type with the Experiential provider and the
  model `clef` prefilled: a 27B decision model that turns a state and typed questions into
  probabilities in one pass (US$ 0.24 per million input tokens, output free). It uses the
  same questions and strict decoding as Jev, so it supports the same types.
- **OpenAI** has two APIs. New resolvers use **Decisions** (`POST /v1/decisions`, model
  `gpt-6-luna`, the only one it serves): Synara sends the question and context as `input`
  and typed `predicate`, `choice` and `score` questions, and reads real probabilities
  back. A refusal is not an answer. It cannot return free JSON, so `structured` is not
  offered, and a `scale` or `number` that needs more than 10 levels is
  `unsupported_type`. Input costs US$ 0.10 per million tokens and output is not charged;
  Settings prefills those prices. **Responses** (`POST /responses` with a strict JSON
  Schema) is what resolvers saved before the Decisions API use; they keep working
  unchanged and you can switch them in their edit form. It answers every type but
  reports no probabilities. You set the model and the input and output prices per
  million tokens. The optional base URL (https only) also accepts a service that speaks
  the same API, for example `https://api.experientiallabs.ai/v1` for Decisions.
- **Custom HTTP** posts each decision, signed, to your endpoint (see
  [Custom HTTP contract](#custom-http-contract)).
- **Rule** is free and local: a seeded random pick. A fixed seed makes results
  repeatable, which suits A/B splits, games and a cheap fallback.
- **Human** is you, answering a card in the asking thread.

Every answer is decoded strictly and normalized against the spec. An answer that does not
fit is `invalid_answer`; Synara never makes up a value.

## Register a resolver

Only the owner registers resolvers, in **Settings › Decisions**. Each resolver has a name,
a type, its settings and a grant. A registered resolver serves every project; resolvers
saved with a project list by an older version ignore it:

- **Roles**: coordinators, workers and single threads. All three are on by default.
- **Bound bots**: off by default. See [Bots](#bots).
- **Monthly cap**: US$ per calendar month. It is required for a paid OpenAI resolver
  and for every Custom HTTP resolver. Jev and Clef default to US$ 5 per month.
- **On**: turn a resolver off to keep it without letting agents use it.

API keys go to this computer's secret store and are never shown again; the list shows
only their last four characters. A Custom HTTP resolver gets a signing secret that
Synara generates and shows once, when you save it. Removing a resolver deletes its
secret. **Test** checks the key or endpoint.

The grant is checked against the database on every call, so revoking it takes effect
immediately (`not_granted`). The decision tools appear in threads started after a
resolver is granted to their role.

## How agents ask

Agents in a granted role see three tools, in any project:

| Tool                             | Purpose                                                                                                     |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `synara_list_decision_resolvers` | The resolvers this thread may use: id, name, kind, supported types and an approximate US$ cost per decision |
| `synara_decide`                  | Ask a decision. Needs an active turn on the owning computer                                                 |
| `synara_get_decision`            | Read the current state of a decision from the same project by `decisionId`                                  |

`synara_decide` takes `question`, `spec` (the type and its fields) and, optionally,
`context` (text or JSON, up to 8,000 characters), `resolverId` (`auto` by default),
`recommendation` (the agent's own typed answer), `why`, `minConfidence`, `timeoutMs`
(1–60 s, 10 s by default), `onTimeout` (`fallback`, `recommendation` or `fail`) and
`idempotencyKey`. Repeating an idempotency key returns the earlier decision.

The result carries `status` (`resolved`, `provisional`, `pending`, `failed` or
`expired`), the typed `value`, `probabilities` and `confidence` when the resolver
reports them, who resolved it, the cost and the attempts made.

## Fallback

With `resolverId: "auto"` (or none), your **default resolver** answers when it is granted to the
asking role, enabled, not invalid and supports the type. Otherwise the first granted API
resolver that supports the type answers, in registration order. A person is a fallback, not
the default. The chain is:

1. The chosen resolver.
2. At most one other API resolver, when the first one fails, times out, has no budget
   left or answers below `minConfidence`.
3. You, when the asking thread can show you a card (for a bot, the card thread you chose;
   see [Bots](#bots)). The decision is then `pending`.
4. `onTimeout`: with a recommendation and no `fail`, the recommendation becomes a
   **provisional** answer, marked as such. Otherwise the decision fails.

API resolvers answer synchronously within the timeout. A person has 24 hours. The card
appears in the asking thread; the first answer wins and a second one gets
`already_resolved`. A provisional answer stays open, so you can still replace it.

When a pending decision settles, Synara sends the result to the asking thread as a
queued message, once. It resumes an idle thread and waits behind a running one. A
decision whose thread is archived or gone is only recorded. A periodic sweep expires
overdue requests and retries owed deliveries, including after a restart.

## Default resolver

With more than one resolver, Settings › Decisions shows **Make default** on each one and a
**Default** mark on the current one (**Clear default** removes it). The default is used when an
agent or feature names no resolver, and by Claude Auto's **Decision resolver** option when it
names none either. An explicit `resolverId` always wins. A default that was removed, disabled
or marked invalid, or that cannot answer the type, is skipped and the first resolver that fits
answers instead, so a stale default never blocks decisions. The default is saved in the server
settings (`decisionDefaultResolverId`, empty when unset), not in the resolver registry.

## Claude Auto as a caller

Claude Auto can use a resolver to break a tie when its rules are unsure (see
[Claude Auto model](providers.md#claude-auto-model)). It asks a `single_choice` with one option
per available slot, with 4 seconds to answer, and counts like any other decision: the audit
row, the rate limit, the monthly cap and the resolver's circuit all apply. Because you chose
the resolver in Settings, its role grant does not apply to Auto. Auto never hands the request
to a second resolver or to a person; any failure, timeout or answer outside the offered slots
keeps the rules' decision. The question text is fixed; the turn's text (at most 2,000
characters) goes only as `context`, so it reaches the resolver but only its hash is stored.
Auto's calls count toward the 30 per hour per thread rate limit, so a busy thread can leave
fewer for the agent itself.

## Costs and limits

- 30 decisions per hour per thread and 300 per day per project, counted before any
  resolver runs (`rate_limited`).
- Monthly caps per resolver (`budget_exceeded` falls through to the next resolver).
- Spend is computed from reported token usage and your configured prices; Jev uses
  the cost its provider reports, or US$ 0.042 per million input tokens (Clef: US$ 0.24). Settings shows this month's spend and count per
  resolver. Rule and Human cost nothing.

## Privacy

- Only the `question`, the options and the `context` the agent writes leave Synara.
  Never the transcript, project names or your identity.
- Before sending, Synara cuts the context to 8,000 characters and replaces obvious key
  patterns (`sk-…`, `ghp_…` and similar) with `[redacted]`.
- The audit stays in local SQLite: question, spec, value, who answered, error code and
  cost. The context is stored only as a hash. Decisions are not sent to diagnostics or
  analytics.
- The audit keeps a decision for 90 days. After that, a settled and delivered decision is
  deleted (checked at startup and every 6 hours); a pending one, or one still owed to its
  thread, stays until it settles and is delivered. Monthly spend only looks at the
  current month, so it is not affected.
- Resolver responses are bounded, strictly decoded and never logged.

## Custom HTTP contract

Synara sends `POST <your URL>` with a JSON body:

```json
{
  "decisionId": "…",
  "projectId": "…",
  "type": "single_choice",
  "question": "…",
  "context": "…",
  "spec": { "type": "single_choice", "options": [{ "id": "a", "label": "…" }] },
  "responseSchema": { "…": "JSON Schema of the expected value" },
  "deadlineAt": "2026-12-09T12:00:00.000Z"
}
```

and these headers:

| Header                 | Value                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| `X-Synara-Decision-Id` | The decision id                                                                                  |
| `X-Synara-Timestamp`   | Unix time in seconds                                                                             |
| `X-Synara-Signature`   | `v1=` followed by the hex HMAC-SHA256 of `timestamp + "." + body`, keyed with the signing secret |

Answer `200` with `{ "value": …, "probabilities"?: …, "confidence"?: 0.0–1.0, "rationale"?: "…" }`,
where `value` follows `responseSchema`.

Rules for the endpoint:

- Use `https`. Plain `http` is accepted only on loopback. Redirects are refused.
- Answer within the decision's timeout, with at most 64 KiB.
- Be idempotent on `decisionId`. A network error or a 5xx is retried once with the
  same body, timestamp and signature, so the same decision may arrive twice and must get
  the same answer. A 4xx is final.
- Synara sends no cookies and no Synara credentials.

Verify every request before using it:

```text
verify(request, secret):
  timestamp = request.header("X-Synara-Timestamp")
  signature = request.header("X-Synara-Signature")
  body      = request.rawBody            # the exact bytes received, before JSON parsing
  if abs(now_unix_seconds() - int(timestamp)) > 300: reject   # 5-minute window
  expected  = "v1=" + hex(hmac_sha256(key = secret, message = timestamp + "." + body))
  if not constant_time_equal(signature, expected): reject
  decision  = json_parse(body)
  if decision.decisionId != request.header("X-Synara-Decision-Id"): reject
  if seen(decision.decisionId): return stored_answer(decision.decisionId)
  answer    = decide(decision)
  store(decision.decisionId, answer)
  return 200, answer
```

## Bots

Bots on the [external MCP](external-mcp.md#tools-for-linked-bots) get the same three tools.
A bot has no thread, so every call names a `projectId`. A call goes through when:

1. the integration, narrowed to the calling agent's bindings, holds `decisions:use`;
2. the project is inside the integration's grant and the agent's bindings
   (otherwise `project_denied`);
3. with bot identity on, the agent's binding in that project has the `decisions` grant on
   (otherwise `write_denied`). Without bot identity, the integration's capability is enough;
4. a resolver has **Bound bots** on (otherwise `not_granted`).

The request is audited with the calling agent's id. A bot has no thread of its own, so its
human step needs a thread you pick: on a **Human** resolver with **Bound bots** on,
**Card thread for bot decisions** names, per project, the thread where the card
appears. The card says which bot asked. Your answer settles the decision; nothing is queued
to that thread's agent. Without a card thread for the project, or when that thread is
archived or gone, the chain skips the human step and `onTimeout` settles the decision. The
bot polls `synara_get_decision` with the `decisionId` (and optionally the `projectId`) for a
decision it asked. A bot never reads another caller's decision this way.

The owner turns this on in two places: **Ask and answer decisions** under **Advanced
permissions** in **Settings → Integrations** (`decisions:use`), and the **Decisions** switch
under **Write access** on the bot's link (the `decisions` grant).

### Answer in agentes.chat

A human resolver with **Also ask in agentes.chat** on also sends each decision it receives to
the bots bound to the project that hold `decisions:use` and an unexpired `decisions` grant.
The push (`decision-requested`) carries only the `decisionId`; the bot reads the question with
`synara_get_decision` (returned as untrusted quoted data) and answers with
`synara_resolve_decision`. The first answer, on the card in Synara or in agentes.chat, wins;
a later one gets `already_resolved`. An answer from agentes.chat reaches the asking thread like
one from the card. Turning the switch off, or disabling the resolver, hides its decisions from
bots.
