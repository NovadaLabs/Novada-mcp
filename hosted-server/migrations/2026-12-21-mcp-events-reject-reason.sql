-- ============================================================================
-- mcp_events: add a nullable `reject_reason` column — 2026-12-21 (0.9.59)
-- ============================================================================
-- NOT AUTO-APPLIED. This file is NOT run by any script, hook, CI job, or
-- worker in this repo. The OWNER runs it by hand (psql / Supabase SQL editor)
-- against the dedicated telemetry Supabase project:
--
--     project ref:  ypjwcbscjpmecbzllizw   (eu-central-1, "novada-mcp telemetry")
--
-- WHY: 62% of new external keys fail their FIRST call with INVALID_TOKEN and
-- never return, and the rows could not say why. From 0.9.59 every auth-gate
-- rejection row (outcome MISSING_TOKEN / INVALID_TOKEN) carries reject_reason:
--     missing           no Authorization: Bearer credential
--     placeholder       documentation placeholder / unexpanded variable / masked key
--     malformed         not key-shaped (format, "Bearer" twice, quotes, <...>, sk-/fc-/tvly-)
--     upstream_rejected well-formed, refused by the Novada account API
--     oauth_unknown     OAuth-shaped token (nvo_at_/nvo_rt_/nvo_ac_), not a live access token
-- (same list, same order as api/_telemetry.ts AUTH_REJECT_REASONS — a test
-- compares the two). Every OTHER row does not send the column at all (insert
-- unchanged), so it reads NULL here.
--
-- ORDER: apply BEFORE deploying 0.9.59-hosted.
--   If the deploy goes first: PostgREST rejects every insert that carries the
--   unknown column (HTTP 400, PGRST204) — emitEvent is fail-open, so the 401
--   responses are unchanged, but EVERY MISSING_TOKEN / INVALID_TOKEN row is
--   lost until this file is applied (tool_call / initialize rows are unaffected:
--   they never carry the column). Lost rows cannot be backfilled.
--
-- HOW TO RUN — two steps, each in its OWN transaction:
--   psql:  psql "$TELEMETRY_DB_URL" -f <this file>   (autocommit: every statement
--          commits on its own, so STEP 1 and STEP 2 are separate automatically)
--   Supabase SQL editor: it runs a pasted script as ONE transaction — run STEP 1,
--          then select STEP 2 and run it as a second execution.
--
-- LOCKING: STEP 1 takes a brief ACCESS EXCLUSIVE lock (ADD COLUMN nullable/no
-- default is metadata-only; the CHECK is added NOT VALID = no scan). lock_timeout
-- 2s: if a long read holds the table, STEP 1 fails fast instead of queueing every
-- gateway insert behind it (those time out after 3 s and drop the row) — just
-- re-run it (idempotent). STEP 2 (VALIDATE) scans under SHARE UPDATE EXCLUSIVE:
-- inserts continue. Every existing row is NULL, so validation cannot fail. The
-- NOT VALID constraint is already enforced on new rows after STEP 1; STEP 2 only
-- marks old rows as checked. NEVER run both steps in one transaction — the
-- ACCESS EXCLUSIVE lock would then be held through the full-table scan.
--
-- ROLLBACK: ALTER TABLE public.mcp_events DROP CONSTRAINT IF EXISTS mcp_events_reject_reason_check;
--           ALTER TABLE public.mcp_events DROP COLUMN IF EXISTS reject_reason;
--           (deploy a build without the column first, or its rejection rows are lost again)
-- ============================================================================

-- ── STEP 1 ──────────────────────────────────────────────────────────────────
SET lock_timeout = '2s';

ALTER TABLE public.mcp_events
  ADD COLUMN IF NOT EXISTS reject_reason text NULL;

ALTER TABLE public.mcp_events
  DROP CONSTRAINT IF EXISTS mcp_events_reject_reason_check;
ALTER TABLE public.mcp_events
  ADD CONSTRAINT mcp_events_reject_reason_check
  CHECK (reject_reason IS NULL OR reject_reason IN ('missing', 'placeholder', 'malformed', 'upstream_rejected', 'oauth_unknown'))
  NOT VALID;

COMMENT ON COLUMN public.mcp_events.reject_reason IS
  'Auth-gate refusal reason on MISSING_TOKEN / INVALID_TOKEN rows only (0.9.59+): missing | placeholder | malformed | upstream_rejected | oauth_unknown. NULL on every other row and on rows written before 0.9.59.';

-- PostgREST caches the schema; Supabase reloads it on DDL, this makes it explicit.
NOTIFY pgrst, 'reload schema';

-- ── STEP 2 (separate transaction — see HOW TO RUN) ─────────────────────────
ALTER TABLE public.mcp_events
  VALIDATE CONSTRAINT mcp_events_reject_reason_check;
