"""Civil-date planning for manually managed subscriptions. Monetary amounts are BRL cents."""

import calendar
from bisect import bisect_left
from collections import Counter
from datetime import date, datetime, timedelta
from functools import lru_cache
from itertools import combinations
from zoneinfo import ZoneInfo

ZONE = ZoneInfo("America/Sao_Paulo")
DAY = timedelta(days=1)
REGULAR = 3999
CHANCE = 7


def day(value):
    if not isinstance(value, str) or len(value) != 10:
        raise ValueError("Informe uma data completa no formato AAAA-MM-DD.")
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value or not 2000 <= parsed.year <= 2199:
        raise ValueError("Data fora do intervalo aceito.")
    return parsed


def local_today():
    return datetime.now(ZONE).date()


def month(d, shift, anchor=None):
    total = d.year * 12 + d.month - 1 + shift
    year, m = divmod(total, 12)
    m += 1
    return date(year, m, min(anchor or d.day, calendar.monthrange(year, m)[1]))


def next_bill(d, cycle, fixed, anchor):
    if cycle == "mensal":
        return month(d, 1, anchor)
    if cycle == "fixo":
        return d + DAY * fixed
    return None


ACCOUNT = {
    "name",
    "identifier",
    "start",
    "plan",
    "price",
    "original",
    "renewal",
    "status",
    "cycle",
    "fixed",
    "anchor",
    "eligibility",
    "signup",
    "changed",
    "serviceUntil",
    "expires",
    "resubscribe",
    "resubPrice",
    "resubCycle",
    "resubFixed",
    "latestStart",
}
PROMO = {"account", "start", "end"}
PAYMENT = {"account", "date", "amount", "baseline", "note"}
DEFAULT = {
    "identifier": "",
    "start": None,
    "plan": "",
    "price": None,
    "original": None,
    "renewal": None,
    "status": "ativa",
    "cycle": "desconhecido",
    "fixed": None,
    "anchor": None,
    "eligibility": "desconhecida",
    "signup": None,
    "changed": None,
    "serviceUntil": None,
    "expires": None,
    "resubscribe": None,
    "resubPrice": None,
    "resubCycle": "desconhecido",
    "resubFixed": None,
    "latestStart": None,
}
SCENARIO = {
    "cycle": "mensal",
    "fixed": 30,
    "regular": REGULAR,
    "cheaper": None,
    "limit": 5,
    "monthOffset": 1,
}


def empty():
    return {"accounts": {}, "promos": {}, "payments": {}, "scenario": SCENARIO.copy()}


def text_value(v, maximum, required=False):
    if not isinstance(v, str) or len(v) > maximum or (required and not v.strip()):
        raise ValueError("Texto ausente ou longo demais.")


def number(v, lower, upper, optional=True):
    if v is None and optional:
        return
    if type(v) is not int or not lower <= v <= upper:
        raise ValueError(f"Informe um número inteiro de {lower} a {upper}.")


def apply(state, kind, key, patch):
    if not isinstance(patch, dict) or not patch:
        raise ValueError("Informe os campos a atualizar.")
    text_value(key, 64, True)
    if kind == "resubscribe":
        if key not in state["accounts"] or set(patch) - {
            "date",
            "amount",
            "baseline",
            "renewal",
            "receipt",
            "plan",
        }:
            raise ValueError("Conta ou confirmação inválida.")
        actual = day(patch.get("date"))
        number(patch.get("amount"), 0, 10000000, False)
        number(patch.get("baseline"), 0, 10000000)
        receipt = patch.get("receipt")
        text_value(receipt, 64, True)
        if receipt in state["payments"]:
            raise ValueError(
                "Esse pagamento já foi registrado. Edite o lançamento existente."
            )
        if patch.get("renewal") and day(patch["renewal"]) <= actual:
            raise ValueError("A nova renovação precisa ser posterior à reassinatura.")
        update = {
            "status": "ativa",
            "renewal": patch.get("renewal"),
            "expires": None,
            "changed": None,
            "serviceUntil": None,
            "resubscribe": None,
            "resubPrice": None,
            "resubCycle": "desconhecido",
            "resubFixed": None,
            "price": patch["amount"],
            "eligibility": "desconhecida",
            "cycle": state["accounts"][key].get("resubCycle") or "desconhecido",
            "fixed": state["accounts"][key].get("resubFixed"),
            "anchor": None,
        }
        if patch.get("plan"):
            update["plan"] = patch["plan"]
        else:
            update["plan"] = ""
        update["latestStart"] = actual.isoformat()
        apply(state, "accounts", key, update)
        apply(
            state,
            "payments",
            receipt,
            {
                "account": key,
                "date": actual.isoformat(),
                "amount": patch["amount"],
                "baseline": patch.get("baseline"),
                "note": "Reassinatura manual confirmada",
            },
        )
        return
    if kind == "scenario":
        if key != "default" or set(patch) - SCENARIO.keys():
            raise ValueError("Parâmetro de simulação desconhecido.")
        row = SCENARIO | state["scenario"] | patch
        if row["cycle"] not in ("mensal", "fixo") or row["regular"] is None:
            raise ValueError("Informe a regra e o preço a simular.")
        number(row["fixed"], 1, 366, False)
        number(row["limit"], 1, 12, False)
        number(row["monthOffset"], 0, 2, False)
        number(row["regular"], 0, 10000000, False)
        number(row["cheaper"], 0, 10000000)
        state["scenario"] = row
        return
    allowed = {"accounts": ACCOUNT, "promos": PROMO, "payments": PAYMENT}
    if kind not in allowed or set(patch) - allowed[kind]:
        raise ValueError("Registro ou campo desconhecido.")
    rows = state[kind]
    row = (DEFAULT if kind == "accounts" else {}) | rows.get(key, {}) | patch
    if kind == "accounts":
        text_value(row.get("name"), 100, True)
        text_value(row["identifier"], 120)
        text_value(row["plan"], 120)
        for k in (
            "start",
            "original",
            "renewal",
            "signup",
            "changed",
            "serviceUntil",
            "expires",
            "resubscribe",
            "latestStart",
        ):
            if row[k] is not None:
                day(row[k])
        if row["status"] not in ("ativa", "planejada", "encerrada", "pausada"):
            raise ValueError("Status desconhecido.")
        if row["eligibility"] not in ("desconhecida", "confirmada", "indisponível"):
            raise ValueError("Elegibilidade desconhecida.")
        if row["cycle"] not in ("mensal", "fixo", "desconhecido"):
            raise ValueError("Ciclo desconhecido.")
        number(row["fixed"], 1, 366, row["cycle"] != "fixo")
        number(row["anchor"], 1, 31)
        number(row["price"], 0, 10000000)
        number(row["resubPrice"], 0, 10000000)
        if row["resubCycle"] not in ("mensal", "fixo", "desconhecido"):
            raise ValueError("Ciclo de reassinatura desconhecido.")
        number(row["resubFixed"], 1, 366, row["resubCycle"] != "fixo")
        if row["start"] and row["renewal"] and row["renewal"] < row["start"]:
            raise ValueError("A renovação é anterior à contratação.")
    else:
        if row.get("account") not in state["accounts"]:
            raise ValueError("Conta não encontrada.")
        if kind == "promos":
            if day(row.get("end")) <= day(row.get("start")):
                raise ValueError(
                    "O fim exclusivo precisa ser posterior ao início da promoção."
                )
            if any(k != key and v == row for k, v in rows.items()):
                raise ValueError("Esta promoção já está registrada.")
        else:
            day(row.get("date"))
            number(row.get("amount"), 0, 10000000, False)
            number(row.get("baseline"), 0, 10000000)
            text_value(row.get("note", ""), 240)
    if kind == "accounts":
        if patch.get("renewal"):
            row["awaitingRenewal"] = False
        elif patch.get("changed") and patch["changed"] != (rows.get(key) or {}).get(
            "changed"
        ):
            row["awaitingRenewal"] = True
    rows[key] = row


def days(start, end):
    return [start + DAY * n for n in range((end - start).days)]


def spans(dates):
    spans_ = []
    for d in sorted(dates):
        if spans_ and spans_[-1][1] == d:
            spans_[-1][1] = d + DAY
        else:
            spans_.append([d, d + DAY])
    return [[a.isoformat(), b.isoformat()] for a, b in spans_]


def placements(today, end, occupied, count, scenario):
    """Fill gaps between existing offers, then maximize distinct days and handoffs."""
    if count <= 0:
        return []
    anchors = occupied.intersection(days(today, end))
    between = set(days(min(anchors), max(anchors))) - anchors if anchors else set()
    renewals, gains = {}, {}
    for signup in days(today, end):
        start = next_bill(signup, scenario["cycle"], scenario["fixed"], None)
        finish = start + CHANCE * DAY
        if finish > end:
            continue
        window = set(days(start, finish))
        bridge = len(window & between)
        if bridge or occupied.isdisjoint(window):
            renewals.setdefault(start, signup)
            gains[start] = (bridge, len(window - occupied))
    slots = sorted(renewals)

    @lru_cache(None)
    def best(pos, left, touches_previous):
        if pos == len(slots) or left == 0:
            return (0, 0, 0, 0), ()
        start = slots[pos]
        finish = start + CHANCE * DAY
        after = bisect_left(slots, finish, lo=pos + 1)
        score, following = best(
            after, left - 1, after < len(slots) and slots[after] == finish
        )
        bridge, distinct = gains[start]
        joins = int(touches_previous or start - DAY in occupied) + int(
            finish in occupied
        )
        take = (
            (score[0] + bridge, score[1] + distinct, score[2] + joins, score[3] - 1),
            (start,) + following,
        )
        skip = best(pos + 1, left, False)
        # On equal scores, taking this start is the earliest feasible sequence.
        return take if take[0] >= skip[0] else skip

    return [
        {
            "signup": renewals[d].isoformat(),
            "renewal": d.isoformat(),
            "change": (d - DAY).isoformat(),
            "end": (d + DAY * CHANCE).isoformat(),
        }
        for d in best(0, count, False)[1]
    ]


def monthly_finances(payments, confirmed_days, forecast, scenario, current):
    promo_counts = Counter(d.isoformat()[:7] for d in confirmed_days)
    months = sorted(
        {current}
        | promo_counts.keys()
        | forecast.keys()
        | {p["date"][:7] for p in payments}
    )
    reports = {}
    for key in months:
        upcoming = forecast.get(key, [])
        prices = [item["price"] for item in upcoming if item["price"] is not None]
        first = day(key + "-01")
        cycle_days = (
            calendar.monthrange(first.year, first.month)[1]
            if scenario["cycle"] == "mensal"
            else scenario["fixed"]
        )
        # Round once to the nearest cent after counting overlapping days only once.
        promo_value = (2 * promo_counts[key] * scenario["regular"] + cycle_days) // (
            2 * cycle_days
        )
        reports[key] = {
            "paid": 0,
            "entries": 0,
            "compared": 0,
            "documentedSavings": None,
            "realSavings": None,
            "promoDays": promo_counts[key],
            "promoValue": promo_value,
            "scheduledAmount": sum(prices),
            "scheduledCount": len(upcoming),
            "unknownPrices": len(upcoming) - len(prices),
        }
    for p in payments:
        row = reports[p["date"][:7]]
        row["entries"] += 1
        row["paid"] += p["amount"]
        if p.get("baseline") is not None:
            row["compared"] += 1
            row["documentedSavings"] = (
                (row["documentedSavings"] or 0) + p["baseline"] - p["amount"]
            )
    for row in reports.values():
        if row["compared"] == row["entries"]:
            row["realSavings"] = row["documentedSavings"]
    return reports


def analyse(s, today=None):
    now = today or local_today()
    horizon = now + 91 * DAY
    planning_end = max(horizon, month(now.replace(day=1), 3))
    accounts = s["accounts"]
    scenario = SCENARIO | s["scenario"]
    focus = max(now, month(now.replace(day=1), scenario["monthOffset"]))
    target_end = month(focus.replace(day=1), 1)
    target_days = set(days(focus, target_end))
    service_confirmed = set()
    service_expected = set()
    confirmed = Counter()
    for p in s["promos"].values():
        confirmed.update(days(day(p["start"]), day(p["end"])))
    opportunities = Counter()
    intervals = [{**p, "status": "confirmada"} for p in s["promos"].values()]
    by_account = {key: set() for key in accounts}
    for p in s["promos"].values():
        by_account[p["account"]].update(
            days(max(now, day(p["start"])), min(planning_end, day(p["end"])))
        )
    warnings, reminders, live, planned, forecast = [], [], [], [], {}

    def offer(key, due, source, signup=None):
        if (
            not due
            or not now <= due < planning_end
            or accounts[key]["eligibility"] == "indisponível"
        ):
            return False
        finish = due + CHANCE * DAY
        span = days(due, min(finish, planning_end))
        if not by_account[key].isdisjoint(span):
            return False
        opportunities.update(span)
        by_account[key].update(span)
        intervals.append(
            {
                "account": key,
                "start": due.isoformat(),
                "end": finish.isoformat(),
                "status": "estimada",
                "source": source,
                "signup": signup.isoformat() if signup else None,
            }
        )
        return True

    def alert(key, when, until, message):
        reminders.append(
            {
                "key": key,
                "day": when.isoformat(),
                "until": until.isoformat(),
                "message": message,
            }
        )

    repurchases = {}
    for key, a in accounts.items():
        label = a["name"]
        planned_resub = a.get("resubscribe") if a["status"] == "ativa" else None
        if (
            planned_resub
            and planned_resub <= now.isoformat()
            and a["renewal"]
            and a["renewal"] > planned_resub
        ):
            planned_resub = None
        if planned_resub:
            signup = day(a["resubscribe"])
            predicted = next_bill(
                signup, a.get("resubCycle"), a.get("resubFixed"), None
            )
            if predicted and predicted >= now:
                service_expected.update(days(max(now, signup), min(predicted, horizon)))
            repurchases[key] = {
                "signup": signup.isoformat(),
                "price": a.get("resubPrice"),
                "firstRenewal": predicted.isoformat() if predicted else None,
            }
            if predicted and (not a["renewal"] or a["renewal"] < predicted.isoformat()):
                offer(key, predicted, "reassinaturaPlanejada", signup)
            if signup >= now:
                alert(
                    f"resub/{key}/{signup}",
                    signup,
                    signup,
                    f"{label}: reassinatura manual planejada para hoje. Confira antes se a renovação anterior foi cobrada e depois informe a nova data do TAP.",
                )
                forecast.setdefault(signup.strftime("%Y-%m"), []).append(
                    {
                        "account": key,
                        "date": signup.isoformat(),
                        "price": a.get("resubPrice"),
                        "estimatedDate": True,
                        "planned": True,
                    }
                )
            else:
                warnings.append(
                    (
                        key,
                        "resub",
                        f"{label}: confirme se a reassinatura planejada foi feita e qual renovação o TAP exibiu.",
                    )
                )
            due = predicted
            while due and due < horizon:
                if due >= now and (not a["renewal"] or a["renewal"] < due.isoformat()):
                    forecast.setdefault(due.strftime("%Y-%m"), []).append(
                        {
                            "account": key,
                            "date": due.isoformat(),
                            "price": a.get("resubPrice"),
                            "estimatedDate": True,
                            "conditional": True,
                        }
                    )
                due = next_bill(
                    due, a.get("resubCycle"), a.get("resubFixed"), signup.day
                )
        if a["status"] == "planejada":
            planned.append(key)
            if a["signup"]:
                signup = day(a["signup"])
                alert(
                    f"signup/{key}/{signup}",
                    signup,
                    signup,
                    f"{label}: reveja hoje a contratação planejada. A contratação é manual.",
                )
                first_due = next_bill(
                    signup, scenario["cycle"], scenario["fixed"], None
                )
                offer(
                    key,
                    first_due,
                    "contratacaoPlanejada" if signup >= now else "contratacaoPendente",
                    signup,
                )
                if signup < now:
                    warnings.append(
                        (
                            key,
                            "signup",
                            f"{label}: a data de contratação passou. Confirme se a conta foi criada ou reagende.",
                        )
                    )
            continue
        if a["status"] != "ativa":
            continue
        live.append(key)
        until = a.get("serviceUntil") or a.get("expires")
        if until:
            service_confirmed.update(
                days(
                    max(now, day(a["start"]) if a["start"] else now),
                    min(day(until), horizon),
                )
            )
        renewal = day(a["renewal"]) if a["renewal"] else None
        if not renewal and a.get("latestStart"):
            renewal = next_bill(
                day(a["latestStart"]), a["cycle"], a["fixed"], a["anchor"]
            )
        if renewal:
            service_expected.update(
                days(
                    max(now, day(a["start"]) if a["start"] else now),
                    min(renewal, horizon),
                )
            )

        if a["price"] is None:
            warnings.append(
                (
                    key,
                    "price",
                    f"{label}: confirme o valor do plano atual para estimar a próxima cobrança.",
                )
            )
        if not a["renewal"]:
            warnings.append((key, "renewal", f"{label}: falta a data de renovação."))
        if not renewal:
            continue
        for offset, message in (
            (2, "faltam dois dias para a cobrança"),
            (1, "confira hoje a oferta e decida manualmente sobre a troca"),
            (0, "há risco de cobrança hoje; confira o TAP e registre o resultado"),
        ):
            due = renewal - offset * DAY
            alert(
                f"renew/{key}/{renewal}/{offset}",
                due,
                due,
                f"{label}: {message}. Renovação {'confirmada' if a['renewal'] else 'estimada'}: {renewal:%d/%m/%Y}.",
            )
        if renewal < now:
            warnings.append(
                (
                    key,
                    "passed",
                    f"{label}: a renovação passou. Informe a data e o pagamento que o TAP mostrou.",
                )
            )
        if a.get("awaitingRenewal"):
            warnings.append(
                (
                    key,
                    "change",
                    f"{label}: troca informada, confirme o resultado e a nova renovação.",
                )
            )
        prior_extension = any(
            p["account"] == key and p["start"] <= renewal.isoformat() <= p["end"]
            for p in s["promos"].values()
        )
        projected_offer = False
        if not prior_extension or a["eligibility"] == "confirmada":
            projected_offer = offer(
                key,
                renewal,
                "renovacao" if a["renewal"] else "cicloEstimado",
                day(a["latestStart"]) if a.get("latestStart") else None,
            )
        due = renewal
        anchor = a["anchor"] or renewal.day
        if a.get("latestStart") and not a["anchor"]:
            paid_on = day(a["latestStart"])
            if next_bill(paid_on, a["cycle"], a["fixed"], None) == renewal:
                anchor = paid_on.day
        while due < horizon:
            if planned_resub and due > renewal and due.isoformat() >= a["resubscribe"]:
                break
            if due >= now:
                # One future offer per continuing subscription. A plan change could move every later bill.
                if (
                    due > renewal
                    and not projected_offer
                    and not planned_resub
                    and (not until or due < day(until))
                ):
                    projected_offer = offer(key, due, "cicloEstimado")
                entry = forecast.setdefault(due.strftime("%Y-%m"), [])
                entry.append(
                    {
                        "account": key,
                        "date": due.isoformat(),
                        "price": a["price"],
                        "estimatedDate": due != renewal or not a["renewal"],
                    }
                )
            due = next_bill(due, a["cycle"], a["fixed"], anchor)
            if due is None:
                break
    scheduled_keys = {r["key"] for r in reminders}
    for window in intervals:
        if window.get("source") not in (
            "reassinaturaPlanejada",
            "cicloEstimado",
            "contratacaoPlanejada",
        ):
            continue
        start = day(window["start"])
        for offset in (2, 1):
            key = f"renew/{window['account']}/{start}/{offset}"
            when = start - DAY * offset
            if key not in scheduled_keys and when >= now:
                alert(
                    key,
                    when,
                    when,
                    f"{accounts[window['account']]['name']}: renovação estimada em {start:%d/%m/%Y}. Confira a data e a oferta no TAP antes de trocar o plano.",
                )
                scheduled_keys.add(key)
    for k, typ, msg in warnings:
        row = accounts[k]
        fingerprint = (
            row["signup"]
            if typ == "signup"
            else row.get("resubscribe")
            if typ == "resub"
            else row["changed"]
            if typ == "change"
            else row["renewal"] or row["start"]
        ) or "unknown"
        alert(f"issue/{k}/{typ}/{fingerprint}", now, now, msg)
    occupied = set(confirmed) | set(opportunities)
    # A past signup awaiting confirmation still reserves its account slot.
    booked = [k for k in planned if accounts[k]["signup"]]
    limit = scenario["limit"]
    remaining = max(0, limit - len(live) - len(booked))
    additions = placements(now, planning_end, occupied, remaining, scenario)
    if len(live) + len(booked) > limit:
        warnings.append(
            (
                "limit",
                "cap",
                f"O limite é {limit}, mas existem {len(live)} contas ativas e {len(booked)} contratações planejadas. Reveja as datas antes de contratar.",
            )
        )
        alert(f"limit/{limit}/{len(live)}/{len(booked)}", now, now, warnings[-1][2])
    candidate_ids = [k for k in planned if not accounts[k]["signup"]]
    for i, x in enumerate(additions):
        x["account"] = candidate_ids[i] if i < len(candidate_ids) else None
    # Compare every account limit over the same upcoming rotation, including the January tail.
    next_windows = [
        (day(p["start"]), day(p["end"]))
        for p in intervals
        if p["status"] != "confirmada" or p["start"] >= now.isoformat()
    ]
    next_windows.extend((day(x["renewal"]), day(x["end"])) for x in additions)
    rotation_days = set()
    if next_windows:
        rotation_days.update(
            days(
                max(now, min(a for a, _ in next_windows)),
                min(planning_end, max(b for _, b in next_windows)),
            )
        )
    use = confirmed + opportunities
    service_with_signups = service_expected | set(use)
    for p in intervals:
        if p.get("signup"):
            service_with_signups.update(
                days(max(now, day(p["signup"])), min(planning_end, day(p["start"])))
            )
    for x in additions:
        use.update(days(day(x["renewal"]), day(x["end"])))
        service_with_signups.update(days(day(x["signup"]), day(x["end"])))
    monthly, yearly = Counter(), Counter()
    posted = [p for p in s["payments"].values() if p["date"] <= now.isoformat()]
    comparable = [p for p in posted if p.get("baseline") is not None]
    for p in posted:
        monthly[p["date"][:7]] += p["amount"]
        yearly[p["date"][:4]] += p["amount"]
    average = None
    if monthly:
        first, last = [
            day(k + "-01")
            for k in (min(monthly), max(max(monthly), now.strftime("%Y-%m")))
        ]
        average = round(
            sum(monthly.values())
            / ((last.year - first.year) * 12 + last.month - first.month + 1)
        )
    paid = [
        k
        for k in live
        if (accounts[k]["serviceUntil"] or accounts[k].get("expires"))
        and now < day(accounts[k]["serviceUntil"] or accounts[k]["expires"])
        and (not accounts[k]["start"] or day(accounts[k]["start"]) <= now)
    ]
    promo = [
        p["account"]
        for p in s["promos"].values()
        if p["start"] <= now.isoformat() < p["end"]
    ]
    first = min([day(p["start"]) for p in s["promos"].values()] + [now])
    viewStart = max(first, month(now, -1))
    visible = set(days(viewStart, planning_end))
    alerts = sorted(
        (a for a in reminders if day(a["until"]) >= now),
        key=lambda x: (x["day"], not x["key"].startswith("renew/"), x["key"]),
    )
    comparison = []
    # Keep existing dates fixed and compare the same rolling sequence across limits.
    # More accounts add at most one eligible offer in this horizon; no repeating bonus is assumed.
    sample = live[:12]
    previous_days = 0
    for n in range(1, min(13, max(limit + 1, len(sample))) + 1):
        best_days = -1
        best_keys = []
        best_base = set()
        rotation_covered = 0
        for chosen in combinations(sample, min(len(sample), n)):
            base = set().union(*(by_account[k] for k in chosen))
            used_new = 0
            for k in booked[: max(0, n - len(chosen))]:
                base.update(by_account[k])
                used_new += 1
            if len(chosen) == len(live) and used_new == len(booked):
                base = occupied.copy()
            extra = placements(
                now, planning_end, base, n - len(chosen) - used_new, scenario
            )
            for slot in extra:
                base.update(days(day(slot["renewal"]), day(slot["end"])))
            covered = base & target_days
            if (len(covered), len(base & rotation_days)) > (
                best_days,
                rotation_covered,
            ):
                best_days = len(covered)
                best_keys = list(chosen)
                best_base = covered
                rotation_covered = len(base & rotation_days)
        gaps = spans(target_days - best_base)
        gross = n * scenario["regular"]
        cheaper = scenario["cheaper"]
        comparison.append(
            {
                "count": n,
                "gross": gross,
                "cheaperTotal": None if cheaper is None else n * cheaper,
                "maxPromo": CHANCE * n,
                "extraCost": (n - 1) * scenario["regular"],
                "distinctScenarioDays": best_days,
                "rotationPromoDays": rotation_covered,
                "uncoveredScenarioDays": len(target_days) - best_days,
                "gaps": gaps,
                "displayGaps": [
                    {
                        "firstDay": a,
                        "lastDayInclusive": (day(b) - DAY).isoformat(),
                        "days": (day(b) - day(a)).days,
                    }
                    for a, b in gaps
                ],
                "longestGap": max(((day(b) - day(a)).days for a, b in gaps), default=0),
                "marginalDays": best_days - previous_days,
                "withinLimit": n <= limit,
                "selectedExisting": best_keys,
                "differenceVsOneRegular": None
                if cheaper is None
                else scenario["regular"] - n * cheaper,
            }
        )
        previous_days = best_days
    realized = sum(p["baseline"] - p["amount"] for p in comparable)
    advice = "Adie novas contratações enquanto a cobertura paga, a elegibilidade e o custo incremental não demonstrarem vantagem. As datas simuladas servem para comparar opções."
    if scenario["cheaper"] is not None:
        potential = [x["count"] for x in comparison if x["differenceVsOneRegular"] > 0]
        advice += (
            " No cenário de uma cobrança menor por conta, quantidades que custariam menos que uma cobrança integral: "
            + ", ".join(map(str, potential))
            + "."
            if potential
            else " Nenhuma das quantidades no plano inferior reduziria o custo em relação a uma cobrança integral."
        )
    best_allowed = max(
        x["distinctScenarioDays"] for x in comparison if x["withinLimit"]
    )
    efficient = next(
        x
        for x in comparison
        if x["withinLimit"] and x["distinctScenarioDays"] == best_allowed
    )
    limit_case = comparison[limit - 1]
    extra_case = comparison[limit]
    service_confirmed.update(confirmed)
    service_expected.update(service_confirmed)
    service_expected.update(opportunities)
    rotation = None
    if rotation_days:
        gaps = rotation_days - use.keys()
        overlap = {d for d in rotation_days if use[d] > 1}
        rotation = {
            "firstDay": min(rotation_days).isoformat(),
            "lastDayInclusive": max(rotation_days).isoformat(),
            "days": len(rotation_days),
            "promoDays": len(rotation_days) - len(gaps),
            "gapDays": len(gaps),
            "overlapDays": len(overlap),
            "gaps": spans(gaps),
            "overlap": spans(overlap),
            "serviceScenarioGaps": spans(
                rotation_days - service_with_signups - service_confirmed
            ),
        }
    return {
        "assessment": {
            "rotation": rotation,
            "from": focus.isoformat(),
            "until": target_end.isoformat(),
            "days": len(target_days),
            "efficientCount": efficient["count"],
            "cap": limit_case,
            "next": extra_case,
            "serviceUnconfirmed": spans(target_days - service_confirmed),
            "serviceScenarioGaps": spans(target_days - service_expected),
        },
        "dateConvention": "Os intervalos e future.end usam fim exclusivo. O último dia com promoção é o dia anterior a end. Na conversa, use firstDay e lastDayInclusive de displayGaps para os dias descobertos. assessment.rotation contém datas inclusivas da rotação, dias sem promoção, sobreposições e lacunas de acesso no cenário com as assinaturas planejadas. calendar.intervals inclui a renovação condicional após reassinar. future lista apenas as novas contratações sugeridas. São estimativas condicionadas à elegibilidade.",
        "asOf": now.isoformat(),
        "through": horizon.isoformat(),
        "accounts": accounts,
        "accessEnds": {
            key: {
                "lastDayWithAccessInclusive": (day(a["expires"]) - DAY).isoformat(),
                "firstDayWithoutAccessUnlessRenewed": a["expires"],
            }
            for key, a in accounts.items()
            if a.get("expires")
        },
        "promos": s["promos"],
        "payments": s["payments"],
        "repurchases": repurchases,
        "scenario": scenario,
        "nextAccount": next(iter(promo or paid), None),
        "nextAction": next(iter(alerts), None),
        "reminders": alerts,
        "warnings": [v[2] for v in warnings],
        "future": additions,
        "calendar": {
            "from": viewStart.isoformat(),
            "until": planning_end.isoformat(),
            "intervals": intervals,
            "confirmed": spans(set(confirmed) & visible),
            "possible": spans(set(opportunities) & visible),
            "overlap": spans({d for d in visible if confirmed[d] > 1}),
            "possibleOverlap": spans(
                {d for d in visible if confirmed[d] + opportunities[d] > 1}
            ),
            "gaps": spans(visible - set(confirmed)),
            "scenarioGaps": spans(visible - occupied),
        },
        "finance": {
            "byMonth": monthly_finances(
                posted, confirmed, forecast, scenario, now.isoformat()[:7]
            ),
            "monthly": dict(monthly),
            "yearly": dict(yearly),
            "average": average,
            "realSavings": realized
            if comparable and len(comparable) == len(posted)
            else None,
            "documentedSavings": realized if comparable else None,
            "comparable": len(comparable),
            "entries": len(posted),
            "promoDays": sum(confirmed.values()),
            "uniqueDays": len(confirmed),
            "forecast": forecast,
            "comparison": comparison,
            "estimatedPlanSavings": None
            if scenario["cheaper"] is None
            else scenario["regular"] - scenario["cheaper"],
        },
        "advice": advice,
    }
