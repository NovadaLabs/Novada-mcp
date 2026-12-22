#!/usr/bin/env python3
"""First-call success metrics M1 / M1a / M1b / M2 / M3 for the hosted MCP endpoint.

Definitions (owner-approved 2026-12-21; the terms and metrics are restated in full below).
This script implements them; it never redefines them.

  call          = export row with event_type == "tool_call"
  key           = token_hash (SHA-256 hex of the presented key, = tokenKvHash in
                  hosted-server/vercel/api/mcp.ts); OAuth callers carry their API key's hash
  internal key  = a token_hash listed in --internal with status CONFIRMED (owner-confirmed);
                  UNCONFIRMED rows are candidates and stay external unless --include-unconfirmed
  external key  = every other non-empty token_hash; all metrics count external keys only
  new key       = external key whose earliest tool_call in ALL exported history is in the window
  success       = outcome == "ok"
  auth failure  = outcome in {INVALID_TOKEN, MISSING_TOKEN}
  dates         = UTC calendar days; a week is Monday..Sunday
  --as-of       = statistics day, EXCLUSIVE: only rows dated before it are read

  M1  / M1a / M1b = new keys whose FIRST call was ok / an auth failure / any other outcome,
                    over all new keys. Judged per complete week; a week with < 15 new keys is
                    pooled with the preceding weeks until it has >= 15.
  M2  = new keys with a successful call on another day 1..7 days after their first day,
        over new keys first seen at least 7 days before --as-of. Rolling 4 weeks, >= 30 keys.
  M3  = ok calls / all calls of external keys in the 28 days before --as-of, auth failures
        excluded. >= 500 calls, else "insufficient sample".

Stdlib only. Output is a pure function of (exports, internal list, as-of, baseline start):
no wall-clock values, keys sorted.

Usage:
  first_call_metrics.py --exports DIR --internal FILE --as-of YYYY-MM-DD [--format both|json|text]
                        [--baseline-start 2026-10-01] [--include-unconfirmed]
Exit codes: 0 ok, 2 bad input (missing/garbled exports or internal list, bad date).
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import glob
import json
import os
import re
import sys
from typing import NamedTuple

SUCCESS = "ok"
AUTH_FAILURES = frozenset({"INVALID_TOKEN", "MISSING_TOKEN"})
M1_POOL_MIN_KEYS = 15
M2_ELIGIBLE_AFTER_DAYS = 8  # first seen <= as_of-8: all 7 return days (+1..+7) are < as_of, i.e. inside the data (decisions.md #12)
M2_RETURN_DAYS = (1, 7)  # inclusive day offsets after the first day
M2_ROLLING_DAYS = 28
M2_MIN_KEYS = 30
M3_WINDOW_DAYS = 28
M3_MIN_CALLS = 500
DEFAULT_BASELINE_START = "2026-10-01"
TARGETS = {
    "M1": (">=", 0.90),
    "M1a": ("<=", 0.05),
    "M1b": ("<=", 0.05),
    "M2": (">=", 0.45),
    "M3": (">=", 0.92),
}
INSUFFICIENT = "insufficient sample"
HASH_RE = re.compile(r"^[0-9a-f]{64}$")
STATUSES = ("CONFIRMED", "UNCONFIRMED")
TS_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?"
    r"(Z|[+-]\d{2}(?::?\d{2})?)?$"
)
REQUIRED_COLUMNS = frozenset({"ts", "event_type", "token_hash", "outcome", "request_id"})


class InputError(Exception):
    """Bad or missing input; main() maps it to exit code 2."""


class Call(NamedTuple):
    ts: dt.datetime
    request_id: str
    token_hash: str
    outcome: str


class KeyInfo(NamedTuple):
    first_day: dt.date
    first_class: str  # "ok" | "auth" | "other"
    ok_days: tuple


def parse_ts(raw: str) -> dt.datetime:
    m = TS_RE.match(raw.strip())
    if not m:
        raise InputError(f"unparseable ts {raw!r}")
    y, mo, d, h, mi, s, frac, tz = m.groups()
    micro = int((frac or "0").ljust(6, "0")[:6])
    t = dt.datetime(int(y), int(mo), int(d), int(h), int(mi), int(s), micro)
    if tz in (None, "Z"):
        offset = dt.timedelta(0)
    else:
        sign = -1 if tz[0] == "-" else 1
        digits = tz[1:].replace(":", "")
        offset = sign * dt.timedelta(hours=int(digits[:2]), minutes=int(digits[2:4] or 0))
    return (t - offset).replace(tzinfo=dt.timezone.utc)


def parse_day(raw: str) -> dt.date:
    try:
        return dt.date.fromisoformat(raw)
    except ValueError as e:
        raise InputError(f"bad date {raw!r}: {e}") from None


def load_internal(path: str, include_unconfirmed: bool = False):
    """Tab-separated: hash, purpose, evidence, status (CONFIRMED|UNCONFIRMED). '#' lines are comments.
    A file without a status column is read as all CONFIRMED. Returns (applied hashes, row counts)."""
    if not os.path.isfile(path):
        raise InputError(f"internal list not found: {path}")
    status_by_hash = {}
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            cols = [c.strip() for c in line.rstrip("\n").split("\t")]
            h = cols[0].lower()
            if not HASH_RE.match(h):
                raise InputError(f"{path}:{n}: first column must be a 64-hex token_hash")
            status = cols[3].upper() if len(cols) >= 4 and cols[3] else "CONFIRMED"
            if status not in STATUSES:
                raise InputError(f"{path}:{n}: status must be one of {STATUSES}")
            status_by_hash[h] = status
    applied = frozenset(h for h, s in status_by_hash.items() if s == "CONFIRMED" or include_unconfirmed)
    counts = {s.lower(): sum(1 for v in status_by_hash.values() if v == s) for s in STATUSES}
    return applied, counts


def load_calls(exports_dir: str, as_of: dt.date):
    files = sorted(glob.glob(os.path.join(exports_dir, "mcp-events-*.csv")))
    if not files:
        raise InputError(f"no mcp-events-*.csv files in {exports_dir}")
    calls = []
    stats = {"export_files": len(files), "first_file": os.path.basename(files[0]),
             "last_file": os.path.basename(files[-1]), "tool_call_rows_read": 0,
             "tool_call_rows_on_or_after_as_of": 0}
    for path in files:
        with open(path, newline="", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            missing = REQUIRED_COLUMNS - set(reader.fieldnames or ())
            if missing:
                raise InputError(f"{path}: missing columns {sorted(missing)}")
            for row in reader:
                if row["event_type"] != "tool_call":
                    continue
                ts = parse_ts(row["ts"])
                if ts.date() >= as_of:
                    stats["tool_call_rows_on_or_after_as_of"] += 1
                    continue
                stats["tool_call_rows_read"] += 1
                calls.append(Call(ts, row["request_id"] or "", (row["token_hash"] or "").strip().lower(),
                                  (row["outcome"] or "").strip()))
    return calls, stats


def classify(outcome: str) -> str:
    if outcome == SUCCESS:
        return "ok"
    if outcome in AUTH_FAILURES:
        return "auth"
    return "other"


def build_keys(calls, internal):
    by_key = {}
    for c in calls:
        if c.token_hash and c.token_hash not in internal:
            by_key.setdefault(c.token_hash, []).append(c)
    keys = {}
    for h, cs in by_key.items():
        cs.sort(key=lambda c: (c.ts, c.request_id, c.outcome))
        keys[h] = KeyInfo(
            first_day=cs[0].ts.date(),
            first_class=classify(cs[0].outcome),
            ok_days=tuple(sorted({c.ts.date() for c in cs if c.outcome == SUCCESS})),
        )
    return keys


def rate(num: int, den: int):
    return round(num / den, 4) if den else None


def judge(metric: str, value, sample_ok: bool) -> str:
    if not sample_ok or value is None:
        return INSUFFICIENT
    op, target = TARGETS[metric]
    met = value >= target if op == ">=" else value <= target
    return "met" if met else "not met"


def first_call_block(keys, lo: dt.date, hi: dt.date) -> dict:
    cohort = [k for k in keys.values() if lo <= k.first_day <= hi]
    n_ok = sum(1 for k in cohort if k.first_class == "ok")
    n_auth = sum(1 for k in cohort if k.first_class == "auth")
    n_other = len(cohort) - n_ok - n_auth
    return {"first_day_from": lo.isoformat(), "first_day_to": hi.isoformat(), "new_keys": len(cohort),
            "first_call_ok": n_ok, "first_call_auth_failure": n_auth, "first_call_other_failure": n_other,
            "M1": rate(n_ok, len(cohort)), "M1a": rate(n_auth, len(cohort)), "M1b": rate(n_other, len(cohort))}


def monday(d: dt.date) -> dt.date:
    return d - dt.timedelta(days=d.weekday())


def weekly_m1(keys, baseline_start: dt.date, as_of: dt.date) -> list:
    last_week_end = as_of - dt.timedelta(days=as_of.weekday() + 1)  # last Sunday before as_of
    if not keys:
        return []
    earliest = monday(min(k.first_day for k in keys.values()))
    weeks = []
    start = monday(baseline_start)
    while start + dt.timedelta(days=6) <= last_week_end:
        end = start + dt.timedelta(days=6)
        pooled_from = start
        block = first_call_block(keys, pooled_from, end)
        while block["new_keys"] < M1_POOL_MIN_KEYS and pooled_from > earliest:
            pooled_from -= dt.timedelta(days=7)
            block = first_call_block(keys, pooled_from, end)
        block.update({"week_start": start.isoformat(), "week_end": end.isoformat(),
                      "pooled": pooled_from != start,
                      "sample": "ok" if block["new_keys"] >= M1_POOL_MIN_KEYS else INSUFFICIENT})
        weeks.append(block)
        start += dt.timedelta(days=7)
    return weeks


def m1_target_check(weeks: list) -> dict:
    last_two = weeks[-2:]
    out = {"weeks_judged": [w["week_start"] for w in last_two], "rule": "2 consecutive complete weeks"}
    for metric in ("M1", "M1a", "M1b"):
        verdicts = [judge(metric, w[metric], w["sample"] == "ok") for w in last_two]
        if len(last_two) < 2 or INSUFFICIENT in verdicts:
            out[metric] = INSUFFICIENT
        else:
            out[metric] = "met" if all(v == "met" for v in verdicts) else "not met"
    return out


def m2_block(keys, lo: dt.date, hi: dt.date, min_keys) -> dict:
    cohort = [k for k in keys.values() if lo <= k.first_day <= hi]
    first, last = M2_RETURN_DAYS
    returned = sum(1 for k in cohort if any(first <= (d - k.first_day).days <= last for d in k.ok_days))
    value = rate(returned, len(cohort))
    out = {"first_day_from": lo.isoformat(), "first_day_to": hi.isoformat(),
           "eligible_new_keys": len(cohort), "returned_with_success": returned, "M2": value}
    if min_keys is not None:
        out["min_keys"] = min_keys
        out["status"] = judge("M2", value, len(cohort) >= min_keys)
    return out


def m3_block(calls, internal, as_of: dt.date) -> dict:
    lo = as_of - dt.timedelta(days=M3_WINDOW_DAYS)
    window = [c for c in calls if c.token_hash and c.token_hash not in internal
              and lo <= c.ts.date() < as_of and c.outcome not in AUTH_FAILURES]
    n_ok = sum(1 for c in window if c.outcome == SUCCESS)
    value = rate(n_ok, len(window))
    return {"day_from": lo.isoformat(), "day_to": (as_of - dt.timedelta(days=1)).isoformat(),
            "calls": len(window), "ok_calls": n_ok, "keys": len({c.token_hash for c in window}),
            "M3": value, "min_calls": M3_MIN_CALLS, "status": judge("M3", value, len(window) >= M3_MIN_CALLS)}


def compute(exports_dir: str, internal_path: str, as_of: dt.date,
            baseline_start: dt.date, include_unconfirmed: bool = False) -> dict:
    internal, list_counts = load_internal(internal_path, include_unconfirmed)
    calls, stats = load_calls(exports_dir, as_of)
    keys = build_keys(calls, internal)
    seen = {c.token_hash for c in calls if c.token_hash}
    stats.update({"keyless_tool_call_rows": sum(1 for c in calls if not c.token_hash),
                  "internal_list_rows": list_counts,
                  "internal_hashes_applied": len(internal),
                  "internal_hashes_seen_in_data": len(internal & seen),
                  "external_keys_all_history": len(keys),
                  "include_unconfirmed": include_unconfirmed})
    last_day = as_of - dt.timedelta(days=1)
    m2_hi = as_of - dt.timedelta(days=M2_ELIGIBLE_AFTER_DAYS)
    weeks = weekly_m1(keys, baseline_start, as_of)
    return {
        "as_of": as_of.isoformat(),
        "baseline_start": baseline_start.isoformat(),
        "definitions": "owner-approved 2026-12-21; terms and M1-M3 restated in the module docstring of scripts/metrics/first_call_metrics.py",
        "inputs": stats,
        "targets": {k: f"{op} {t}" for k, (op, t) in TARGETS.items()},
        "M1_window": first_call_block(keys, baseline_start, last_day),
        "M1_weekly": weeks,
        "M1_target_check": m1_target_check(weeks),
        "M2_window": m2_block(keys, baseline_start, m2_hi, None),
        "M2_rolling_4w": m2_block(keys, m2_hi - dt.timedelta(days=M2_ROLLING_DAYS - 1), m2_hi, M2_MIN_KEYS),
        "M3_rolling_28d": m3_block(calls, internal, as_of),
    }


def pct(v) -> str:
    return "n/a" if v is None else f"{v * 100:.1f}%"


def render_text(r: dict) -> str:
    w, m2w, m2r, m3 = r["M1_window"], r["M2_window"], r["M2_rolling_4w"], r["M3_rolling_28d"]
    lines = [
        f"as_of {r['as_of']} (exclusive)  exports {r['inputs']['first_file']}..{r['inputs']['last_file']}"
        f"  internal hashes applied {r['inputs']['internal_hashes_applied']} (seen {r['inputs']['internal_hashes_seen_in_data']};"
        f" list {r['inputs']['internal_list_rows']['confirmed']} confirmed / {r['inputs']['internal_list_rows']['unconfirmed']} unconfirmed;"
        f" include_unconfirmed={r['inputs']['include_unconfirmed']})",
        f"M1  {pct(w['M1'])} ({w['first_call_ok']}/{w['new_keys']})  M1a {pct(w['M1a'])} ({w['first_call_auth_failure']}/{w['new_keys']})"
        f"  M1b {pct(w['M1b'])} ({w['first_call_other_failure']}/{w['new_keys']})  new keys first seen {w['first_day_from']}..{w['first_day_to']}",
        f"M2  {pct(m2w['M2'])} ({m2w['returned_with_success']}/{m2w['eligible_new_keys']})  first seen {m2w['first_day_from']}..{m2w['first_day_to']}"
        f" | rolling 4w {pct(m2r['M2'])} ({m2r['returned_with_success']}/{m2r['eligible_new_keys']}) {m2r['status']}",
        f"M3  {pct(m3['M3'])} ({m3['ok_calls']}/{m3['calls']}, {m3['keys']} keys)  {m3['day_from']}..{m3['day_to']}  {m3['status']}",
        "weekly M1 (pooled to >= 15 new keys):",
    ]
    for wk in r["M1_weekly"]:
        pool = f" pooled from {wk['first_day_from']}" if wk["pooled"] else ""
        lines.append(f"  {wk['week_start']}..{wk['week_end']}  n={wk['new_keys']:>3}  M1 {pct(wk['M1']):>6}  M1a {pct(wk['M1a']):>6}"
                     f"  M1b {pct(wk['M1b']):>6}  {wk['sample']}{pool}")
    t = r["M1_target_check"]
    lines.append(f"target check ({', '.join(t['weeks_judged'])}): M1 {t['M1']}, M1a {t['M1a']}, M1b {t['M1b']};"
                 f" M2 {m2r['status']}; M3 {m3['status']}")
    return "\n".join(lines) + "\n"


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--exports", required=True, help="directory holding mcp-events-YYYY-MM-DD.csv")
    ap.add_argument("--internal", required=True, help="internal key list (TSV: hash, purpose, evidence, status)")
    ap.add_argument("--as-of", required=True, help="statistics day YYYY-MM-DD (exclusive)")
    ap.add_argument("--baseline-start", default=DEFAULT_BASELINE_START, help="first day of the M1/M2 window")
    ap.add_argument("--include-unconfirmed", action="store_true",
                    help="also exclude UNCONFIRMED (candidate) rows - sensitivity view, not the metric")
    ap.add_argument("--format", choices=("both", "json", "text"), default="both")
    a = ap.parse_args(argv)
    try:
        result = compute(a.exports, a.internal, parse_day(a.as_of), parse_day(a.baseline_start), a.include_unconfirmed)
    except (InputError, OSError, csv.Error) as e:
        print(f"first_call_metrics: {e}", file=sys.stderr)
        return 2
    if a.format in ("both", "json"):
        sys.stdout.write(json.dumps(result, sort_keys=True, indent=2) + "\n")
    if a.format in ("both", "text"):
        sys.stdout.write(render_text(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
