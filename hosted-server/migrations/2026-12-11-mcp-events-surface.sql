-- ============================================================================
-- mcp_events: add a nullable `surface` column — 2026-12-11
-- ============================================================================
-- NOT AUTO-APPLIED. This file is NOT run by any script, hook, CI job, or
-- worker in this repo. The OWNER runs it by hand (psql / Supabase SQL editor)
-- against the dedicated telemetry Supabase project:
--
--     project ref:  ypjwcbscjpmecbzllizw   (eu-central-1, "novada-mcp telemetry")
--
-- WHY: the hosted server now serves a Claude-only tool surface at /claude/mcp
-- (hosted-server/vercel/api/_surface.ts, surface "claude"). Rows from that
-- surface carry surface='claude'; rows from the default /mcp and the openai
-- surface do NOT send the column at all (their inserts are unchanged), so
-- they read NULL here. `channel` cannot carry it: its CHECK constraint only
-- allows ('mcp','api','web').
--
-- ORDER: apply BEFORE deploying a build that serves /claude/mcp. Until it is
-- applied, PostgREST rejects claude-surface rows (unknown column) — emitEvent
-- is fail-open, so tool responses are unaffected, but those rows are lost.
--
-- ROLLBACK: ALTER TABLE public.mcp_events DROP COLUMN IF EXISTS surface;
-- ============================================================================

ALTER TABLE public.mcp_events
  ADD COLUMN IF NOT EXISTS surface text NULL;

ALTER TABLE public.mcp_events
  DROP CONSTRAINT IF EXISTS mcp_events_surface_check;
ALTER TABLE public.mcp_events
  ADD CONSTRAINT mcp_events_surface_check CHECK (surface IS NULL OR surface IN ('claude'));
