"""Fixture tests for first_call_metrics.py (definitions: 00-interview sections 1-2).

Synthetic data only. as_of = 2026-12-21 (a Monday, exclusive); baseline start 2026-10-01.
Every expected number below is hand-derived from the fixture rows; see the comments.
Runs under pytest or `python3 -m unittest`.
"""
import contextlib
import csv
import hashlib
import io
import os
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import first_call_metrics as fcm  # noqa: E402

COLS = ["ts", "event_type", "channel", "token_hash", "account_uid", "plan", "client_name", "client_version",
        "protocol_version", "region", "server_version", "tool", "operation", "arg_keys", "target_domain",
        "session_id", "request_id", "parent_request_id", "outcome", "latency_ms", "charged",
        "over_cap_allowed", "quota_remaining"]


def h(name):
    return hashlib.sha256(name.encode()).hexdigest()


class Fixture:
    def __init__(self):
        self.rows = []
        self.n = 0

    def add(self, key, day, outcome, time="10:00:00.5", event="tool_call", req=None):
        self.n += 1
        self.rows.append({"ts": f"2026-{day}T{time}+00:00", "event_type": event,
                          "token_hash": h(key) if key else "", "outcome": outcome,
                          "request_id": req or f"r{self.n:05d}", "tool": "novada_search"})

    def write(self, d, reverse=False):
        by_file = {}
        for r in self.rows:
            by_file.setdefault(r["ts"][:10], []).append(r)
        for day, rows in by_file.items():
            with open(os.path.join(d, f"mcp-events-{day}.csv"), "w", newline="") as f:
                w = csv.DictWriter(f, fieldnames=COLS, restval="")
                w.writeheader()
                for r in (reversed(rows) if reverse else rows):
                    w.writerow(r)


def base_fixture():
    f = Fixture()
    # OLD: first seen before the window -> never "new"; contributes to M3 (2 calls, 1 ok; auth row excluded)
    f.add("OLD", "09-01", "ok")
    f.add("OLD", "12-01", "ok"); f.add("OLD", "12-02", "API_DOWN"); f.add("OLD", "12-03", "INVALID_TOKEN")
    # INT: internal (listed CONFIRMED) -> excluded; listed UNCONFIRMED it stays external unless include_unconfirmed
    f.add("INT", "12-15", "INVALID_TOKEN"); f.add("INT", "12-16", "ok"); f.add("INT", "12-16", "ok", time="11:00:00")
    # October keys (in the M1/M2 window, outside the rolling-4w M2 cohort)
    f.add("OCT1", "10-05", "ok"); f.add("OCT1", "10-08", "ok")  # returns on day +3
    f.add("OCT2", "10-05", "ok")
    # Week D 11-23..11-29: 16 new keys, first call ok on 11-24
    for i in range(1, 17):
        f.add(f"D{i:02d}", "11-24", "ok")
    for i in range(1, 6):
        f.add(f"D{i:02d}", "12-01", "ok")          # day +7 -> returned
    f.add("D06", "12-02", "ok"); f.add("D07", "12-02", "ok")  # day +8 -> not returned
    f.add("D08", "11-26", "API_DOWN")              # day +2 but not ok -> not returned
    f.add("D09", "11-24", "ok", time="18:00:00")   # same day -> not returned
    # Week C 11-30..12-06
    for k in ("C1", "C2", "C3"):
        f.add(k, "12-01", "ok")
    f.add("C4", "12-02", "INVALID_TOKEN"); f.add("C4", "12-03", "ok")  # auth first, returns day +1
    f.add("C5", "12-02", "INVALID_TOKEN")
    # C6: two rows with the same ts; tie broken by request_id -> "a" (INVALID_TOKEN) is first
    f.add("C6", "12-03", "ok", req="b-req"); f.add("C6", "12-03", "INVALID_TOKEN", req="a-req")
    # Week B 12-07..12-13
    f.add("B1", "12-07", "", event="initialize")  # initialize rows are not calls
    for k in ("B1", "B2", "B3", "B4"):
        f.add(k, "12-08", "ok")
    f.add(None, "12-10", "MISSING_TOKEN")          # keyless row: never a key
    # Week A 12-14..12-20
    f.add("A1", "12-14", "ok"); f.add("A1", "12-20", "ok")  # NOT eligible for M2 (12-14 = as_of-7; day +7 = as_of is outside the data) - boundary mirror
    f.add("A2", "12-15", "ok"); f.add("A2", "12-21", "ok")  # 12-21 row is on as_of -> ignored
    f.add("A3", "12-16", "INVALID_TOKEN"); f.add("A4", "12-16", "INVALID_TOKEN")
    f.add("A5", "12-17", "API_DOWN")
    f.add("LATE", "12-21", "ok")                   # first seen on as_of -> ignored
    return f


INTERNAL_TSV = f"# hash\tpurpose\tevidence\tstatus\n{h('INT')}\tfixture internal\tfixture\tCONFIRMED\n"


class FirstCallMetricsTest(unittest.TestCase):
    def run_fixture(self, f, internal=INTERNAL_TSV, reverse=False, **kw):
        with tempfile.TemporaryDirectory() as d:
            f.write(d, reverse=reverse)
            p = os.path.join(d, "internal.tsv")
            with open(p, "w") as o:
                o.write(internal)
            return fcm.compute(d, p, fcm.parse_day("2026-12-21"), fcm.parse_day("2026-10-01"), **kw)

    def setUp(self):
        self.r = self.run_fixture(base_fixture())

    def test_m1_window_counts(self):
        w = self.r["M1_window"]
        # new keys 10-01..12-20: OCT1-2 (2) + D01-16 (16) + C1-6 (6) + B1-4 (4) + A1-5 (5) = 33
        # first ok: 2+16+3+4+2 = 27 ; auth: C4,C5,C6,A3,A4 = 5 ; other: A5 = 1
        self.assertEqual((w["new_keys"], w["first_call_ok"], w["first_call_auth_failure"],
                          w["first_call_other_failure"]), (33, 27, 5, 1))
        self.assertEqual((w["M1"], w["M1a"], w["M1b"]), (round(27 / 33, 4), round(5 / 33, 4), round(1 / 33, 4)))

    def test_weekly_pooling(self):
        weeks = {wk["week_start"]: wk for wk in self.r["M1_weekly"]}
        self.assertEqual(min(weeks), "2026-09-28")
        self.assertEqual(max(weeks), "2026-12-14")      # last complete week before Monday as_of
        a = weeks["2026-12-14"]                          # A(5)+B(4)+C(6) = 15 -> stop
        self.assertEqual((a["new_keys"], a["first_day_from"], a["pooled"], a["first_call_ok"],
                          a["first_call_auth_failure"], a["first_call_other_failure"], a["sample"]),
                         (15, "2026-11-30", True, 9, 5, 1, "ok"))
        b = weeks["2026-12-07"]                          # B(4)+C(6)+D(16) = 26
        self.assertEqual((b["new_keys"], b["first_day_from"], b["first_call_ok"]), (26, "2026-11-23", 23))
        d = weeks["2026-11-23"]                          # 16 >= 15 -> not pooled
        self.assertEqual((d["new_keys"], d["pooled"]), (16, False))
        e = weeks["2026-11-16"]                          # only OCT1-2 + OLD in all history -> insufficient
        self.assertEqual((e["new_keys"], e["first_day_from"], e["sample"]), (3, "2026-08-31", fcm.INSUFFICIENT))

    def test_pool_boundary_14_vs_15(self):
        f = Fixture()
        for i in range(14):                      # 14 new keys in the last week -> still < 15 -> pool
            f.add(f"W{i:02d}", "12-15", "ok")
        f.add("PREV", "12-08", "INVALID_TOKEN")  # 1 key in the week before
        wk = {w["week_start"]: w for w in self.run_fixture(f)["M1_weekly"]}["2026-12-14"]
        self.assertEqual((wk["new_keys"], wk["first_day_from"], wk["first_call_auth_failure"]),
                         (15, "2026-12-07", 1))
        f.add("W14", "12-16", "ok")              # 15 in the week itself -> not pooled
        wk = {w["week_start"]: w for w in self.run_fixture(f)["M1_weekly"]}["2026-12-14"]
        self.assertEqual((wk["new_keys"], wk["pooled"]), (15, False))

    def test_m1_target_check(self):
        t = self.r["M1_target_check"]
        self.assertEqual(t["weeks_judged"], ["2026-12-07", "2026-12-14"])
        self.assertEqual((t["M1"], t["M1a"], t["M1b"]), ("not met", "not met", "not met"))

    def test_m2_eligibility_and_returns(self):
        m = self.r["M2_window"]
        # eligible = first seen 10-01..12-13 (as_of-8): OCT(2)+D(16)+C(6)+B(4) = 28 ; returned: OCT1, D01-05, C4 = 7 ; A1 (12-14) excluded
        self.assertEqual((m["first_day_to"], m["eligible_new_keys"], m["returned_with_success"]),
                         ("2026-12-13", 28, 7))
        roll = self.r["M2_rolling_4w"]
        # rolling cohort 11-16..12-13: D(16)+C(6)+B(4) = 26 < 30 -> insufficient sample
        self.assertEqual((roll["first_day_from"], roll["eligible_new_keys"], roll["returned_with_success"],
                          roll["status"]), ("2026-11-16", 26, 6, fcm.INSUFFICIENT))

    def test_m3_counts_and_insufficient_sample(self):
        m = self.r["M3_rolling_28d"]
        # 11-23..12-20, external, auth excluded: OLD 2 (1 ok) + D 25 (24 ok) + C 5 (5 ok) + B 4 + A1 2 + A2 1 + A5 1 (0 ok)
        self.assertEqual((m["day_from"], m["day_to"], m["calls"], m["ok_calls"], m["keys"]),
                         ("2026-11-23", "2026-12-20", 40, 37, 29))
        self.assertEqual(m["status"], fcm.INSUFFICIENT)

    def test_m3_sample_threshold_boundary(self):
        for extra, calls, status in ((459, 499, fcm.INSUFFICIENT), (460, 500, "met")):
            f = base_fixture()
            for i in range(extra):
                f.add("B1", "12-10", "ok", time=f"10:{i // 60:02d}:{i % 60:02d}")
            m = self.run_fixture(f)["M3_rolling_28d"]
            self.assertEqual((m["calls"], m["status"]), (calls, status))

    def test_internal_exclusion_confirmed_vs_unconfirmed(self):
        self.assertEqual(self.r["inputs"]["internal_hashes_seen_in_data"], 1)
        unconf = INTERNAL_TSV.replace("\tCONFIRMED", "\tUNCONFIRMED")
        r2 = self.run_fixture(base_fixture(), internal=unconf)      # candidate only -> INT is external
        self.assertEqual((r2["M1_window"]["new_keys"], r2["M1_window"]["first_call_auth_failure"]), (34, 6))
        self.assertEqual((r2["inputs"]["internal_hashes_applied"], r2["inputs"]["internal_list_rows"]),
                         (0, {"confirmed": 0, "unconfirmed": 1}))
        r3 = self.run_fixture(base_fixture(), internal=unconf, include_unconfirmed=True)
        self.assertEqual(r3["M1_window"]["new_keys"], 33)

    def test_inputs_accounting(self):
        i = self.r["inputs"]
        self.assertEqual((i["keyless_tool_call_rows"], i["tool_call_rows_on_or_after_as_of"]), (1, 2))

    def test_deterministic_and_order_independent(self):
        r_rev = self.run_fixture(base_fixture(), reverse=True)
        self.assertEqual(fcm.json.dumps(self.r, sort_keys=True), fcm.json.dumps(r_rev, sort_keys=True))

    def test_error_paths_exit_2(self):
        with tempfile.TemporaryDirectory() as d:
            bad = os.path.join(d, "internal.tsv")
            with open(bad, "w") as o:
                o.write("not-a-hash\tx\ty\tCONFIRMED\n")
            base_fixture().write(d)
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                self.assertEqual(fcm.main(["--exports", d, "--internal", bad, "--as-of", "2026-12-21"]), 2)
                self.assertEqual(fcm.main(["--exports", os.path.join(d, "empty"), "--internal", bad,
                                           "--as-of", "2026-12-21"]), 2)
                self.assertEqual(fcm.main(["--exports", d, "--internal", bad, "--as-of", "2026-13-01"]), 2)
            self.assertIn("64-hex", err.getvalue())

    def test_main_output_stable(self):
        with tempfile.TemporaryDirectory() as d:
            base_fixture().write(d)
            p = os.path.join(d, "internal.tsv")
            with open(p, "w") as o:
                o.write(INTERNAL_TSV)
            outs = []
            for _ in range(2):
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    self.assertEqual(fcm.main(["--exports", d, "--internal", p, "--as-of", "2026-12-21"]), 0)
                outs.append(buf.getvalue())
            self.assertEqual(outs[0], outs[1])
            self.assertIn('"as_of": "2026-12-21"', outs[0])



class SelfContainedDefinitionsTest(unittest.TestCase):
    """0.9.59 I9 (RV-review F5): reports/ is gitignored, so a pointer into it dangles in the public repo."""
    NEEDLE = "reports/" + "2026-12-21-first-call-success"

    @staticmethod
    def _one_row():
        f = Fixture()
        f.add("A", "12-01", "ok")
        return f

    def test_module_and_output_cite_no_gitignored_report_path(self):
        src = pathlib.Path(fcm.__file__).read_text(encoding="utf-8")
        self.assertNotIn(self.NEEDLE, src)
        out = FirstCallMetricsTest.run_fixture(self, self._one_row())
        self.assertNotIn("reports/", out["definitions"])

    def test_mirror_definitions_still_say_where_the_rules_are(self):
        out = FirstCallMetricsTest.run_fixture(self, self._one_row())
        self.assertIn("owner-approved 2026-12-21", out["definitions"])
        for term in ("M1-M3", "module docstring"):
            self.assertIn(term, out["definitions"])

if __name__ == "__main__":
    unittest.main()
