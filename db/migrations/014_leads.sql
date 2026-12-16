-- =============================================================================
-- Module 12: Leads (spec-v2 §5, plans/12-leads.md).
-- Additive only and safe to run twice (IF NOT EXISTS everywhere, trigger guarded).
--   * leads: v2 §5.2 + id, stage_changed_at, follow_up_event_id, referred_from_lead_id,
--     deleted_at, created_at, updated_at
--   * lead_activities: the lead timeline (v2 §5.2)
-- =============================================================================

CREATE TABLE IF NOT EXISTS leads (
  id                      uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name                    text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  phone_e164              text CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  email                   citext,
  matter_type             text CHECK (matter_type IN
                            ('civil', 'criminal', 'family', 'property', 'consumer', 'labour', 'other')),
  area                    text,
  source                  text NOT NULL CHECK (source IN
                            ('client_app', 'referral', 'walk_in', 'phone_call', 'network', 'other')),
  source_detail           text,
  enquiry                 text,
  stage                   text NOT NULL DEFAULT 'new' CHECK (stage IN
                            ('new', 'contacted', 'consultation', 'quoted', 'retained', 'closed')),
  -- When the stage last changed: retention of closed leads counts from here.
  stage_changed_at        timestamptz NOT NULL DEFAULT now(),
  fee_quoted_paise        bigint CHECK (fee_quoted_paise >= 0),
  consultation_at         timestamptz,
  consultation_mode       text CHECK (consultation_mode IN ('in_person', 'call', 'video')),
  -- The consultation appointment in the diary.
  diary_event_id          uuid REFERENCES diary_events(id) ON DELETE SET NULL,
  follow_up_at            timestamptz,
  -- The follow-up reminder in the diary (its reminders push lead.follow_up).
  follow_up_event_id      uuid REFERENCES diary_events(id) ON DELETE SET NULL,
  case_id                 uuid REFERENCES cases(id) ON DELETE SET NULL,
  client_user_id          uuid REFERENCES users(id) ON DELETE SET NULL,
  consultation_request_id uuid UNIQUE REFERENCES consultation_requests(id) ON DELETE SET NULL,
  referred_from_lead_id   uuid REFERENCES leads(id) ON DELETE SET NULL,
  closed_reason           text CHECK (closed_reason IN ('not_a_fit', 'lost', 'referred', 'duplicate', 'other')),
  received_at             timestamptz NOT NULL DEFAULT now(),
  deleted_at              timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT leads_closed_reason CHECK ((stage = 'closed') = (closed_reason IS NOT NULL))
);

-- List: by stage (spec index) and all stages, newest first; id breaks ties for the cursor.
CREATE INDEX IF NOT EXISTS leads_advocate_stage_idx
  ON leads (advocate_id, stage, received_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS leads_advocate_received_idx
  ON leads (advocate_id, received_at DESC, id DESC) WHERE deleted_at IS NULL;
-- Search (ILIKE) on name and phone.
CREATE INDEX IF NOT EXISTS leads_name_trgm ON leads USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS leads_phone_trgm ON leads USING gin (phone_e164 gin_trgm_ops)
  WHERE phone_e164 IS NOT NULL;
-- Retention and links.
CREATE INDEX IF NOT EXISTS leads_closed_idx ON leads (stage_changed_at) WHERE stage = 'closed';
CREATE INDEX IF NOT EXISTS leads_deleted_idx ON leads (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS leads_case_idx ON leads (case_id) WHERE case_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS leads_diary_event_idx ON leads (diary_event_id) WHERE diary_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS leads_follow_up_event_idx
  ON leads (follow_up_event_id) WHERE follow_up_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS lead_activities (
  id        uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  lead_id   uuid NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  actor_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  kind      text NOT NULL CHECK (kind IN ('created', 'called', 'whatsapp', 'chat', 'note',
              'stage_changed', 'consultation_booked', 'quote_sent', 'reminder_set', 'converted',
              'referred', 'closed', 'reopened')),
  text      text CHECK (char_length(text) <= 1000),
  data      jsonb NOT NULL DEFAULT '{}',
  at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_activities_lead_idx ON lead_activities (lead_id, at DESC, id DESC);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'leads_set_updated_at') THEN
    CREATE TRIGGER leads_set_updated_at BEFORE UPDATE ON leads
      FOR EACH ROW EXECUTE FUNCTION set_updated_at();
  END IF;
END $$;
