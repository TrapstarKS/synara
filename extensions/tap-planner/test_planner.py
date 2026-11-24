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
        self.assertEqual(v["future"][0]["renewal"], "2030-12-24")
        self.assertTrue(all(x["signup"] >= v["asOf"] for x in v["future"]))
        self.assertIsNone(v["finance"]["realSavings"])
        self.assertEqual(v["finance"]["comparison"][4]["gross"], 19995)

    def test_placement_matches_exhaustive_union(self):
        today = day("2028-03-01")
        end = today + DAY * 21
        blocked = {today + DAY * 8, today + DAY * 12}
        opts = {"cycle": "fixo", "fixed": 2}
        selected = placements(today, end, blocked, 2, opts)
        starts = [day(x["renewal"]) for x in selected]
        score = lambda ns: len(
            set().union(*(days(d, d + DAY * CHANCE) for d in ns)) - blocked
        )
        best = max(
            score(ds)
            for ds in itertools.combinations(
                days(today + DAY * 2, end - DAY * (CHANCE - 1)), 2
            )
        )
        self.assertEqual(score(starts), best)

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
            [["2030-12-01", "2030-12-16"], ["2030-12-23", "2030-12-24"]],
        )
        self.assertEqual(
            (a["cap"]["distinctScenarioDays"], a["next"]["marginalDays"]), (15, 0)
        )
        self.assertEqual(a["efficientCount"], 4)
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
                "renewal": "2030-12-29",
                "receipt": "r1",
            },
        )
        v = analyse(s, day("2030-11-28"))
        self.assertFalse(v["repurchases"])
        self.assertNotIn("A", v["accessEnds"])
        self.assertEqual(
            (v["finance"]["monthly"], v["accounts"]["A"]["renewal"]),
            ({"2030-11": 3999}, "2030-12-29"),
        )
        self.assertIsNone(v["accounts"]["A"]["start"])
        self.assertEqual(v["accounts"]["A"]["latestStart"], "2030-11-28")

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


if __name__ == "__main__":
    unittest.main()
