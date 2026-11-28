# shellcheck shell=bash
# sandbox-guard.sh — sourced (not run) by the hosted-server/ec2 test scripts.
#
# Why (2026-11-28): `mktemp -d -t name` is BSD-only; GNU mktemp rejects it
# ("too few X's in template"), the sandbox variable came back empty, and
# `cd "$SANDBOX" && pwd -P` then resolved to the CURRENT directory -- the
# EXIT trap's `rm -rf` deleted the directory the test was run from.
#
# Rule: a test only ever deletes a directory that sandbox_ok accepts --
# non-empty, a real directory (not a symlink), strictly inside the temp dir
# (${TMPDIR:-/tmp}, resolved), and neither $PWD nor an ancestor of it. Each
# test runs sandbox_guard_selfcheck first and refuses to run if it fails.
# Portable: BSD (macOS) and GNU (Linux) mktemp/rm; bash 3.2+.

_sandbox_base() { (CDPATH='' cd -P -- "${TMPDIR:-/tmp}" 2>/dev/null && pwd -P); }

# sandbox_ok <dir>: 0 only if <dir> is safe to `rm -rf`. <dir> must be the
# CANONICAL absolute path (== its own `cd -P; pwd -P`): the check runs on the
# resolved path but `rm -rf` acts on the raw argument, so a trailing-slash
# symlink, a relative path (+ CDPATH) or a symlinked parent is refused.
sandbox_ok() {
  local d="$1" base dp here
  [ -n "$d" ] || return 1
  [ -d "$d" ] && [ ! -L "$d" ] || return 1
  base="$(_sandbox_base)" || return 1
  [ -n "$base" ] || return 1
  dp="$(CDPATH='' cd -P -- "$d" 2>/dev/null && pwd -P)" || return 1
  [ -n "$dp" ] && [ "$d" = "$dp" ] || return 1
  case "$dp" in "$base"/?*) ;; *) return 1 ;; esac
  here="$(pwd -P)" || return 1
  case "$here/" in "$dp"/*) return 1 ;; esac
  return 0
}

# make_sandbox <name>: print a fresh private dir "<tmp>/<name>.XXXXXX" (resolved
# path) or return 1. Usage: X="$(make_sandbox foo)" || exit 1
make_sandbox() {
  local base d
  base="$(_sandbox_base)" || { echo "REFUSED: temp dir ${TMPDIR:-/tmp} is not usable" >&2; return 1; }
  d="$(mktemp -d "$base/$1.XXXXXX")" || { echo "REFUSED: mktemp -d failed for $base/$1.XXXXXX" >&2; return 1; }
  # never `cd ""` (that is the current directory -- the original bug)
  if [ -n "$d" ]; then d="$(CDPATH='' cd -P -- "$d" 2>/dev/null && pwd -P)" || d=""; fi
  if ! sandbox_ok "$d"; then
    echo "REFUSED: mktemp returned an unsafe sandbox path '$d' -- not running" >&2
    return 1
  fi
  printf '%s\n' "$d"
}

# safe_rm_sandbox <dir>: rm -rf only what sandbox_ok accepts; loud otherwise.
safe_rm_sandbox() {
  if sandbox_ok "${1:-}"; then
    chmod -R u+w -- "$1" 2>/dev/null
    rm -rf -- "$1"
  else
    echo "REFUSED: not removing '${1:-}' (sandbox guard: empty, not a temp dir, or \$PWD/an ancestor of it)" >&2
    return 1
  fi
}

# sandbox_guard_selfcheck: the guard accepts a fresh sandbox and refuses
# every unsafe shape; any surprise -> return 1 (the caller must not run).
sandbox_guard_selfcheck() {
  local probe p bad=0 here
  here="$(pwd -P)"
  probe="$(make_sandbox sandbox-guard-selfcheck)" || return 1
  sandbox_ok "$probe" || { echo "sandbox guard self-check: refused a fresh sandbox '$probe'" >&2; bad=1; }
  for p in "" / "$here" "$(dirname "$here")" "$HOME" "${TMPDIR:-/tmp}" "$(_sandbox_base)" "$probe/.." "$probe/missing"; do
    if sandbox_ok "$p"; then echo "sandbox guard self-check: accepted unsafe path '$p'" >&2; bad=1; fi
  done
  # Run from INSIDE the probe (the archive-copy-in-/tmp case): the probe is
  # then $PWD's ancestor -> refused, and safe_rm_sandbox must not delete it.
  mkdir -p "$probe/inner"
  if (cd "$probe/inner" && sandbox_ok "$probe"); then echo "sandbox guard self-check: accepted an ancestor of \$PWD" >&2; bad=1; fi
  (cd "$probe/inner" && safe_rm_sandbox "$probe") 2>/dev/null && { echo "sandbox guard self-check: safe_rm_sandbox removed an ancestor of \$PWD" >&2; bad=1; }
  [ -d "$probe/inner" ] || { echo "sandbox guard self-check: probe vanished" >&2; bad=1; mkdir -p "$probe"; }
  # Non-canonical spellings of a valid sandbox: rm would act on the raw form.
  if sandbox_ok "$probe/"; then echo "sandbox guard self-check: accepted a trailing slash" >&2; bad=1; fi
  if (CDPATH='' cd -P -- "$(dirname "$probe")" && sandbox_ok "${probe##*/}"); then echo "sandbox guard self-check: accepted a relative path" >&2; bad=1; fi
  if (CDPATH='' cd -P -- "$(dirname "$probe")" && CDPATH="$(dirname "$probe")" && export CDPATH && sandbox_ok "${probe##*/}"); then echo "sandbox guard self-check: accepted a relative path via CDPATH" >&2; bad=1; fi
  # A symlinked parent: "$probe/up/usr" looks like it is inside the temp dir
  # but is /usr (only `pwd -P` resolution sees that).
  ln -s / "$probe/up" 2>/dev/null
  if sandbox_ok "$probe/up/usr"; then echo "sandbox guard self-check: accepted a path through a symlink to / ($probe/up/usr)" >&2; bad=1; fi
  rm -f -- "$probe/up"
  ln -s "$probe" "$probe.lnk" 2>/dev/null
  if sandbox_ok "$probe.lnk"; then echo "sandbox guard self-check: accepted a symlink" >&2; bad=1; fi
  rm -f -- "$probe.lnk"
  safe_rm_sandbox "$probe" || bad=1
  [ ! -e "$probe" ] || { echo "sandbox guard self-check: probe sandbox was not removed" >&2; bad=1; }
  [ "$bad" = 0 ]
}
