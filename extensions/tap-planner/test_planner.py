import itertools
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

from planner import (
    CHANCE,
    DAY,
    ZONE,
    analyse,
    apply,
    day,
    days,
    empty,
    month,
    next_bill,
    placements,
)
from store import Conflict, Store


class CalendarTests(unittest.TestCase):
    def test_civil_and_fixed_cycles(self):
        for y, n in [(2023, 28), (2024, 29), (2100, 28), (2000, 29)]:
            first = day(f"{y}-01-31")
            feb = month(first, 1)
            self.assertEqual(feb.day, n)
            self.assertEqual(month(feb, 1, 31).day, 31)
            self.assertEqual(next_bill(first, "fixo", 28, None) - first, DAY * 28)
        self.assertEqual(month(day("2030-12-31"), 1), day("2031-01-31"))
        self.assertIsNone(next_bill(day("2030-12-31"), "desconhecido", None, None))
        with self.assertRaises(ValueError):
            day("2030-02-29")

    def test_overlap_money_and_projection(self):
        s = empty()
        for idx in ["A", "B"]:
            apply(
                s,
                "accounts",
                idx,
                {
                    "name": idx,
                    "renewal": "2028-01-31",
                    "cycle": "mensal",
                    "price": 3999,
                },
            )
        for i, start, end in [
            (1, "2028-01-23", "2028-01-30"),
            (2, "2028-01-28", "2028-02-04"),
        ]:
            apply(
                s,
                "promos",
                str(i),
                {"account": ["A", "B"][i - 1], "start": start, "end": end},
            )
        apply(
            s,
            "payments",
            "p",
            {"account": "A", "date": "2028-01-23", "amount": 1599, "baseline": 3999},
        )
        v = analyse(s, day("2028-01-29"))
        self.assertEqual(v["finance"]["promoDays"], 14)
        self.assertEqual(v["finance"]["uniqueDays"], 12)
        self.assertEqual(v["finance"]["realSavings"], 2400)
        self.assertEqual(v["finance"]["yearly"], {"2028": 1599})
        self.assertEqual(v["calendar"]["overlap"], [["2028-01-28", "2028-01-30"]])
        self.assertEqual(v["finance"]["forecast"]["2028-03"][0]["date"], "2028-03-31")

    def test_monthly_ledger_separates_cost_savings_and_upcoming_charges(self):
        s = empty()
        apply(
            s,
            "accounts",
            "A",
            {
                "name": "A",
                "renewal": "2028-02-27",
                "resubscribe": "2028-02-28",
                "resubPrice": 3999,
            },
        )
        for key, when, amount, baseline in [
            ("old", "2028-01-31", 3999, 3999),
            ("waived", "2028-02-01", 0, 3999),
            ("extra", "2028-02-02", 4599, 0),
            ("unknown", "2028-02-03", 500, None),
            ("later", "2028-02-26", 2000, 3999),
        ]:
            apply(
                s,
                "payments",
                key,
                {"account": "A", "date": when, "amount": amount, "baseline": baseline},
            )
        f = analyse(s, day("2028-02-24"))["finance"]
        feb = f["byMonth"]["2028-02"]
        self.assertEqual((feb["paid"], feb["entries"], feb["compared"]), (5099, 3, 2))
        self.assertEqual(feb["documentedSavings"], -600)
        self.assertIsNone(feb["realSavings"])
        self.assertEqual(
            (feb["scheduledAmount"], feb["unknownPrices"], feb["scheduledCount"]),
            (3999, 1, 2),
        )
        self.assertEqual(f["byMonth"]["2028-01"]["realSavings"], 0)
        self.assertEqual(f["yearly"]["2028"], 9098)
        apply(s, "payments", "unknown", {"baseline": 600})
        feb = analyse(s, day("2028-02-24"))["finance"]["byMonth"]["2028-02"]
        self.assertEqual(feb["realSavings"], -500)
        self.assertEqual(
            analyse(s, day("2028-02-29"))["finance"]["byMonth"]["2028-02"]["paid"], 7099
        )

    def test_monthly_promo_value_counts_distinct_days_at_reference_price(self):
        s = empty()
        for account, start, end in [
            ("A", "2028-02-24", "2028-03-02"),
            ("B", "2028-02-28", "2028-03-03"),
        ]:
            apply(s, "accounts", account, {"name": account})
            apply(
                s, "promos", account, {"account": account, "start": start, "end": end}
            )
        rows = analyse(s, day("2028-04-01"))["finance"]["byMonth"]
        self.assertEqual(
            (rows["2028-02"]["promoDays"], rows["2028-02"]["promoValue"]), (6, 827)
        )
        self.assertEqual(
            (rows["2028-03"]["promoDays"], rows["2028-03"]["promoValue"]), (2, 258)
        )
        self.assertEqual(rows["2028-04"]["promoValue"], 0)
        self.assertIsNone(rows["2028-02"]["realSavings"])
        apply(s, "scenario", "default", {"cycle": "fixo", "fixed": 28})
        self.assertEqual(
            analyse(s, day("2028-04-01"))["finance"]["byMonth"]["2028-02"][
                "promoValue"
            ],
            857,
        )

    def test_confirmed_renewals_and_no_unverified_repeat(self):
        s = empty()
        apply(
            s,
            "accounts",
            "A",
            {
                "name": "A",
                "renewal": "2030-11-27",
                "original": "2030-11-20",
                "changed": "2030-11-19",
            },
        )
        apply(s, "accounts", "B", {"name": "B", "renewal": "2030-12-16"})
        apply(
            s,
            "promos",
            "p",
            {"account": "A", "start": "2030-11-20", "end": "2030-11-27"},
        )
        v = analyse(s, day("2030-11-24"))
        self.assertEqual(v["calendar"]["possible"], [["2030-12-16", "2030-12-23"]])
        self.assertIn(["2030-11-27", "2030-12-16"], v["calendar"]["scenarioGaps"])
        self.assertEqual(
            [(x["signup"], x["renewal"], x["end"]) for x in v["future"]],
            [
                ("2030-11-25", "2030-12-25", "2031-01-01"),
                ("2030-12-01", "2031-01-01", "2031-01-08"),
                ("2030-12-08", "2031-01-08", "2031-01-15"),
            ],
        )
        for slot in v["future"]:
            self.assertEqual(
                next_bill(day(slot["signup"]), "mensal", None, None),
                day(slot["renewal"]),
            )
        for period in (0, 2):
            apply(s, "scenario", "default", {"monthOffset": period})
            self.assertEqual(analyse(s, day("2030-11-24"))["future"], v["future"])
        # Even after the first suggestion is committed, the remaining handoffs stay adjacent.
        apply(
            s,
            "accounts",
            "C",
            {"name": "C", "status": "planejada", "signup": "2030-11-25"},
        )
        self.assertEqual(analyse(s, day("2030-11-25"))["future"], v["future"][1:])
        self.assertTrue(all(x["signup"] >= v["asOf"] for x in v["future"]))
        self.assertIsNone(v["finance"]["realSavings"])
        self.assertEqual(v["finance"]["comparison"][4]["gross"], 19995)

    def test_placements_match_exhaustive_sequential_offers(self):
        today = day("2028-03-01")
        end = today + DAY * 25
        for occupied in [
            set(),
            {today + DAY * 8, today + DAY * 12},
            set(days(today + DAY * 7, today + DAY * 14)),
        ]:
            options = {"cycle": "fixo", "fixed": 2}
            between = (
                set(days(min(occupied), max(occupied))) - occupied
                if occupied
                else set()
            )
            slots = [
                d
                for d in days(today + DAY * 2, end - DAY * (CHANCE - 1))
                if occupied.isdisjoint(days(d, d + DAY * CHANCE))
                or not between.isdisjoint(days(d, d + CHANCE * DAY))
            ]
            feasible = [
                cs
                for n in range(4)
                for cs in itertools.combinations(slots, n)
                if all(a + DAY * CHANCE <= b for a, b in itertools.pairwise(cs))
            ]

            def rank(cs, occupied=occupied, between=between):
                joins = sum(
                    d - DAY in occupied or d - DAY * CHANCE in cs for d in cs
                ) + sum(d + DAY * CHANCE in occupied for d in cs)
                covered = {d for start in cs for d in days(start, start + DAY * CHANCE)}
                return (
                    -len(covered & between),
                    -len(covered - occupied),
                    -joins,
                    len(cs),
                    cs,
                )

            expected = min(feasible, key=rank)
            actual = placements(today, end, occupied, 3, options)
            self.assertEqual(tuple(day(x["renewal"]) for x in actual), expected)

    def test_last_promo_day_is_covered_and_does_not_create_a_second_offer(self):
        s = empty()
        apply(
            s,
            "accounts",
            "A",
            {
                "name": "A",
                "original": "2026-11-20",
                "renewal": "2026-11-27",
                "expires": "2026-11-28",
            },
        )
        apply(
            s,
            "promos",
            "used",
            {"account": "A", "start": "2026-11-21", "end": "2026-11-28"},
        )
        v = analyse(s, day("2026-11-27"))
        self.assertEqual(v["calendar"]["confirmed"], [["2026-11-21", "2026-11-28"]])
        self.assertEqual(v["calendar"]["possible"], [])
        self.assertEqual(v["finance"]["byMonth"]["2026-11"]["promoDays"], 7)
        self.assertIsNone(analyse(s, day("2026-11-28"))["nextAccount"])

    def test_hard_cap_marginal_gaps_and_year_rollover(self):
        s = empty()
        apply(s, "accounts", "A", {"name": "A", "renewal": "2030-11-27"})
        apply(s, "accounts", "B", {"name": "B", "renewal": "2030-12-16"})
        apply(
            s,
            "promos",
            "p",
            {"account": "A", "start": "2030-11-20", "end": "2030-11-27"},
        )
        v = analyse(s, day("2030-11-24"))
        a = v["assessment"]
        self.assertEqual((a["cap"]["count"], a["next"]["count"]), (5, 6))
        self.assertEqual(
            a["cap"]["gaps"],
            [["2030-12-01", "2030-12-16"], ["2030-12-23", "2030-12-25"]],
        )
        self.assertEqual(
            (a["cap"]["distinctScenarioDays"], a["next"]["marginalDays"]), (14, 0)
        )
        self.assertEqual(a["efficientCount"], 3)
        apply(s, "scenario", "default", {"limit": 2})
        self.assertFalse(analyse(s, day("2030-11-24"))["future"])
        self.assertEqual(
            analyse(s, day("2030-12-24"))["assessment"]["until"], "2031-02-01"
        )

    def test_resubscribe_plan_is_not_a_payment(self):
        s = empty()
        apply(
            s,
            "accounts",
            "A",
            {
                "name": "A",
                "original": "2030-11-20",
                "renewal": "2030-11-27",
                "expires": "2030-11-28",
                "resubscribe": "2030-11-28",
                "resubPrice": 3999,
                "resubCycle": "mensal",
            },
        )
        v = analyse(s, day("2030-11-24"))
        self.assertEqual(v["repurchases"]["A"]["firstRenewal"], "2030-12-28")
        self.assertEqual(
            v["accessEnds"]["A"],
            {
                "lastDayWithAccessInclusive": "2030-11-27",
                "firstDayWithoutAccessUnlessRenewed": "2030-11-28",
            },
        )
        self.assertEqual(analyse(s, day("2030-11-27"))["nextAccount"], "A")
        self.assertIsNone(analyse(s, day("2030-11-28"))["nextAccount"])
        self.assertTrue(any(r["key"].startswith("resub/A/") for r in v["reminders"]))
        self.assertEqual(
            (v["finance"]["entries"], v["accounts"]["A"]["renewal"]), (0, "2030-11-27")
        )
        apply(
            s,
            "resubscribe",
            "A",
            {
                "amount": 3999,
                "date": "2030-11-28",
                "baseline": 3999,
                "renewal": "2030-12-29",
                "receipt": "r1",
            },
        )
        v = analyse(s, day("2030-11-28"))
        self.assertFalse(v["repurchases"])
        self.assertEqual(v["finance"]["byMonth"]["2030-11"]["realSavings"], 0)
        self.assertNotIn("A", v["accessEnds"])
        self.assertEqual(
            (v["finance"]["monthly"], v["accounts"]["A"]["renewal"]),
            ({"2030-11": 3999}, "2030-12-29"),
        )
        self.assertIsNone(v["accounts"]["A"]["start"])
        self.assertEqual(v["accounts"]["A"]["latestStart"], "2030-11-28")

    def test_existing_repurchase_fills_rotation_and_all_views(self):
        s = empty()
        apply(
            s,
            "accounts",
            "1",
            {
                "name": "Conta 1",
                "renewal": "2026-11-27",
                "expires": "2026-11-28",
                "resubscribe": "2026-11-28",
                "resubCycle": "mensal",
                "resubPrice": 3999,
            },
        )
        apply(
            s,
            "promos",
            "p",
            {"account": "1", "start": "2026-11-21", "end": "2026-11-28"},
        )
        apply(s, "accounts", "2", {"name": "Conta 2", "renewal": "2026-12-16"})
        for k in "345":
            apply(s, "accounts", k, {"name": k, "status": "planejada"})
        v = analyse(s, day("2026-11-24"))
        r = v["assessment"]["rotation"]
        self.assertEqual(
            [(x["account"], x["signup"], x["renewal"]) for x in v["future"]],
            [
                ("3", "2026-11-24", "2026-12-24"),
                ("4", "2026-12-04", "2027-01-04"),
                ("5", "2026-12-11", "2027-01-11"),
            ],
        )
        self.assertEqual(
            (
                r["firstDay"],
                r["lastDayInclusive"],
                r["promoDays"],
                r["gapDays"],
                r["overlapDays"],
            ),
            ("2026-12-16", "2027-01-17", 32, 1, 3),
        )
        self.assertEqual(
            (r["gaps"], r["overlap"], r["serviceScenarioGaps"]),
            ([["2026-12-23", "2026-12-24"]], [["2026-12-28", "2026-12-31"]], []),
        )
        self.assertEqual(
            [x["rotationPromoDays"] for x in v["finance"]["comparison"][3:6]],
            [25, 32, 32],
        )
        new_offer = next(
            x
            for x in v["calendar"]["intervals"]
            if x.get("source") == "reassinaturaPlanejada"
        )
        self.assertEqual(
            (
                new_offer["account"],
                new_offer["signup"],
                new_offer["start"],
                new_offer["end"],
            ),
            ("1", "2026-11-28", "2026-12-28", "2027-01-04"),
        )
        self.assertTrue(
            any(
                x["key"] == "renew/1/2026-12-28/1" and x["day"] == "2026-12-27"
                for x in v["reminders"]
            )
        )
        self.assertEqual(v["finance"]["entries"], 0)
        self.assertTrue(
            any(
                x["conditional"] and x["date"] == "2027-01-28"
                for x in v["finance"]["forecast"]["2027-01"]
            )
        )
        self.assertFalse(
            any(x["start"] == "2027-01-28" for x in v["calendar"]["intervals"])
        )
        apply(s, "accounts", "3", {"signup": "2026-11-24"})
        pending = analyse(s, day("2026-11-25"))
        self.assertEqual(pending["future"], v["future"][1:])
        self.assertTrue(
            any(
                x.get("source") == "contratacaoPendente" and x["account"] == "3"
                for x in pending["calendar"]["intervals"]
            )
        )
        self.assertEqual(pending["assessment"]["rotation"], r)
        apply(s, "accounts", "1", {"eligibility": "indisponível"})
        self.assertFalse(
            any(
                x.get("source") == "reassinaturaPlanejada"
                for x in analyse(s, day("2026-11-24"))["calendar"]["intervals"]
            )
        )

    def test_estimated_cycle_after_payment_yields_to_actual_bill(self):
        s = empty()
        apply(
            s,
            "accounts",
            "A",
            {
                "name": "A",
                "resubscribe": "2028-01-31",
                "resubCycle": "mensal",
                "resubPrice": 3999,
            },
        )
        apply(
            s,
            "resubscribe",
            "A",
            {"date": "2028-01-31", "amount": 3999, "receipt": "p"},
        )
        v = analyse(s, day("2028-02-01"))
        self.assertIsNone(v["accounts"]["A"]["renewal"])
        self.assertEqual(
            [(p["start"], p["source"]) for p in v["calendar"]["intervals"]],
            [("2028-02-29", "cicloEstimado")],
        )
        self.assertEqual(v["finance"]["forecast"]["2028-03"][0]["date"], "2028-03-31")
        apply(s, "accounts", "A", {"renewal": "2028-03-01"})
        v = analyse(s, day("2028-02-01"))
        self.assertEqual(
            [p["start"] for p in v["calendar"]["intervals"]], ["2028-03-01"]
        )
        self.assertFalse(any("2028-02-29" in r["key"] for r in v["reminders"]))
        apply(
            s,
            "promos",
            "used",
            {"account": "A", "start": "2028-02-23", "end": "2028-03-01"},
        )
        v = analyse(s, day("2028-02-25"))
        self.assertEqual(
            [
                p["start"]
                for p in v["calendar"]["intervals"]
                if p["status"] == "estimada"
            ],
            ["2028-04-01"],
        )

    def test_limit_includes_committed_signups_and_ambiguous_change(self):
        s = empty()
        apply(s, "accounts", "A", {"name": "A", "renewal": "2030-12-16", "price": 3999})
        apply(
            s,
            "accounts",
            "B",
            {"name": "B", "status": "planejada", "signup": "2030-11-29"},
        )
        apply(s, "scenario", "default", {"limit": 2})
        apply(s, "accounts", "A", {"changed": "2030-12-10"})
        v = analyse(s, day("2030-11-24"))
        self.assertFalse(v["future"])
        self.assertTrue(any("troca informada" in x for x in v["warnings"]))
        apply(s, "accounts", "A", {"renewal": "2030-12-23"})
        self.assertFalse(s["accounts"]["A"]["awaitingRenewal"])


class IntegrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.file = Path(self.tmp.name) / "state.db"
        self.store = Store(self.file)
        self.today = day("2028-02-26")
        self.cmd = {
            "revision": 0,
            "operation": "confirm-a",
            "kind": "accounts",
            "id": "A",
            "fields": {"name": "A", "renewal": "2028-02-28", "price": 3999},
        }
        self.store.change(self.cmd, "Painel", self.today)

    def test_idempotency_conflict_and_restart(self):
        self.assertEqual(Store(self.file).change(self.cmd, "Painel", self.today), 1)
        with self.assertRaises(Conflict):
            self.store.change(
                self.cmd | {"operation": "conflict"}, "Agente", self.today
            )
        with self.assertRaises(Conflict):
            self.store.change(
                self.cmd | {"fields": {"name": "other"}}, "Painel", self.today
            )

    def test_reschedule_no_stale_alert_retry_no_duplicate(self):
        one = lambda d: datetime.fromisoformat(d + "T09:30:00").replace(tzinfo=ZONE)
        self.store.change(
            self.cmd
            | {
                "revision": 1,
                "operation": "newdate",
                "fields": {"renewal": "2028-03-01"},
            },
            "Gestor TAP",
            self.today,
        )
        out = []
        send = lambda _, rs: out.extend(r["id"] for r in rs)
        self.store.dispatch(send, one("2028-02-26"))
        self.assertFalse(out)

        def fail(_, rs):
            raise OSError("temporário")

        with self.assertRaises(OSError):
            self.store.dispatch(fail, one("2028-02-28"))
        Store(self.file).dispatch(send, one("2028-02-28"))
        self.store.dispatch(send, one("2028-02-28"))
        self.store.dispatch(send, one("2028-02-29"))
        self.assertEqual(out, ["renew/A/2028-03-01/2", "renew/A/2028-03-01/1"])
        self.assertEqual(
            self.store.view(self.today)["history"][0]["previous"]["renewal"],
            "2028-02-28",
        )

    def test_conditional_repurchase_reminders_move_to_the_confirmed_date(self):
        self.store.change(
            self.cmd
            | {
                "operation": "plan",
                "revision": 1,
                "fields": {
                    "resubscribe": "2028-02-29",
                    "resubCycle": "mensal",
                    "resubPrice": 3999,
                },
            },
            "Painel",
            self.today,
        )
        self.assertTrue(
            any(
                r["key"] == "renew/A/2028-03-29/1"
                for r in self.store.view(self.today)["reminders"]
            )
        )
        self.store.change(
            self.cmd
            | {
                "kind": "resubscribe",
                "operation": "pago",
                "revision": 2,
                "fields": {
                    "date": "2028-02-29",
                    "renewal": "2028-04-01",
                    "amount": 3999,
                    "receipt": "recibo",
                },
            },
            "Painel",
            day("2028-02-29"),
        )
        store = Store(self.file)
        delivered = []
        for d in ("2028-03-27", "2028-03-28", "2028-03-30", "2028-03-31", "2028-03-31"):
            store.dispatch(
                lambda _, rs: delivered.extend(r["id"] for r in rs),
                datetime.fromisoformat(d + "T09:30:00").replace(tzinfo=ZONE),
            )
        self.assertEqual(
            [k for k in delivered if k.startswith("renew/")],
            ["renew/A/2028-04-01/2", "renew/A/2028-04-01/1"],
        )


if __name__ == "__main__":
    unittest.main()
