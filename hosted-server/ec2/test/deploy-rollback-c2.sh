#!/usr/bin/env bash
# deploy-rollback-c2.sh — scripted regression test for C2 (2026-10-29 round-2
# incident-fix review): "rollback must never take down an instance that is
# healthy on the target release."
#
# This does NOT reimplement deploy-ec2.sh's logic — it extracts the REAL
# remote script body (the exact text inside deploy-ec2.sh's `<<'REMOTE'`
# heredoc, the thing that actually runs on the box over ssh) and runs it
# unmodified in a local sandbox, with only the ONE Linux-only OS primitive
# (_proc_cwd, which reads /proc and therefore can't run on macOS) swapped
# for a portable equivalent. Every decision — instance_release,
# converge_instance, which instance gets restarted, which gets rolled back —
# is the production code, verbatim. If deploy-ec2.sh's logic ever drifts
# from what this test exercises, that is a real production change, not a
# test-only reimplementation going stale on its own.
#
# Scenario (the exact one the incident-fix review traced):
#   1. Forward deploy (PREV -> NEWREL): instance @3000 restarts and is
#      healthy on NEWREL. Instance @3001 restarts (the process starts) but
#      its health check fails — a "bad release that starts but doesn't
#      serve" shape, not a restart-command failure.
#   2. deploy-ec2.sh's own rollback logic then rolls back ONLY @3001 (to its
#      own prior release, PREV) — @3000 must be left running NEWREL,
#      untouched, the ENTIRE time.
#
# Assertions:
#   - @3000 is restarted/spawned EXACTLY ONCE across the whole run (proves
#     it is never touched again during @3001's failure/rollback).
#   - @3000's recorded cwd (the sandboxed instance_release()) is NEWREL at
#     every point after its one restart — it never reverts.
#   - @3001 ends the run back on PREV and healthy (rollback succeeded for
#     the instance that actually needed it).
#   - The extracted script's own exit code is 1 (a partial failure is still
#     a reported failure, even though the rollback itself succeeded) and
#     its output explicitly names @3001 as rolled back and @3000 as
#     untouched.
#
# Scenario F (section 8, review 2026-11-26) — the mirror case: @3000 fails
# on NEWREL. The deploy must STOP there: @3001 is never restarted and keeps
# serving PREV, only @3000 is rolled back to its own PREV, `current` ends on
# PREV, exit 1, and the operator message names @3000 as failed and @3001 as
# never touched.
#
# Scenario G (section 9, review 2026-11-26 finding 1): the failed instance
# had NO prior release -> `current` must end on its pre-deploy target, not on
# the failed release (G1/G2); with no pre-deploy target it stays and a
# WARNING says so (G3); a real rollback's repoint is never overridden (G4).
# G5/G6: the restore repoint fails (loud) / the rollback repoint fails (guard
# restores); G7: a dangling pre-deploy current is named as such.
#
# Scenario I (section 10, review 2026-11-28 finding 1): the deploy is killed
# (SIGTERM, SIGHUP) after `current` was switched -> the exit cleanup restores
# it (I1), but never over a rollback's repoint (I2) or a finished deploy (I3).
# I4: ssh drop = output pipe cut -> SIGPIPE from the remote's own echo (plus a
# static check of the trap's first statement, bash-version independent);
# I5: killed during the failure block's own repoint -> retried; I6/I7: a
# failing tgz rm neither skips the restore nor fails a finished deploy.
# NOVADA_C2_BASH=/path/to/bash runs the logic with another bash (e.g. 5.2).
#
# Usage: ./deploy-rollback-c2.sh   (exit 0 = PASS; prints a FAIL line and
# exits 1 on the first violated assertion)
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_SCRIPT="$SELF_DIR/../deploy-ec2.sh"
# Sandbox guard (sandbox-guard.sh): refuse to run unless it passes its self-check.
. "$SELF_DIR/sandbox-guard.sh" || { echo "REFUSED: cannot load sandbox-guard.sh" >&2; exit 1; }
sandbox_guard_selfcheck || { echo "REFUSED: sandbox guard self-check failed -- not running" >&2; exit 1; }

# deploy-ec2.sh's extracted logic uses `declare -A` (bash 4+ — the real box
# runs bash 5.2.21, confirmed in ops-review.md). macOS ships bash 3.2 as
# /bin/bash for licensing reasons; prefer a newer bash if one is on PATH
# (e.g. Homebrew's) purely so this test can run on a macOS dev machine too —
# production never needs this, since the real box's own `bash` is already
# modern enough.
RUNNER_BASH="bash"
# NOVADA_C2_BASH=/path/to/bash: run the extracted logic with that bash instead
# (e.g. the production version, 5.2.21) -- signal/trap behaviour differs
# between bash versions (scenario I4).
for candidate in ${NOVADA_C2_BASH:-} /opt/homebrew/bin/bash /usr/local/bin/bash bash; do
  if command -v "$candidate" >/dev/null 2>&1; then
    ver="$("$candidate" -c 'echo "${BASH_VERSINFO[0]}"' 2>/dev/null || echo 0)"
    if [ "${ver:-0}" -ge 4 ] 2>/dev/null; then
      RUNNER_BASH="$(command -v "$candidate")"
      break
    fi
  fi
done
echo "using $RUNNER_BASH ($("$RUNNER_BASH" -c 'echo "$BASH_VERSION"')) to run the extracted logic" >&2

SANDBOX="$(make_sandbox novada-c2-test)" || exit 1   # portable (BSD+GNU), guarded
trap 'safe_rm_sandbox "$SANDBOX"' EXIT

FAILURES=0
fail() {
  FAILURES=$((FAILURES + 1))
  echo "FAIL: $1" >&2
}
assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [ "$expected" != "$actual" ]; then
    fail "$label: expected [$expected], got [$actual]"
  else
    echo "ok: $label = [$actual]" >&2
  fi
}

# ─── 1. Extract the REAL remote script body from deploy-ec2.sh ─────────────
REMOTE_BODY="$SANDBOX/remote-body.sh"
awk "/^ssh \"\\\$HOST\" REL=\"\\\$REL\" .*bash -s <<'REMOTE'\$/{flag=1; next} /^REMOTE\$/{flag=0} flag" \
  "$DEPLOY_SCRIPT" > "$REMOTE_BODY"
LINES_EXTRACTED=$(wc -l < "$REMOTE_BODY" | tr -d ' ')
if [ "$LINES_EXTRACTED" -lt 50 ]; then
  echo "FAIL: extraction found only $LINES_EXTRACTED lines — deploy-ec2.sh's heredoc markers may have changed; update the awk pattern above" >&2
  exit 1
fi
echo "extracted $LINES_EXTRACTED lines from deploy-ec2.sh's REMOTE heredoc" >&2

# This test only exercises the deploy-DECISION logic (health/instance_release/
# converge_instance/the main converge+rollback+prune flow) — NOT the
# build/tar/npm-install section above it (lines before "INSTANCE_PORTS=" in
# the real script), which needs a real tarball, real npm, and a real `sudo -u
# novada` and has nothing to do with C2. Slice from "INSTANCE_PORTS=" onward
# — still the exact, unmodified production text for everything C2 is about —
# and the test wrapper below sets $R directly (the one variable the build
# section would otherwise have computed) instead of running that section.
LOGIC_ONLY="$SANDBOX/remote-logic-only.sh"
awk '/^INSTANCE_PORTS=/{flag=1} flag' "$REMOTE_BODY" > "$LOGIC_ONLY"
LOGIC_LINES=$(wc -l < "$LOGIC_ONLY" | tr -d ' ')
if [ "$LOGIC_LINES" -lt 20 ]; then
  echo "FAIL: logic slice found only $LOGIC_LINES lines — deploy-ec2.sh's INSTANCE_PORTS= marker may have moved; update the awk pattern above" >&2
  exit 1
fi

# Swap ONLY _proc_cwd (the one Linux-only primitive) for a sandbox-portable
# version that reads a side-channel file the fake systemctl writes at spawn
# time, instead of querying a real /proc. Every other function is untouched.
python3 -I - "$LOGIC_ONLY" <<'PYEOF'
import sys
path = sys.argv[1]
with open(path) as f:
    content = f.read()
old = '_proc_cwd() { readlink -f "/proc/$1/cwd" 2>/dev/null || true; }'
new = '_proc_cwd() { cat "$NOVADA_C2_TEST_STATE/pid-$1.cwd" 2>/dev/null || true; }'
assert old in content, "could not find _proc_cwd to patch — deploy-ec2.sh's implementation changed"
content = content.replace(old, new)
with open(path, "w") as f:
    f.write(content)
PYEOF

# ─── 2. Sandbox: fake root, fake PATH binaries, fake running instances ──────
# readlink -f the sandbox root ONCE, up front, and use that (not the raw
# mktemp path) for every expected-value comparison below: instance_release()
# itself goes through readlink -f (to resolve a real process's /proc/*/cwd),
# and on macOS /var is itself a symlink to /private/var — comparing a
# never-resolved path against an always-resolved one would spuriously fail
# every assertion despite both sides naming the identical file.
SANDBOX="$(cd "$SANDBOX" && pwd -P)"   # make_sandbox already resolved it; kept as a no-op
sandbox_ok "$SANDBOX" || { echo "REFUSED: sandbox '$SANDBOX' failed the guard" >&2; exit 1; }
ROOT="$SANDBOX/opt/novada-mcp"
STATE="$SANDBOX/state"
BIN="$SANDBOX/bin"
mkdir -p "$ROOT/releases/PREV" "$ROOT/releases/NEWREL" "$STATE" "$BIN"
echo "prevrel" > "$ROOT/releases/PREV/RELEASE"
echo "newrel" > "$ROOT/releases/NEWREL/RELEASE"
ln -sfn "$ROOT/releases/PREV" "$ROOT/current"

export NOVADA_MCP_ROOT="$ROOT"
export NOVADA_C2_TEST_STATE="$STATE"
export NOVADA_MCP_HEALTH_POLL_S=2   # real production default is 30; shortened so a failing health check doesn't cost 30s here

# fake sudo: just exec the real command (we're not actually root in the sandbox)
cat > "$BIN/sudo" <<'EOF'
#!/usr/bin/env bash
exec "$@"
EOF

# fake systemctl: understands exactly the three subcommands deploy-ec2.sh
# uses (show -p MainPID --value, restart, reset-failed) against
# novada-mcp@<port> units. "Restarting" means: stop whatever PID was
# recorded for that port, spawn a new background `sleep` process with its
# cwd set to wherever $NOVADA_MCP_ROOT/current resolves to AT THAT MOMENT
# (mirroring systemd's WorkingDirectory=current behavior), and record that
# resolved dir in a side-channel file keyed by the NEW pid (read back by the
# patched _proc_cwd above).
cat > "$BIN/systemctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
STATE="$NOVADA_C2_TEST_STATE"
cmd="$1"; shift
case "$cmd" in
  show)
    unit="$1"
    port="${unit#novada-mcp@}"; port="${port%.service}"
    pidfile="$STATE/port-${port}.pid"
    if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
      cat "$pidfile"
    else
      echo 0
    fi
    ;;
  restart)
    unit="$1"
    port="${unit#novada-mcp@}"; port="${port%.service}"
    pidfile="$STATE/port-${port}.pid"
    countfile="$STATE/restart-count-${port}"
    old=0; [ -f "$countfile" ] && old="$(cat "$countfile")"
    echo $((old + 1)) > "$countfile"
    if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
      kill "$(cat "$pidfile")" 2>/dev/null || true
      wait "$(cat "$pidfile")" 2>/dev/null || true
    fi
    target_dir="$(readlink -f "$NOVADA_MCP_ROOT/current")"
    ( exec sleep 600 ) &
    newpid=$!
    disown "$newpid" 2>/dev/null || true
    echo "$newpid" > "$pidfile"
    echo "$target_dir" > "$STATE/pid-${newpid}.cwd"
    exit 0
    ;;
  reset-failed)
    exit 0
    ;;
  *)
    echo "fake systemctl: unhandled subcommand: $cmd $*" >&2
    exit 1
    ;;
esac
EOF

# fake curl: only understands the one form deploy-ec2.sh issues
# (-fsS -m 3 http://127.0.0.1:<port>/health/ready). Health is modeled on the
# (port, actually-running-release) PAIR — via the same pid/cwd side-channel
# the fake systemctl writes, not a bare port-keyed flag — so the SAME port
# can legitimately be healthy on PREV and unhealthy on NEWREL (what makes a
# real rollback meaningful) while still only failing on the ONE instance the
# scenario targets (a real bad release doesn't always reproduce identically
# on every instance). $STATE/health-fail-<port>-<release-key> (if present)
# marks that exact (port, release) pair as unhealthy.
cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
STATE="$NOVADA_C2_TEST_STATE"
url=""
for a in "$@"; do
  case "$a" in http://*) url="$a" ;; esac
done
echo "$url" >> "$STATE/curl-urls"
port="$(echo "$url" | sed -E 's#^http://127\.0\.0\.1:([0-9]+)/health/ready$#\1#')"
pidfile="$STATE/port-${port}.pid"
if [ -f "$pidfile" ]; then
  pid="$(cat "$pidfile")"
  release="$(cat "$STATE/pid-${pid}.cwd" 2>/dev/null || true)"
  marker="$STATE/health-fail-${port}-$(echo "$release" | tr '/' '_')"
  if [ -n "$release" ] && [ -f "$marker" ]; then
    exit 22   # curl's own code for an HTTP failure status
  fi
fi
exit 0
EOF

# fake mv: `set_current()` in deploy-ec2.sh uses GNU coreutils' `mv -T`
# (treat the target as a plain file/symlink to be REPLACED, never traversed
# into, even if it resolves to a directory — the production box is
# Ubuntu/GNU coreutils, where `-T` does exactly this). macOS's BSD `mv` has
# no `-T` flag AND, without it, silently does the wrong thing here: `current`
# is a symlink to a directory, so a plain `mv current.new current` moves
# current.new INSIDE that directory instead of replacing the `current`
# symlink — verified empirically (a bare "strip -T and delegate" shim was
# tried first and silently broke every set_current() call in this test).
# This wrapper reproduces `-T`'s actual guarantee for the one (src dst) form
# this script ever uses: remove `dst` first (whatever it is) so the
# subsequent move can only ever be a plain rename, never a move-into.
# Local-test-only shim — the real box needs no such thing.
cat > "$BIN/mv" <<'EOF'
#!/usr/bin/env bash
args=()
for a in "$@"; do [ "$a" = "-T" ] || args+=("$a"); done
if [ "${#args[@]}" -eq 2 ]; then
  dst="${args[1]}"
  if [ -e "$dst" ] || [ -L "$dst" ]; then rm -f "$dst"; fi
fi
exec /bin/mv "${args[@]}"
EOF

# fake journalctl: only ever called as a best-effort diagnostic
# (`... || true` at the call site) on the failure path; a no-op is
# sufficient and keeps test output free of an irrelevant "not found" line.
cat > "$BIN/journalctl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF

chmod +x "$BIN"/sudo "$BIN"/systemctl "$BIN"/curl "$BIN"/mv "$BIN"/journalctl

# ─── 3. Simulate initial state: both instances already running PREV ────────
for port in 3000 3001; do
  ( exec sleep 600 ) &
  pid=$!
  disown "$pid" 2>/dev/null || true
  echo "$pid" > "$STATE/port-${port}.pid"
  echo "$ROOT/releases/PREV" > "$STATE/pid-${pid}.cwd"
done

# ─── 4. The scenario: @3001 specifically fails its health check while
# running NEWREL (this round's actual incident shape: "a bad release caught
# on the second-iterated instance") — @3000 running the SAME NEWREL stays
# healthy (a real bad release doesn't always reproduce identically on every
# instance), and @3001 is healthy again once rolled back to PREV — this is
# what makes the ROLLBACK (not just the forward attempt) actually succeed,
# matching a real "revert to the last-known-good build."
NEWREL_MARKER_KEY="$(echo "$ROOT/releases/NEWREL" | tr '/' '_')"
touch "$STATE/health-fail-3001-${NEWREL_MARKER_KEY}"

# ─── 5. Run the extracted logic ────────────────────────────────────────────
# The real script computes R="$NOVADA_MCP_ROOT/releases/$REL" in the
# (skipped, build-only) section above INSTANCE_PORTS=. Set it directly here
# to our pre-made NEWREL — this is the one variable the build section would
# otherwise have produced; nothing about the DECISION logic below it changes.
RUNNER="$SANDBOX/runner.sh"
{
  echo "set -euo pipefail"
  echo "R=\"$ROOT/releases/NEWREL\""
  cat "$LOGIC_ONLY"
} > "$RUNNER"

OUTPUT="$SANDBOX/output.log"
PATH="$BIN:$PATH" "$RUNNER_BASH" "$RUNNER" >"$OUTPUT" 2>&1
EXIT_CODE=$?
echo "--- extracted script output ---" >&2
cat "$OUTPUT" >&2
echo "--- end output (exit code $EXIT_CODE) ---" >&2

# ─── 6. Assertions ──────────────────────────────────────────────────────────
assert_eq "overall exit code (partial failure is still a reported failure)" "1" "$EXIT_CODE"

PID_3000_AFTER="$(cat "$STATE/port-3000.pid")"

# The definitive "never touched again" proof: the fake systemctl increments
# restart-count-<port> on EVERY restart call for that port, across the ENTIRE
# run (forward converge AND the rollback phase both use the same
# systemctl/converge_instance machinery). If @3000 were restarted a second
# time for any reason during @3001's failure/rollback, this would be 2, not
# 1 — a PID-equality check alone would NOT prove this (a second restart
# could coincidentally reuse the same PID), so the count is the real
# assertion, not a redundant extra one.
RESTART_COUNT_3000="$(cat "$STATE/restart-count-3000" 2>/dev/null || echo 0)"
assert_eq "@3000 restart count (exactly one: the initial forward converge, never touched again)" "1" "$RESTART_COUNT_3000"

RESTART_COUNT_3001="$(cat "$STATE/restart-count-3001" 2>/dev/null || echo 0)"
assert_eq "@3001 restart count (forward attempt + rollback attempt)" "2" "$RESTART_COUNT_3001"

CWD_3000_AFTER="$(cat "$STATE/pid-${PID_3000_AFTER}.cwd")"
assert_eq "@3000 still running NEWREL (never reverted)" "$ROOT/releases/NEWREL" "$CWD_3000_AFTER"

PID_3001_AFTER="$(cat "$STATE/port-3001.pid")"
CWD_3001_AFTER="$(cat "$STATE/pid-${PID_3001_AFTER}.cwd")"
assert_eq "@3001 rolled back to PREV" "$ROOT/releases/PREV" "$CWD_3001_AFTER"

if ! grep -q "novada-mcp@3001" "$OUTPUT" || ! grep -qi "rolled back\|ROLLBACK OK" "$OUTPUT"; then
  fail "output does not clearly report @3001 as the rolled-back instance"
fi
if grep -qi "RESTART FAILED for novada-mcp@3000\|HEALTH CHECK FAILED for novada-mcp@3000" "$OUTPUT"; then
  fail "@3000 must never appear as failed/restarted in the output — it was never touched"
fi

# ─── 6b. Settle between instances (2026-11-26) ─────────────────────────────
# Forward pass: @3000 restarted OK → exactly ONE settle → @3001 (fails) →
# rollback with NO settle.
SETTLES="$(grep -c "settling .* before the next instance" "$OUTPUT" || true)"
assert_eq "settle count in the forward+rollback run" "1" "$SETTLES"
L_OK3000="$(grep -n "novada-mcp@3000 OK, serving" "$OUTPUT" | head -1 | cut -d: -f1)"
L_SETTLE="$(grep -n "settling .* before the next instance" "$OUTPUT" | head -1 | cut -d: -f1)"
L_ROLL="$(grep -niE "rolling back|rolled back|ROLLBACK" "$OUTPUT" | head -1 | cut -d: -f1)"
if [ -n "$L_OK3000" ] && [ -n "$L_SETTLE" ] && [ "$L_SETTLE" -gt "$L_OK3000" ] && { [ -z "$L_ROLL" ] || [ "$L_SETTLE" -lt "$L_ROLL" ]; }; then
  echo "ok: the settle sits after @3000 converged and before any rollback" >&2
else
  fail "settle position wrong (ok3000=$L_OK3000 settle=$L_SETTLE rollback=$L_ROLL)"
fi

# ─── 7. Health-gate path: default, forwarded override, allowlist ───────────
# Default run above must have gated on the KV-aware readiness path only.
if grep -qv '/health/ready$' "$STATE/curl-urls"; then
  fail "default deploy gated on a path other than /health/ready: $(sort -u "$STATE/curl-urls" | tr '\n' ' ')"
else
  echo "ok: default health gate = /health/ready" >&2
fi
# Both scripts must forward the VALIDATED value on the ssh line (ssh does not
# forward local env) — a static guard against the 57e55fa regression.
for s in "$DEPLOY_SCRIPT" "$(dirname "$DEPLOY_SCRIPT")/restart-rolling.sh"; do
  if grep -qE '^ssh "\$HOST" .*NOVADA_MCP_HEALTH_PATH="\$HEALTH_PATH" bash -s <<' "$s"; then
    echo "ok: $(basename "$s") forwards NOVADA_MCP_HEALTH_PATH to the remote shell" >&2
  else
    fail "$(basename "$s") does not forward NOVADA_MCP_HEALTH_PATH on its ssh line"
  fi
done
# Behaviour: the remote logic with the override set (what the ssh env prefix
# provides) gates on /health, and a fresh healthy run converges cleanly.
: > "$STATE/curl-urls"
NOVADA_MCP_HEALTH_PATH=/health PATH="$BIN:$PATH" "$RUNNER_BASH" "$RUNNER" >"$SANDBOX/output-override.log" 2>&1 || true
if [ -s "$STATE/curl-urls" ] && ! grep -qv '/health$' "$STATE/curl-urls"; then
  echo "ok: override run gated on /health only" >&2
else
  fail "override run did not gate on /health: $(sort -u "$STATE/curl-urls" | tr '\n' ' ')"
fi
# This second run finds @3000 already on the target release (skip, no restart)
# → the following instance must NOT be preceded by a settle.
if grep -q "novada-mcp@3000 already running" "$SANDBOX/output-override.log" && ! grep -q "settling" "$SANDBOX/output-override.log"; then
  echo "ok: an instance that was skipped (already on target) is not followed by a settle" >&2
else
  fail "skip → settle check: $(grep -E 'already running|settling|OK, serving' "$SANDBOX/output-override.log" | tr '\n' '|')"
fi
# Allowlist: an invalid value is refused locally before any ssh/scp happens.
cat > "$BIN/ssh" <<EOF2
#!/usr/bin/env bash
touch "$STATE/ssh-called"; exit 0
EOF2
cp "$BIN/ssh" "$BIN/scp"; chmod +x "$BIN/ssh" "$BIN/scp"
for s in "$DEPLOY_SCRIPT" "$(dirname "$DEPLOY_SCRIPT")/restart-rolling.sh"; do
  rm -f "$STATE/ssh-called"
  set +e
  NOVADA_MCP_HEALTH_PATH='/x;id' PATH="$BIN:$PATH" "$RUNNER_BASH" "$s" testhost >"$SANDBOX/output-bad.log" 2>&1
  rc=$?
  set -e
  if [ "$rc" = 1 ] && grep -q "REFUSED: NOVADA_MCP_HEALTH_PATH" "$SANDBOX/output-bad.log" && [ ! -e "$STATE/ssh-called" ]; then
    echo "ok: $(basename "$s") refuses an invalid NOVADA_MCP_HEALTH_PATH before ssh/scp" >&2
  else
    fail "$(basename "$s") invalid override: rc=$rc ssh-called=$([ -e "$STATE/ssh-called" ] && echo yes || echo no)"
  fi
done

for s in "$DEPLOY_SCRIPT" "$(dirname "$DEPLOY_SCRIPT")/restart-rolling.sh"; do
  for bad in '5;id' '$(id)' '12 X=1' '61' '+5'; do
    rm -f "$STATE/ssh-called"
    set +e
    NOVADA_MCP_ROLL_SETTLE_S="$bad" PATH="$BIN:$PATH" "$RUNNER_BASH" "$s" testhost >"$SANDBOX/output-bad-settle.log" 2>&1
    rc=$?
    set -e
    if [ "$rc" = 1 ] && grep -q "REFUSED: NOVADA_MCP_ROLL_SETTLE_S" "$SANDBOX/output-bad-settle.log" && [ ! -e "$STATE/ssh-called" ]; then
      echo "ok: $(basename "$s") refuses NOVADA_MCP_ROLL_SETTLE_S='$bad' before ssh/scp" >&2
    else
      fail "$(basename "$s") NOVADA_MCP_ROLL_SETTLE_S='$bad': rc=$rc ssh-called=$([ -e "$STATE/ssh-called" ] && echo yes || echo no)"
    fi
  done
  if grep -qE '^ssh "\$HOST" .*NOVADA_MCP_ROLL_SETTLE_S="\$ROLL_SETTLE_S" .*bash -s <<' "$s"; then
    echo "ok: $(basename "$s") forwards the validated NOVADA_MCP_ROLL_SETTLE_S on its ssh line" >&2
  else
    fail "$(basename "$s") does not forward NOVADA_MCP_ROLL_SETTLE_S on its ssh line"
  fi
done

# ─── 8. Scenario F (review 2026-11-26): the FIRST instance fails ───────────
# A release that fails on @3000 must NOT then be put on @3001 as well (that
# takes BOTH instances off the old release until the rollback restores them).
# Expected: the deploy stops at @3000, rolls back ONLY @3000 to its own prior
# release, @3001 is never restarted and keeps serving PREV, exit 1, and the
# operator message names @3000 as failed and @3001 as untouched.
set +e   # section 7 leaves errexit on; this harness checks exit codes itself
echo "--- scenario F: first instance (@3000) fails on NEWREL ---" >&2
for port in 3000 3001; do   # reset: both instances back on PREV, fresh state
  [ -f "$STATE/port-${port}.pid" ] && kill "$(cat "$STATE/port-${port}.pid")" 2>/dev/null
done
rm -f "$STATE"/port-*.pid "$STATE"/pid-*.cwd "$STATE"/restart-count-* "$STATE"/health-fail-* "$STATE/curl-urls"
ln -sfn "$ROOT/releases/PREV" "$ROOT/current"
for port in 3000 3001; do
  ( exec sleep 600 ) &
  pid=$!
  disown "$pid" 2>/dev/null || true
  echo "$pid" > "$STATE/port-${port}.pid"
  echo "$ROOT/releases/PREV" > "$STATE/pid-${pid}.cwd"
done
PID_3001_BEFORE="$(cat "$STATE/port-3001.pid")"
touch "$STATE/health-fail-3000-${NEWREL_MARKER_KEY}"

OUT_F="$SANDBOX/output-first-fail.log"
PATH="$BIN:$PATH" "$RUNNER_BASH" "$RUNNER" >"$OUT_F" 2>&1
RC_F=$?
cat "$OUT_F" >&2
echo "--- end scenario F output (exit code $RC_F) ---" >&2

assert_eq "[F] exit code (stopped deploy is a reported failure)" "1" "$RC_F"
assert_eq "[F] @3001 restart count (never touched)" "0" "$(cat "$STATE/restart-count-3001" 2>/dev/null || echo 0)"
PID_3001_F="$(cat "$STATE/port-3001.pid")"
assert_eq "[F] @3001 is the same process as before the deploy" "$PID_3001_BEFORE" "$PID_3001_F"
assert_eq "[F] @3001 still serving PREV" "$ROOT/releases/PREV" "$(cat "$STATE/pid-${PID_3001_F}.cwd" 2>/dev/null)"
assert_eq "[F] @3000 restart count (forward attempt + rollback)" "2" "$(cat "$STATE/restart-count-3000" 2>/dev/null || echo 0)"
PID_3000_F="$(cat "$STATE/port-3000.pid")"
assert_eq "[F] @3000 rolled back to its own PREV" "$ROOT/releases/PREV" "$(cat "$STATE/pid-${PID_3000_F}.cwd" 2>/dev/null)"
assert_eq "[F] current symlink back on PREV" "$ROOT/releases/PREV" "$(readlink "$ROOT/current")"
if grep -q "ROLLBACK OK for novada-mcp@3000" "$OUT_F"; then
  echo "ok: [F] output reports @3000 rolled back OK" >&2
else
  fail "[F] output does not report ROLLBACK OK for novada-mcp@3000"
fi
F_MSG1="DEPLOY FAILED on novada-mcp@3000 -- deploy stopped at this instance; rolling back ONLY novada-mcp@3000 to its own prior release"
F_MSG2="  already on $ROOT/releases/NEWREL before the failure (kept there, not rolled back): none"
F_MSG3="  never touched by this deploy (still serving their previous release): novada-mcp@3001"
for m in "$F_MSG1" "$F_MSG2" "$F_MSG3"; do
  if grep -qxF "$m" "$OUT_F"; then
    echo "ok: [F] operator message line present: [$m]" >&2
  else
    fail "[F] operator message line missing: [$m]"
  fi
done
if grep -q "settling" "$OUT_F" || grep -q "^DEPLOYED" "$OUT_F"; then
  fail "[F] a stopped deploy must neither settle nor report DEPLOYED"
else
  echo "ok: [F] no settle and no DEPLOYED line" >&2
fi
# The C2 run (section 5) names the already-converged instance in the same message.
if grep -qxF "  already on $ROOT/releases/NEWREL before the failure (kept there, not rolled back): novada-mcp@3000" "$OUTPUT" \
   && grep -qxF "  never touched by this deploy (still serving their previous release): none" "$OUTPUT"; then
  echo "ok: C2 run's failure message lists @3000 as kept on NEWREL and nothing untouched" >&2
else
  fail "C2 run's failure message does not list @3000 as kept on NEWREL / untouched=none"
fi

# ─── 9. Scenario G (review 2026-11-26 finding 1): the failed instance had NO
# prior release of its own ─────────────────────────────────────────────────
# Nothing to roll that instance back to -- but `current` must not be left on
# the release that just failed (the next restart of ANY instance, e.g. a
# crash-restart of the untouched one, would start it). Rule: on a failed
# deploy, `current` ends on its pre-deploy target unless a rollback already
# repointed it; if there was no pre-deploy target, it is left as is and the
# operator is told.
mkdir -p "$ROOT/releases/OLD"
echo "oldrel" > "$ROOT/releases/OLD/RELEASE"
# reset_g <current target|""> <@3000 release|""> <@3001 release|""> <failing port>
# "" for an instance = not running before the deploy (no prior release).
reset_g() {
  local cur="$1" r3000="$2" r3001="$3" failport="$4" port rel pid
  for port in 3000 3001; do
    [ -f "$STATE/port-${port}.pid" ] && kill "$(cat "$STATE/port-${port}.pid")" 2>/dev/null
  done
  rm -f "$STATE"/port-*.pid "$STATE"/pid-*.cwd "$STATE"/restart-count-* "$STATE"/health-fail-* "$STATE/curl-urls"
  rm -f "$ROOT/current"
  [ -n "$cur" ] && ln -sfn "$ROOT/releases/$cur" "$ROOT/current"
  for port in 3000 3001; do
    if [ "$port" = 3000 ]; then rel="$r3000"; else rel="$r3001"; fi
    [ -n "$rel" ] || continue
    ( exec sleep 600 ) &
    pid=$!
    disown "$pid" 2>/dev/null || true
    echo "$pid" > "$STATE/port-${port}.pid"
    echo "$ROOT/releases/$rel" > "$STATE/pid-${pid}.cwd"
  done
  touch "$STATE/health-fail-${failport}-${NEWREL_MARKER_KEY}"
}
run_g() {   # $1 = label; sets OUT_G and RC_G
  OUT_G="$SANDBOX/output-$1.log"
  PATH="$BIN:$PATH" "$RUNNER_BASH" "$RUNNER" >"$OUT_G" 2>&1
  RC_G=$?
  cat "$OUT_G" >&2
  echo "--- end scenario $1 output (exit code $RC_G) ---" >&2
}
port_release() { local p; p="$(cat "$STATE/port-$1.pid" 2>/dev/null)"; cat "$STATE/pid-${p}.cwd" 2>/dev/null; }
restarts() { cat "$STATE/restart-count-$1" 2>/dev/null || echo 0; }

# G1: @3000 never ran (no prior release), @3001 on PREV, current -> PREV; @3000 fails on NEWREL.
echo "--- scenario G1: first instance (@3000, no prior release) fails on NEWREL ---" >&2
reset_g PREV "" PREV 3000
PID_3001_G1="$(cat "$STATE/port-3001.pid")"
run_g G1
assert_eq "[G1] exit code" "1" "$RC_G"
assert_eq "[G1] current back on its pre-deploy target PREV (not the failed NEWREL)" "$ROOT/releases/PREV" "$(readlink "$ROOT/current")"
assert_eq "[G1] @3001 restart count (never touched)" "0" "$(restarts 3001)"
assert_eq "[G1] @3001 same process, still on PREV" "$PID_3001_G1 $ROOT/releases/PREV" "$(cat "$STATE/port-3001.pid") $(port_release 3001)"
assert_eq "[G1] @3000 restart count (forward attempt only; nothing to roll back to)" "1" "$(restarts 3000)"
for m in "novada-mcp@3000: no known prior release recorded (first deploy to this instance?) -- cannot auto-rollback, manual intervention required" \
         "current was left on the failed release $ROOT/releases/NEWREL -- repointed to its pre-deploy target $ROOT/releases/PREV"; do
  if grep -qxF "$m" "$OUT_G"; then echo "ok: [G1] line present: [$m]" >&2; else fail "[G1] line missing: [$m]"; fi
done

# G2 (mirror order): @3000 on PREV converges to NEWREL; @3001 never ran and fails on NEWREL.
echo "--- scenario G2: second instance (@3001, no prior release) fails on NEWREL ---" >&2
reset_g PREV PREV "" 3001
run_g G2
assert_eq "[G2] exit code" "1" "$RC_G"
assert_eq "[G2] current back on its pre-deploy target PREV" "$ROOT/releases/PREV" "$(readlink "$ROOT/current")"
assert_eq "[G2] @3000 restart count (converged once, never touched again)" "1" "$(restarts 3000)"
assert_eq "[G2] @3000 kept on NEWREL (healthy there)" "$ROOT/releases/NEWREL" "$(port_release 3000)"
assert_eq "[G2] @3001 restart count (forward attempt only)" "1" "$(restarts 3001)"

# G3 (negative): no `current` at all before the deploy -> nothing to restore;
# it stays on NEWREL and the operator is told (never invent a target).
echo "--- scenario G3: no pre-deploy current, @3000 (no prior release) fails ---" >&2
reset_g "" "" PREV 3000
run_g G3
assert_eq "[G3] exit code" "1" "$RC_G"
assert_eq "[G3] current left on NEWREL (no pre-deploy target to restore)" "$ROOT/releases/NEWREL" "$(readlink "$ROOT/current")"
m="WARNING: current still points at the failed release $ROOT/releases/NEWREL (no pre-deploy current to restore) -- the next restart of ANY instance would start it; repoint current manually"
if grep -qxF "$m" "$OUT_G"; then echo "ok: [G3] warning present" >&2; else fail "[G3] line missing: [$m]"; fi

# G4 (guard must not override a rollback): @3000's own prior release is OLD
# (differs from current=PREV); it fails on NEWREL -> the rollback repoints
# current to OLD, and that choice stands.
echo "--- scenario G4: @3000 (prior OLD) fails; rollback's current=OLD must stand ---" >&2
reset_g PREV OLD PREV 3000
run_g G4
assert_eq "[G4] exit code" "1" "$RC_G"
assert_eq "[G4] @3000 rolled back to its own OLD" "$ROOT/releases/OLD" "$(port_release 3000)"
assert_eq "[G4] current = the rollback's target OLD (not overridden)" "$ROOT/releases/OLD" "$(readlink "$ROOT/current")"
if grep -q "repointed to its pre-deploy target" "$OUT_G"; then fail "[G4] restore guard fired although the rollback had already moved current"; else echo "ok: [G4] restore guard did not fire" >&2; fi

# Repoint-failure paths (review 2026-11-28 finding 2). Fake ln: refuses to
# create a symlink to releases/$X_LN_FAIL_FOR (that is what makes set_current
# fail); every other ln is the real one.
cat > "$BIN/ln" <<'LNEOF'
#!/usr/bin/env bash
for a in "$@"; do case "$a" in *"/releases/${X_LN_FAIL_FOR:-__none__}") echo "fake ln: refusing $a" >&2; exit 1;; esac; done
exec /bin/ln "$@"
LNEOF
chmod +x "$BIN/ln"
# G5: G1 shape, and the restore repoint to PREV fails -> current stays on NEWREL, loud.
echo "--- scenario G5: G1 shape, restore repoint to PREV fails ---" >&2
reset_g PREV "" PREV 3000
X_LN_FAIL_FOR=PREV run_g G5
assert_eq "[G5] exit code" "1" "$RC_G"
assert_eq "[G5] current still on NEWREL (repoint refused)" "$ROOT/releases/NEWREL" "$(readlink "$ROOT/current")"
m="WARNING: current still points at the failed release $ROOT/releases/NEWREL (could not repoint it to $ROOT/releases/PREV) -- the next restart of ANY instance would start it; repoint current manually"
assert_eq "[G5] could-not-repoint WARNING printed exactly once" "1" "$(grep -cxF "$m" "$OUT_G")"
assert_eq "[G5] exit-time cleanup silent after the failure block decided" "0" "$(grep -c "interrupted deploy" "$OUT_G")"
# G6: G4 shape, and the ROLLBACK's repoint to OLD fails -> the guard restores PREV.
echo "--- scenario G6: G4 shape, rollback repoint to OLD fails; guard restores PREV ---" >&2
reset_g PREV OLD PREV 3000
X_LN_FAIL_FOR=OLD run_g G6
assert_eq "[G6] exit code" "1" "$RC_G"
assert_eq "[G6] current restored to its pre-deploy target PREV" "$ROOT/releases/PREV" "$(readlink "$ROOT/current")"
assert_eq "[G6] @3000 restart count (forward only; its rollback never restarted it)" "1" "$(restarts 3000)"
for m in "ROLLBACK FAILED for novada-mcp@3000: could not repoint current to $ROOT/releases/OLD" \
         "current was left on the failed release $ROOT/releases/NEWREL -- repointed to its pre-deploy target $ROOT/releases/PREV"; do
  if grep -qxF "$m" "$OUT_G"; then echo "ok: [G6] line present: [$m]" >&2; else fail "[G6] line missing: [$m]"; fi
done
rm -f "$BIN/ln"

# G3 again: the "no pre-deploy current" WARNING is printed once (the exit-time
# safety net below must not repeat it after the failure block already decided).
reset_g "" "" PREV 3000
run_g G3b
m="WARNING: current still points at the failed release $ROOT/releases/NEWREL (no pre-deploy current to restore) -- the next restart of ANY instance would start it; repoint current manually"
assert_eq "[G3b] no-pre-deploy-current WARNING printed exactly once" "1" "$(grep -cxF "$m" "$OUT_G")"
assert_eq "[G3b] exit-time cleanup silent after the failure block decided" "0" "$(grep -c "interrupted deploy" "$OUT_G")"

# G7 (review finding 3): a DANGLING pre-deploy current is reported as such, not as "none".
echo "--- scenario G7: pre-deploy current dangling (-> releases/GONE) ---" >&2
reset_g "" "" PREV 3000
ln -sfn "$ROOT/releases/GONE" "$ROOT/current"
run_g G7
assert_eq "[G7] current left on NEWREL (a dangling target is not restored)" "$ROOT/releases/NEWREL" "$(readlink "$ROOT/current")"
m="WARNING: current still points at the failed release $ROOT/releases/NEWREL (pre-deploy current was dangling -> $ROOT/releases/GONE; not restored) -- the next restart of ANY instance would start it; repoint current manually"
if grep -qxF "$m" "$OUT_G"; then echo "ok: [G7] dangling WARNING present" >&2; else fail "[G7] line missing: [$m]"; fi

# ─── 10. Scenario I (review 2026-11-28 finding 1): the deploy is INTERRUPTED
# (Ctrl-C / SIGTERM / ssh drop -> SIGHUP) after `current` was switched ─────
# The exit-time cleanup must put `current` back on its pre-deploy target,
# unless a rollback already repointed it; a finished deploy is never undone.
# run_kill <label> <signal> <condition>: start the run in the background,
# wait (<= 20 s) until <condition> holds, then send <signal>; sets OUT_G/RC_G.
# KILL_POLL_S: health-poll length for this run (default 30 = never ends first).
run_kill() {
  local label="$1" sig="$2" cond="$3" xp
  OUT_G="$SANDBOX/output-$label.log"
  NOVADA_MCP_HEALTH_POLL_S="${KILL_POLL_S:-30}" PATH="$BIN:$PATH" "$RUNNER_BASH" "$RUNNER" >"$OUT_G" 2>&1 &
  xp=$!
  for _ in $(seq 1 200); do eval "$cond" && break; sleep 0.1; done
  eval "$cond" || fail "[$label] precondition never reached within 20s: $cond"
  kill "-$sig" "$xp"
  wait "$xp"; RC_G=$?
  cat "$OUT_G" >&2
  echo "--- end scenario $label output (exit code $RC_G) ---" >&2
}
for sig in TERM HUP; do
  # I1: killed during @3000's failing health poll on NEWREL (before any rollback).
  echo "--- scenario I1-$sig: deploy killed (SIG$sig) mid forward pass ---" >&2
  reset_g PREV PREV PREV 3000
  : > "$SANDBOX/fake-I1-$sig.tgz"
  TGZ="$SANDBOX/fake-I1-$sig.tgz" run_kill "I1-$sig" "$sig" '[ "$(restarts 3000)" = 1 ]'
  assert_eq "[I1-$sig] uploaded tgz removed by the exit cleanup" "gone" "$([ -e "$SANDBOX/fake-I1-$sig.tgz" ] && echo present || echo gone)"
  if [ "$RC_G" != 0 ]; then echo "ok: [I1-$sig] killed run exits non-zero ($RC_G)" >&2; else fail "[I1-$sig] killed run exited 0"; fi
  assert_eq "[I1-$sig] current back on its pre-deploy target PREV" "$ROOT/releases/PREV" "$(readlink "$ROOT/current")"
  assert_eq "[I1-$sig] @3001 never touched" "0" "$(restarts 3001)"
  m="DEPLOY INTERRUPTED: current was left on the release of the interrupted deploy $ROOT/releases/NEWREL -- repointed to its pre-deploy target $ROOT/releases/PREV"
  if grep -qxF "$m" "$OUT_G"; then echo "ok: [I1-$sig] line present" >&2; else fail "[I1-$sig] line missing: [$m]"; fi
done
# I2: killed AFTER the rollback repointed current to @3000's own OLD (OLD is
# also unhealthy, so the rollback's health poll is still running) -> OLD stands.
# 8 s polls: the forward poll ends inside run_kill's 20 s wait, the rollback's does not.
echo "--- scenario I2: killed during the rollback, after it repointed current to OLD ---" >&2
reset_g PREV OLD PREV 3000
touch "$STATE/health-fail-3000-$(echo "$ROOT/releases/OLD" | tr '/' '_')"
KILL_POLL_S=8 run_kill I2 TERM '[ "$(readlink "$ROOT/current")" = "$ROOT/releases/OLD" ] && [ "$(restarts 3000)" = 2 ]'
assert_eq "[I2] current = the rollback's target OLD (not overridden by the exit cleanup)" "$ROOT/releases/OLD" "$(readlink "$ROOT/current")"
if grep -q "DEPLOY INTERRUPTED" "$OUT_G"; then fail "[I2] exit cleanup fired although the rollback had already moved current"; else echo "ok: [I2] exit cleanup did not fire" >&2; fi
# I3: a deploy that FINISHES is never undone by the exit cleanup.
echo "--- scenario I3: successful deploy ---" >&2
reset_g PREV PREV PREV none
# REL: normally set by the ssh line (the test slice skips it); no settle needed here.
: > "$SANDBOX/fake-I3.tgz"
TGZ="$SANDBOX/fake-I3.tgz" REL=NEWREL NOVADA_MCP_ROLL_SETTLE_S=0 run_g I3
assert_eq "[I3] uploaded tgz removed by the exit cleanup" "gone" "$([ -e "$SANDBOX/fake-I3.tgz" ] && echo present || echo gone)"
assert_eq "[I3] exit code" "0" "$RC_G"
assert_eq "[I3] current stays on NEWREL after a finished deploy" "$ROOT/releases/NEWREL" "$(readlink "$ROOT/current")"
if grep -q "^DEPLOYED " "$OUT_G" && ! grep -q "DEPLOY INTERRUPTED\|repointed to its pre-deploy target" "$OUT_G"; then echo "ok: [I3] DEPLOYED and no restore" >&2; else fail "[I3] expected DEPLOYED and no restore line"; fi

# I4 (review round 2, R2-1): ssh drop = the remote's stdout/stderr reader goes
# away; the remote's next `echo >&2` raises SIGPIPE inside bash itself (not
# a signal sent from outside, which I1 covers). The exit cleanup must still
# repoint `current`. Version note: bash 5.3 aborts an EXIT trap started by a
# builtin-write SIGPIPE unless the trap first ignores PIPE; bash 3.2 does
# not -- so the static check right after pins the fix on every bash.
echo "--- scenario I4: output pipe cut (ssh drop) mid forward pass, bash $("$RUNNER_BASH" -c 'echo "$BASH_VERSION"') ---" >&2
reset_g PREV PREV PREV 3000
FIFO="$SANDBOX/fifo-I4"; rm -f "$FIFO"; mkfifo "$FIFO"
( exec cat "$FIFO" > "$SANDBOX/output-I4.log" ) &
RD=$!
: > "$SANDBOX/fake-I4.tgz"
TGZ="$SANDBOX/fake-I4.tgz" NOVADA_MCP_HEALTH_POLL_S=8 PATH="$BIN:$PATH" "$RUNNER_BASH" "$RUNNER" >"$FIFO" 2>&1 &
XP=$!
for _ in $(seq 1 200); do [ "$(restarts 3000)" = 1 ] && break; sleep 0.1; done
[ "$(restarts 3000)" = 1 ] || fail "[I4] precondition: @3000 never restarted within 20s"
kill "$RD"; wait "$RD" 2>/dev/null
wait "$XP"; RC_G=$?
echo "--- end scenario I4 (exit code $RC_G; output went to the cut pipe) ---" >&2
if [ "$RC_G" != 0 ]; then echo "ok: [I4] run killed by the cut pipe exits non-zero ($RC_G)" >&2; else fail "[I4] run exited 0"; fi
assert_eq "[I4] current back on its pre-deploy target PREV after the pipe cut" "$ROOT/releases/PREV" "$(readlink "$ROOT/current")"
assert_eq "[I4] @3000 restart count (died at the pipe, before any rollback)" "1" "$(restarts 3000)"
assert_eq "[I4] @3001 never touched" "0" "$(restarts 3001)"
# The restore's own message hits the cut pipe (EPIPE once PIPE is ignored);
# that must not abort the rest of the cleanup.
assert_eq "[I4] uploaded tgz still removed after the pipe cut" "gone" "$([ -e "$SANDBOX/fake-I4.tgz" ] && echo present || echo gone)"
TRAP_LINE="$(grep -E "^trap '.*restore_current.*' EXIT\$" "$DEPLOY_SCRIPT")"
case "$TRAP_LINE" in
  "trap 'trap \"\" PIPE; "*) echo "ok: [I4-static] the restore trap ignores SIGPIPE as its first statement" >&2 ;;
  *) fail "[I4-static] the restore trap must start with: trap \"\" PIPE;  (got: $TRAP_LINE)" ;;
esac

# I5 (R2-3/N2): killed WHILE the failure block's own restore repoint is in
# progress -> the exit cleanup retries it (`current` is not settled until the
# block's restore has returned). Fake ln: the first ln to releases/PREV hangs
# 3 s and fails (the interrupted repoint); later ones are real.
cat > "$BIN/ln" <<'LNEOF'
#!/usr/bin/env bash
for a in "$@"; do case "$a" in *"/releases/${X_LN_BLOCK_ONCE:-__none__}")
  if [ ! -e "$NOVADA_C2_TEST_STATE/ln-blocked" ]; then touch "$NOVADA_C2_TEST_STATE/ln-blocked"; sleep 3; exit 1; fi ;; esac; done
exec /bin/ln "$@"
LNEOF
chmod +x "$BIN/ln"
echo "--- scenario I5: killed during the failure block's own restore repoint ---" >&2
reset_g PREV "" PREV 3000
rm -f "$STATE/ln-blocked"
X_LN_BLOCK_ONCE=PREV KILL_POLL_S=2 run_kill I5 TERM '[ -e "$STATE/ln-blocked" ]'
assert_eq "[I5] current = PREV (the exit cleanup retried the interrupted repoint)" "$ROOT/releases/PREV" "$(readlink "$ROOT/current")"
rm -f "$BIN/ln" "$STATE/ln-blocked"

# I6/I7 (R2-2): the tgz cannot be removed -- TGZ names a non-empty directory,
# so `rm -f` fails on BSD and GNU alike, even as root (a read-only dir would
# not stop root). The restore must still happen on an interrupt (I6), and a
# finished deploy must still exit 0 (I7).
mkdir -p "$SANDBOX/tgz-is-a-dir"; : > "$SANDBOX/tgz-is-a-dir/keep"
echo "--- scenario I6: interrupted, tgz rm fails ---" >&2
reset_g PREV PREV PREV 3000
TGZ="$SANDBOX/tgz-is-a-dir" run_kill I6 TERM '[ "$(restarts 3000)" = 1 ]'
assert_eq "[I6] current back on PREV although the tgz rm failed" "$ROOT/releases/PREV" "$(readlink "$ROOT/current")"
echo "--- scenario I7: finished deploy, tgz rm fails ---" >&2
reset_g PREV PREV PREV none
TGZ="$SANDBOX/tgz-is-a-dir" REL=NEWREL NOVADA_MCP_ROLL_SETTLE_S=0 run_g I7
assert_eq "[I7] a finished deploy still exits 0 when the tgz rm fails" "0" "$RC_G"
assert_eq "[I7] DEPLOYED printed" "1" "$(grep -c '^DEPLOYED ' "$OUT_G")"
[ -e "$SANDBOX/tgz-is-a-dir/keep" ] && echo "ok: [I6/I7] the tgz rm really failed (path still there)" >&2 || fail "[I6/I7] the tgz path was removed -- the failing-rm case was not exercised"
for port in 3000 3001; do
  [ -f "$STATE/port-${port}.pid" ] && kill "$(cat "$STATE/port-${port}.pid")" 2>/dev/null
done

echo "" >&2
if [ "$FAILURES" -gt 0 ]; then
  echo "C2 REGRESSION TEST FAILED: $FAILURES assertion(s) failed" >&2
  exit 1
fi
echo "C2 REGRESSION TEST PASSED: rollback touched only the failed instance; the healthy one was never restarted; a first-instance failure stops the deploy before the next instance"
exit 0
