-- =============================================================================
-- Module 13: My notes (spec-v2 §6, plans/13-my-notes.md).
-- Additive only and safe to run twice (IF NOT EXISTS everywhere, trigger guarded).
--   * notes: v2 §6.1 + reminder_at (kept through delete/restore), deleted_at, created_at,
--     updated_at. Plain text (decided 16 Dec) so Postgres full-text search can read it.
--   * search: 'simple' config (no stemming: English, Marathi and Hindi alike) over the title,
--     the body and the checklist item text.
-- No other change: files purpose 'note_voice' + files.duration_sec exist (002).
-- =============================================================================

CREATE TABLE IF NOT EXISTS notes (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  owner_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title             text NOT NULL DEFAULT '' CHECK (char_length(title) <= 200),
  body              text NOT NULL DEFAULT '' CHECK (char_length(body) <= 20000),
  tag               text NOT NULL DEFAULT 'general'
                    CHECK (tag IN ('general', 'arguments', 'todo', 'client_call', 'court', 'research')),
  case_id           uuid REFERENCES cases(id) ON DELETE SET NULL,
  pinned            boolean NOT NULL DEFAULT false,
  checklist         jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(checklist) = 'array'),
  voice_file_id     uuid UNIQUE REFERENCES files(id) ON DELETE SET NULL,
  reminder_event_id uuid UNIQUE REFERENCES diary_events(id) ON DELETE SET NULL,
  reminder_at       timestamptz,
  edited_at         timestamptz NOT NULL DEFAULT now(),
  search            tsvector GENERATED ALWAYS AS (
                      to_tsvector('simple'::regconfig,
                        title || ' ' || body || ' ' ||
                        coalesce(jsonb_path_query_array(checklist, '$[*].text')::text, ''))
                    ) STORED,
  deleted_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS notes_owner_list_idx
  ON notes (owner_id, pinned DESC, edited_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS notes_owner_deleted_idx
  ON notes (owner_id, deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS notes_search_idx ON notes USING gin (search);
CREATE INDEX IF NOT EXISTS notes_case_idx ON notes (case_id) WHERE case_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS notes_deleted_idx ON notes (deleted_at) WHERE deleted_at IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'notes_set_updated_at') THEN
    CREATE TRIGGER notes_set_updated_at BEFORE UPDATE ON notes
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  END IF;
END $$;
