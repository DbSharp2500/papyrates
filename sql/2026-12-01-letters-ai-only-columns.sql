-- 2026-12-01: columns that mark records entered by an AI agent (Putty) and not yet checked by a person.
-- Run once in the Supabase SQL editor.
-- Safe: adds six columns to public.letters. No existing column or row value is changed; every existing record gets
-- ai_only = false, so nothing appears on the AI-only list until Putty enters something.
-- Undo: ALTER TABLE public.letters DROP COLUMN ai_only, DROP COLUMN ai_agent, DROP COLUMN ai_run_id,
--       DROP COLUMN ai_entered_at, DROP COLUMN ai_checked_at, DROP COLUMN ai_checked_by;

ALTER TABLE public.letters
  ADD COLUMN IF NOT EXISTS ai_only        boolean     NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ai_agent       text,
  ADD COLUMN IF NOT EXISTS ai_run_id      text,
  ADD COLUMN IF NOT EXISTS ai_entered_at  timestamptz,
  ADD COLUMN IF NOT EXISTS ai_checked_at  timestamptz,
  ADD COLUMN IF NOT EXISTS ai_checked_by  text;

CREATE INDEX IF NOT EXISTS letters_ai_only_idx ON public.letters (ai_only) WHERE ai_only;
CREATE INDEX IF NOT EXISTS letters_ai_run_id_idx ON public.letters (ai_run_id) WHERE ai_run_id IS NOT NULL;

COMMENT ON COLUMN public.letters.ai_only IS
  'true = created and filled in by an AI agent and not yet checked by a person. A person turns it off with the "I have checked this record" button on database.html.';
COMMENT ON COLUMN public.letters.ai_agent IS 'Which AI agent entered the record (for example Putty).';
COMMENT ON COLUMN public.letters.ai_run_id IS 'Run number of the agent run that created the record; lets a whole run be listed or undone.';
COMMENT ON COLUMN public.letters.ai_entered_at IS 'When the agent created the record.';
COMMENT ON COLUMN public.letters.ai_checked_at IS 'When a person marked the record as checked.';
COMMENT ON COLUMN public.letters.ai_checked_by IS 'Name or initials the checker typed when marking the record as checked.';
