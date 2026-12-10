-- =============================================================================
-- Advo360 — initial schema (Backend Specification v1, section 5)
-- PostgreSQL 16 + PostGIS.
--
-- Conventions
--   * id uuid PRIMARY KEY DEFAULT uuid_generate_v7()   (time-ordered)
--   * created_at / updated_at timestamptz (UTC); append-only logs have created_at / at only
--   * deleted_at for soft delete where users can delete
--   * status-like columns are text + CHECK (easier to evolve than enums)
--   * money is integer paise (bigint); date-only values are `date`
--   * locations are geography(Point, 4326): ST_DWithin / ST_Distance work in metres
--   * columns marked [encrypted] hold AES-256-GCM ciphertext written by the app
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------

-- RFC 9562 UUID version 7: 48-bit Unix ms timestamp + random bits (Postgres 16 has no built-in).
CREATE FUNCTION uuid_generate_v7() RETURNS uuid
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  RETURN encode(
    set_bit(
      set_bit(
        overlay(uuid_send(gen_random_uuid())
                PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
                FROM 1 FOR 6),
        52, 1),
      53, 1),
    'hex')::uuid;
END;
$$;

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- =============================================================================
-- 5.1 Identity and accounts
-- =============================================================================

CREATE TABLE users (
  id                     uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  role                   text NOT NULL CHECK (role IN ('client', 'advocate')),
  full_name              text,                         -- NULL until provided (phone-OTP signup has no name step)
  phone_e164             text UNIQUE CHECK (phone_e164 ~ '^\+91[6-9][0-9]{9}$'),
  phone_verified_at      timestamptz,
  email                  citext UNIQUE,
  email_verified_at      timestamptz,
  password_hash          text,                         -- argon2id; NULL for social/phone-only
  avatar_file_id         uuid,                         -- FK added after `files`
  languages              text[] NOT NULL DEFAULT '{}',
  city                   text,
  status                 text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  token_version          integer NOT NULL DEFAULT 0,   -- bump to invalidate outstanding access tokens
  last_location          geography(Point, 4326),       -- coarse, for search defaults
  deletion_requested_at  timestamptz,                  -- 30-day grace, then purge
  deleted_at             timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_full_name_trgm ON users USING gin (full_name gin_trgm_ops);
CREATE INDEX users_deletion_due_idx ON users (deletion_requested_at) WHERE deletion_requested_at IS NOT NULL;

CREATE TABLE auth_identities (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider      text NOT NULL CHECK (provider IN ('google', 'apple', 'email', 'phone')),
  provider_uid  text NOT NULL,                         -- Google/Apple `sub`, email address, or E.164 phone
  email         citext,                                -- email reported by the provider (may be Apple private relay)
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_uid),
  UNIQUE (user_id, provider)
);

CREATE TABLE otp_requests (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  phone_e164   text NOT NULL,
  purpose      text NOT NULL CHECK (purpose IN ('signup', 'login', 'verify_phone', 'change_phone')),
  user_id      uuid REFERENCES users(id) ON DELETE CASCADE,  -- set for verify_phone / change_phone
  code_hash    text NOT NULL,
  attempts     integer NOT NULL DEFAULT 0,
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz,
  locked_at    timestamptz,                           -- set after 5 wrong codes
  ip           inet,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_requests_phone_idx ON otp_requests (phone_e164, created_at DESC);

-- One-time tokens for email verification and password reset (stored hashed).
CREATE TABLE auth_tokens (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose     text NOT NULL CHECK (purpose IN ('email_verify', 'password_reset')),
  token_hash  text NOT NULL UNIQUE,
  email       citext NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_tokens_user_idx ON auth_tokens (user_id, purpose);

-- One row per signed-in device. The refresh token embeds the session id; a presented token whose
-- hash no longer matches refresh_hash is a reuse of a rotated token and revokes the whole family.
CREATE TABLE sessions (
  id                       uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id                  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id                text NOT NULL,
  platform                 text NOT NULL CHECK (platform IN ('android', 'ios')),
  model                    text,
  app_version              text,
  push_token               text,
  critical_alerts_granted  boolean NOT NULL DEFAULT false,
  location_permission      text CHECK (location_permission IN ('denied', 'while_in_use', 'always')),
  refresh_hash             text NOT NULL UNIQUE,
  family_id                uuid NOT NULL,
  expires_at               timestamptz NOT NULL,     -- 60-day sliding
  revoked_at               timestamptz,
  revoke_reason            text,
  last_seen_at             timestamptz NOT NULL DEFAULT now(),
  ip                       inet,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_active_idx ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX sessions_one_active_per_device ON sessions (user_id, device_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_push_token_idx ON sessions (push_token) WHERE push_token IS NOT NULL;

CREATE TABLE admin_users (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  email          citext NOT NULL UNIQUE,
  name           text NOT NULL,
  roles          text[] NOT NULL CHECK (roles <@ ARRAY['verifier', 'moderator', 'super']::text[] AND cardinality(roles) > 0),
  password_hash  text,                                -- NULL when SSO-only
  mfa_secret     text,                                -- [encrypted]
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE audit_logs (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  actor_type   text NOT NULL CHECK (actor_type IN ('user', 'admin', 'system')),
  actor_id     uuid,
  action       text NOT NULL,                       -- e.g. 'verification.approve', 'case.read'
  target_type  text NOT NULL,
  target_id    text,
  ip           inet,
  meta         jsonb NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_actor_idx ON audit_logs (actor_type, actor_id, created_at DESC);
CREATE INDEX audit_logs_target_idx ON audit_logs (target_type, target_id);

-- Idempotency-Key support: a repeat within 24 h returns the first response.
CREATE TABLE idempotency_keys (
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key              text NOT NULL,
  method           text NOT NULL,
  path             text NOT NULL,
  request_hash     text NOT NULL,                   -- reject the same key with a different body
  response_status  integer,                         -- NULL while the first request is in flight
  response_body    jsonb,
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
CREATE INDEX idempotency_keys_expiry_idx ON idempotency_keys (expires_at);

-- =============================================================================
-- Files (5.7) — created early because most domains reference them
-- =============================================================================

CREATE TABLE files (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  owner_id      uuid REFERENCES users(id) ON DELETE SET NULL,   -- NULL for system files (reports, act PDFs)
  bucket        text NOT NULL,
  key           text NOT NULL UNIQUE,
  mime          text NOT NULL,
  size_bytes    bigint NOT NULL CHECK (size_bytes >= 0),
  sha256        text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  purpose       text NOT NULL CHECK (purpose IN
                  ('avatar', 'verification', 'document', 'post_media', 'resume', 'report', 'broadcast', 'chat', 'act')),
  upload_status text NOT NULL DEFAULT 'pending' CHECK (upload_status IN ('pending', 'uploaded')),
  scan_status   text NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending', 'clean', 'infected')),
  encrypted     boolean NOT NULL DEFAULT true,
  pages         integer,
  completed_at  timestamptz,
  deleted_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX files_owner_idx ON files (owner_id, purpose);

ALTER TABLE users ADD CONSTRAINT users_avatar_file_fk
  FOREIGN KEY (avatar_file_id) REFERENCES files(id) ON DELETE SET NULL;

CREATE TABLE storage_usage (
  user_id      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  bytes_used   bigint NOT NULL DEFAULT 0 CHECK (bytes_used >= 0),
  quota_bytes  bigint NOT NULL DEFAULT 5368709120,  -- 5 GB; 50 GB with Premium
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- =============================================================================
-- 5.2 Advocates and verification
-- =============================================================================

CREATE TABLE courts (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  name               text NOT NULL,
  kind               text NOT NULL CHECK (kind IN
                       ('supreme_court', 'high_court', 'district_court', 'sessions_court', 'magistrate_court',
                        'family_court', 'tribunal', 'consumer_commission', 'other')),
  district           text,
  state              text NOT NULL,
  ecourts_code       text UNIQUE,
  location           geography(Point, 4326),
  display_board_url  text,
  is_active          boolean NOT NULL DEFAULT true,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, state)
);
CREATE INDEX courts_location_gix ON courts USING gist (location);
CREATE INDEX courts_name_trgm ON courts USING gin (name gin_trgm_ops);
CREATE INDEX courts_state_district_idx ON courts (state, district);

CREATE TABLE bar_associations (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  name               text NOT NULL,
  city               text NOT NULL,
  state              text,
  secretary_name     text,
  secretary_phone    text CHECK (secretary_phone ~ '^\+[1-9][0-9]{7,14}$'),
  secretary_user_id  uuid REFERENCES users(id) ON DELETE SET NULL,  -- push target when the secretary uses the app
  sos_contact_phone  text CHECK (sos_contact_phone ~ '^\+[1-9][0-9]{7,14}$'),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, city)
);

CREATE TABLE advocate_profiles (
  user_id              uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status               text NOT NULL DEFAULT 'not_started'
                         CHECK (status IN ('not_started', 'pending', 'verified', 'rejected', 'suspended')),
  roll_name            text,                        -- full name as on the roll
  state_bar_council    text,                        -- 'Maharashtra & Goa'
  enrolment_no         text UNIQUE,                 -- 'MAH/2318/2014'
  enrolment_year       integer CHECK (enrolment_year BETWEEN 1950 AND 2100),
  bar_association      text,                        -- as entered, e.g. 'Pune Bar Association'
  bar_association_id   uuid REFERENCES bar_associations(id) ON DELETE SET NULL,
  primary_court_id     uuid REFERENCES courts(id) ON DELETE SET NULL,
  chamber_address      text,
  practice_areas       text[] NOT NULL DEFAULT '{}',
  bio                  text,
  -- years_at_bar is computed at read time from enrolment_year (a generated column can't use the current date)
  available            boolean NOT NULL DEFAULT true,   -- "Available" / "In court"
  sos_responder        boolean NOT NULL DEFAULT true,   -- "Respond to nearby SOS"
  sos_radius_km        integer NOT NULL DEFAULT 10 CHECK (sos_radius_km BETWEEN 1 AND 10),
  open_to_work         boolean NOT NULL DEFAULT false,
  public_slug          text UNIQUE CHECK (public_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  stats_cases          integer NOT NULL DEFAULT 0,
  stats_sos_responded  integer NOT NULL DEFAULT 0,
  stats_connections    integer NOT NULL DEFAULT 0,
  verified_at          timestamptz,
  suspended_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX advocate_profiles_status_idx ON advocate_profiles (status);
CREATE INDEX advocate_profiles_practice_areas_gin ON advocate_profiles USING gin (practice_areas);
CREATE INDEX advocate_profiles_primary_court_idx ON advocate_profiles (primary_court_id);

CREATE TABLE verification_submissions (
  id                   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id          uuid NOT NULL REFERENCES advocate_profiles(user_id) ON DELETE CASCADE,
  photo_file_id        uuid REFERENCES files(id) ON DELETE SET NULL,
  certificate_file_id  uuid REFERENCES files(id) ON DELETE SET NULL,
  id_front_file_id     uuid REFERENCES files(id) ON DELETE SET NULL,
  id_back_file_id      uuid REFERENCES files(id) ON DELETE SET NULL,
  details              jsonb,                       -- step 2: rollName, stateBarCouncil, enrolmentNo, ...
  status               text NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft', 'submitted', 'in_review', 'approved', 'rejected')),
  submitted_at         timestamptz,
  reviewer_id          uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  reviewed_at          timestamptz,
  reject_reason        text,
  fields_to_fix        text[] NOT NULL DEFAULT '{}',
  roll_check           jsonb,                       -- { source, matchedName, checkedAt }
  file_hashes          jsonb,                       -- kept after the files are purged (180 days)
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX verification_submissions_one_open ON verification_submissions (advocate_id)
  WHERE status IN ('draft', 'submitted', 'in_review');
CREATE INDEX verification_submissions_queue_idx ON verification_submissions (status, submitted_at);

CREATE TABLE digital_ids (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id  uuid NOT NULL REFERENCES advocate_profiles(user_id) ON DELETE CASCADE,
  id_number    text NOT NULL UNIQUE,
  qr_token     text NOT NULL UNIQUE,
  issued_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX digital_ids_one_active ON digital_ids (advocate_id) WHERE revoked_at IS NULL;

-- Live copy is in Redis GEO (30 min TTL); this table is the fallback and the audit trail.
CREATE TABLE advocate_locations (
  advocate_id  uuid PRIMARY KEY REFERENCES advocate_profiles(user_id) ON DELETE CASCADE,
  location     geography(Point, 4326) NOT NULL,
  accuracy_m   real,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX advocate_locations_location_gix ON advocate_locations USING gist (location);

-- =============================================================================
-- 5.3 Emergency SOS
-- =============================================================================

CREATE SEQUENCE sos_incident_code_seq;

CREATE TABLE sos_incidents (
  id                       uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  code                     text NOT NULL UNIQUE DEFAULT
                             ('SOS-' || to_char(now() AT TIME ZONE 'Asia/Kolkata', 'YYYY') || '-' ||
                              lpad(nextval('sos_incident_code_seq')::text, 6, '0')),
  raised_by                uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category                 char(1) NOT NULL CHECK (category IN ('A', 'B')),   -- A: 30 min, B: 1 h
  status                   text NOT NULL DEFAULT 'countdown'
                             CHECK (status IN ('countdown', 'active', 'responding', 'resolved', 'cancelled', 'false_alert')),
  location                 geography(Point, 4326) NOT NULL,
  accuracy_m               real,
  address_text             text,
  current_band_km          integer CHECK (current_band_km IN (2, 5, 10)),
  countdown_ends_at        timestamptz NOT NULL,
  activated_at             timestamptz,
  first_accept_at          timestamptz,
  first_reach_at           timestamptz,
  last_activity_at         timestamptz NOT NULL DEFAULT now(),  -- drives the 6 h auto-close
  cancelled_at             timestamptz,
  cancel_reason            text,
  resolved_at              timestamptz,
  resolution               text CHECK (resolution IN ('marked_safe', 'timed_out', 'admin_closed')),
  sent_via_sms             boolean NOT NULL DEFAULT false,
  share_live_location      boolean NOT NULL DEFAULT true,
  report_file_id           uuid REFERENCES files(id) ON DELETE SET NULL,
  false_alert_reported_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  false_alert_reported_at  timestamptz,
  false_alert_reviewed_by  uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sos_incidents_resolution CHECK ((status = 'resolved') = (resolution IS NOT NULL))
);
-- One open SOS per user (409 SOS_ALREADY_ACTIVE).
CREATE UNIQUE INDEX sos_incidents_one_open_per_user ON sos_incidents (raised_by)
  WHERE status IN ('countdown', 'active', 'responding');
CREATE INDEX sos_incidents_open_idx ON sos_incidents (status, last_activity_at)
  WHERE status IN ('countdown', 'active', 'responding');
CREATE INDEX sos_incidents_location_gix ON sos_incidents USING gist (location);
CREATE INDEX sos_incidents_raised_by_idx ON sos_incidents (raised_by, created_at DESC);

-- Partitioned by month; retention is 90 days (old partitions are dropped).
CREATE TABLE sos_location_points (
  id           uuid NOT NULL DEFAULT uuid_generate_v7(),
  incident_id  uuid NOT NULL REFERENCES sos_incidents(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,   -- requester or responder
  location     geography(Point, 4326) NOT NULL,
  accuracy_m   real,
  recorded_at  timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, recorded_at)
) PARTITION BY RANGE (recorded_at);
CREATE TABLE sos_location_points_default PARTITION OF sos_location_points DEFAULT;
CREATE INDEX sos_location_points_incident_idx ON sos_location_points (incident_id, recorded_at);

-- Creates monthly partitions from the current month up to `months_ahead` months ahead.
-- Called by a monthly worker job; safe to run repeatedly.
CREATE FUNCTION ensure_sos_location_partitions(months_ahead integer DEFAULT 2) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  m date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
  i integer;
  part text;
BEGIN
  FOR i IN 0..months_ahead LOOP
    part := 'sos_location_points_' || to_char(m + make_interval(months => i), 'YYYY_MM');
    IF to_regclass(part) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE %I PARTITION OF sos_location_points FOR VALUES FROM (%L) TO (%L)',
        part, (m + make_interval(months => i))::timestamptz, (m + make_interval(months => i + 1))::timestamptz);
    END IF;
  END LOOP;
END;
$$;
SELECT ensure_sos_location_partitions(2);

CREATE TABLE sos_responders (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  incident_id    uuid NOT NULL REFERENCES sos_incidents(id) ON DELETE CASCADE,
  advocate_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  band_km        integer NOT NULL CHECK (band_km IN (2, 5, 10)),
  distance_km    numeric(6, 2),
  status         text NOT NULL DEFAULT 'notified'
                   CHECK (status IN ('notified', 'seen', 'accepted', 'declined', 'on_the_way', 'reached', 'withdrawn')),
  notified_at    timestamptz NOT NULL DEFAULT now(),
  seen_at        timestamptz,
  accepted_at    timestamptz,
  declined_at    timestamptz,
  on_the_way_at  timestamptz,
  reached_at     timestamptz,
  reach_confirmed boolean NOT NULL DEFAULT false,   -- within 150 m of the requester's last point
  withdrawn_at   timestamptz,
  withdraw_reason text,
  eta_sec        integer,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (incident_id, advocate_id)
);
CREATE INDEX sos_responders_advocate_status_idx ON sos_responders (advocate_id, status);

-- The incident report timeline; also stores SMS delivery reports.
CREATE TABLE sos_events (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  incident_id  uuid NOT NULL REFERENCES sos_incidents(id) ON DELETE CASCADE,
  type         text NOT NULL,                     -- e.g. 'created', 'activated', 'band_widened', 'sms_delivered'
  actor_id     uuid,                              -- user id; NULL = system
  data         jsonb NOT NULL DEFAULT '{}',
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sos_events_incident_idx ON sos_events (incident_id, at);

CREATE TABLE trusted_contacts (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name             text NOT NULL,
  relation         text,
  phone_e164       text NOT NULL,                 -- [encrypted]
  phone_hash       text NOT NULL,                 -- HMAC-SHA256 of the E.164 number, for dedupe and linking
  contact_group    text,                          -- 'Family', 'Colleagues', ...
  sms_enabled      boolean NOT NULL DEFAULT true,
  linked_user_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  sort             integer NOT NULL DEFAULT 0,
  consent_sms_sent_at timestamptz,                -- first "you are a trusted contact" notice
  opted_out_at     timestamptz,                   -- replied STOP
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, phone_hash)
);
CREATE INDEX trusted_contacts_user_idx ON trusted_contacts (user_id, sort);
CREATE INDEX trusted_contacts_phone_hash_idx ON trusted_contacts (phone_hash);

CREATE TABLE sos_settings (
  user_id                 uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  countdown_sec           integer NOT NULL DEFAULT 5 CHECK (countdown_sec BETWEEN 3 AND 15),
  default_category        char(1) NOT NULL DEFAULT 'A' CHECK (default_category IN ('A', 'B')),
  sms_fallback            boolean NOT NULL DEFAULT true,
  share_live_location     boolean NOT NULL DEFAULT true,
  critical_alerts         boolean NOT NULL DEFAULT true,
  notify_bar_association  boolean NOT NULL DEFAULT true,
  sos_suspended_at        timestamptz,            -- repeat false alerts
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

-- =============================================================================
-- 5.4 Cases, diary and documents
-- =============================================================================

CREATE TABLE cases (
  id                       uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id              uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title                    text NOT NULL,
  case_no                  text,
  cnr                      char(16) CHECK (cnr ~ '^[A-Z0-9]{16}$'),
  court_id                 uuid REFERENCES courts(id) ON DELETE SET NULL,
  courtroom                text,
  judge                    text,
  case_type                text CHECK (case_type IN ('civil', 'criminal', 'family', 'property', 'consumer', 'labour', 'other')),
  act                      text,
  stage                    text,
  opponent                 text,
  filed_on                 date,
  next_hearing_on          date,                  -- maintained from hearings
  disposed                 boolean NOT NULL DEFAULT false,
  shared_with_client       boolean NOT NULL DEFAULT true,
  fees_shared_with_client  boolean NOT NULL DEFAULT false,
  client_user_id           uuid REFERENCES users(id) ON DELETE SET NULL,
  client_name              text,
  client_phone             text CHECK (client_phone ~ '^\+[1-9][0-9]{7,14}$'),
  client_invited_at        timestamptz,
  deleted_at               timestamptz,            -- 30-day restore window
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX cases_advocate_next_hearing_idx ON cases (advocate_id, next_hearing_on) WHERE deleted_at IS NULL;
CREATE INDEX cases_client_user_idx ON cases (client_user_id) WHERE deleted_at IS NULL;
CREATE INDEX cases_client_phone_idx ON cases (client_phone) WHERE client_user_id IS NULL;  -- link on client signup
CREATE INDEX cases_title_trgm ON cases USING gin (title gin_trgm_ops);
CREATE UNIQUE INDEX cases_advocate_cnr_key ON cases (advocate_id, cnr) WHERE cnr IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE hearings (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  case_id     uuid NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  date        date NOT NULL,
  purpose     text,
  outcome     text,
  courtroom   text,
  item_no     integer,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hearings_case_date_idx ON hearings (case_id, date);
CREATE INDEX hearings_date_idx ON hearings (date);

CREATE TABLE case_notes (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  case_id     uuid NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body        text NOT NULL,                       -- [encrypted]
  internal    boolean NOT NULL DEFAULT true,        -- internal notes never reach the client
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX case_notes_case_idx ON case_notes (case_id, created_at DESC);

CREATE TABLE fee_entries (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  case_id       uuid NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  date          date NOT NULL,
  label         text NOT NULL,
  amount_paise  bigint NOT NULL CHECK (amount_paise > 0),
  received      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fee_entries_case_idx ON fee_entries (case_id, date DESC);

CREATE TABLE documents (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  owner_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  case_id     uuid REFERENCES cases(id) ON DELETE SET NULL,
  file_id     uuid NOT NULL UNIQUE REFERENCES files(id) ON DELETE RESTRICT,
  name        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('pdf', 'img', 'docx', 'audio', 'video', 'other')),
  folder      text NOT NULL DEFAULT 'Pleadings' CHECK (folder IN ('Pleadings', 'Orders', 'Evidence', 'Receipts', 'Other')),
  access      text NOT NULL DEFAULT 'private' CHECK (access IN ('private', 'client', 'evidence')),
  pages       integer,
  size_bytes  bigint NOT NULL CHECK (size_bytes >= 0),
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_owner_idx ON documents (owner_id, folder) WHERE deleted_at IS NULL;
CREATE INDEX documents_case_access_idx ON documents (case_id, access) WHERE deleted_at IS NULL;

CREATE TABLE diary_events (
  id                 uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  case_id            uuid REFERENCES cases(id) ON DELETE CASCADE,
  hearing_id         uuid UNIQUE REFERENCES hearings(id) ON DELETE CASCADE,  -- set for kind = 'hearing'
  kind               text NOT NULL CHECK (kind IN ('hearing', 'appointment', 'reminder', 'holiday')),
  title              text NOT NULL,
  starts_at          timestamptz NOT NULL,
  duration_min       integer CHECK (duration_min > 0),
  place              text,
  note               text,
  remind_before_min  integer[] NOT NULL DEFAULT '{}',
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX diary_events_advocate_starts_idx ON diary_events (advocate_id, starts_at);

CREATE TABLE cnr_watches (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cnr              char(16) NOT NULL CHECK (cnr ~ '^[A-Z0-9]{16}$'),
  last_status      jsonb,
  last_fetched_at  timestamptz,
  changed_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (advocate_id, cnr)
);

-- A rule's period is either days (e.g. 90 days) or calendar months (e.g. 3 years = 36 months),
-- because the Limitation Act counts months and years by the calendar, not as fixed day counts.
CREATE TABLE limitation_rules (
  id                     uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  code                   text NOT NULL UNIQUE,      -- 'LA-ART-116A'
  title                  text NOT NULL,
  statute_ref            text NOT NULL,             -- 'Limitation Act 1963, Art. 116(a)'
  days                   integer CHECK (days > 0),
  months                 integer CHECK (months > 0),
  start_event            text,
  copy_time_excludable   boolean NOT NULL DEFAULT false,  -- s.12(2)
  notes                  text,
  is_active              boolean NOT NULL DEFAULT true,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT limitation_rules_one_period CHECK ((days IS NULL) <> (months IS NULL))
);

CREATE TABLE limitation_calcs (
  id                uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  case_id           uuid REFERENCES cases(id) ON DELETE SET NULL,
  rule_code         text NOT NULL REFERENCES limitation_rules(code) ON UPDATE CASCADE,
  court_id          uuid REFERENCES courts(id) ON DELETE SET NULL,
  order_date        date NOT NULL,
  copy_applied_on   date,
  copy_received_on  date,
  last_date         date NOT NULL,
  breakdown         jsonb NOT NULL DEFAULT '[]',
  reviewed_ack      boolean NOT NULL DEFAULT false,
  reminders_at      date[] NOT NULL DEFAULT '{}',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT limitation_calcs_copy_dates CHECK (copy_received_on IS NULL OR copy_applied_on IS NULL OR copy_received_on >= copy_applied_on)
);
CREATE INDEX limitation_calcs_advocate_idx ON limitation_calcs (advocate_id, last_date);

-- NULL court_id + state = state-wide holiday; NULL court_id + NULL state = nationwide.
CREATE TABLE court_holidays (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  court_id    uuid REFERENCES courts(id) ON DELETE CASCADE,
  state       text,
  date        date NOT NULL,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (court_id, state, date)
);
CREATE INDEX court_holidays_date_idx ON court_holidays (date);

CREATE TABLE display_board_snapshots (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  court_id      uuid NOT NULL REFERENCES courts(id) ON DELETE CASCADE,
  hall          text NOT NULL,
  current_item  integer,
  judge         text,
  fetched_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX display_board_snapshots_latest_idx ON display_board_snapshots (court_id, hall, fetched_at DESC);

CREATE TABLE consultation_requests (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  client_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  advocate_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  matter_type     text NOT NULL,
  description     text,
  preferred_mode  text NOT NULL CHECK (preferred_mode IN ('in_person', 'call', 'video', 'chat')),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'withdrawn')),
  distance_km     numeric(6, 2),
  decline_reason  text,
  responded_at    timestamptz,
  chat_thread_id  uuid,                             -- FK added after chat_threads
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT consultation_requests_not_self CHECK (client_id <> advocate_id)
);
CREATE INDEX consultation_requests_advocate_idx ON consultation_requests (advocate_id, status, created_at DESC);
CREATE INDEX consultation_requests_client_idx ON consultation_requests (client_id, status, created_at DESC);
CREATE UNIQUE INDEX consultation_requests_one_pending ON consultation_requests (client_id, advocate_id)
  WHERE status = 'pending';

-- =============================================================================
-- 5.5 Chat
-- =============================================================================

CREATE TABLE chat_threads (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  kind             text NOT NULL CHECK (kind IN ('direct', 'group', 'sos', 'consultation')),
  title            text,
  direct_key       text UNIQUE,                     -- '{smallerUserId}:{largerUserId}' for direct threads
  sos_incident_id  uuid UNIQUE REFERENCES sos_incidents(id) ON DELETE CASCADE,
  consultation_id  uuid UNIQUE REFERENCES consultation_requests(id) ON DELETE SET NULL,
  created_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  last_message_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chat_threads_direct_key CHECK ((kind = 'direct') = (direct_key IS NOT NULL)),
  CONSTRAINT chat_threads_sos_link CHECK (kind <> 'sos' OR sos_incident_id IS NOT NULL)
);

ALTER TABLE consultation_requests ADD CONSTRAINT consultation_requests_chat_thread_fk
  FOREIGN KEY (chat_thread_id) REFERENCES chat_threads(id) ON DELETE SET NULL;

CREATE TABLE chat_members (
  thread_id             uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  user_id               uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role                  text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
  last_read_message_id  uuid,
  muted_until           timestamptz,
  joined_at             timestamptz NOT NULL DEFAULT now(),
  left_at               timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, user_id)
);
CREATE INDEX chat_members_user_idx ON chat_members (user_id) WHERE left_at IS NULL;

CREATE TABLE messages (
  id             uuid PRIMARY KEY DEFAULT uuid_generate_v7(),   -- v7 ids page in time order
  thread_id      uuid NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  sender_id      uuid REFERENCES users(id) ON DELETE SET NULL,  -- NULL for system messages
  client_msg_id  text,                                          -- idempotency for retries
  kind           text NOT NULL CHECK (kind IN ('text', 'voice', 'location', 'file', 'system')),
  body           text,
  file_id        uuid REFERENCES files(id) ON DELETE SET NULL,
  location       geography(Point, 4326),
  duration_sec   integer,
  reply_to       uuid REFERENCES messages(id) ON DELETE SET NULL,
  edited_at      timestamptz,
  deleted_at     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT messages_system_sender CHECK ((kind = 'system') = (sender_id IS NULL)),
  UNIQUE (thread_id, sender_id, client_msg_id)
);
CREATE INDEX messages_thread_page_idx ON messages (thread_id, id DESC);

-- =============================================================================
-- 5.6 Network, proxy and careers
-- =============================================================================

CREATE TABLE posts (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  author_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body            text,
  tags            text[] NOT NULL DEFAULT '{}',
  media_file_ids  uuid[] NOT NULL DEFAULT '{}',
  is_video        boolean NOT NULL DEFAULT false,   -- Premium only
  visibility      text NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'connections')),
  court_id        uuid REFERENCES courts(id) ON DELETE SET NULL,
  like_count      integer NOT NULL DEFAULT 0 CHECK (like_count >= 0),
  comment_count   integer NOT NULL DEFAULT 0 CHECK (comment_count >= 0),
  status          text NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'hidden', 'removed')),
  deleted_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT posts_has_content CHECK (body IS NOT NULL OR cardinality(media_file_ids) > 0)
);
CREATE INDEX posts_status_created_idx ON posts (status, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX posts_tags_gin ON posts USING gin (tags);
CREATE INDEX posts_author_idx ON posts (author_id, created_at DESC);
CREATE INDEX posts_court_idx ON posts (court_id, created_at DESC);

CREATE TABLE post_likes (
  post_id     uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, user_id)
);
CREATE INDEX post_likes_user_idx ON post_likes (user_id);

CREATE TABLE post_comments (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  post_id     uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  author_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body        text NOT NULL,
  status      text NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'hidden', 'removed')),
  deleted_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX post_comments_post_idx ON post_comments (post_id, id);

CREATE TABLE post_saves (
  post_id     uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, user_id)
);
CREATE INDEX post_saves_user_idx ON post_saves (user_id, created_at DESC);

CREATE TABLE follows (
  follower_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followee_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (follower_id, followee_id),
  CONSTRAINT follows_not_self CHECK (follower_id <> followee_id)
);
CREATE INDEX follows_followee_idx ON follows (followee_id);

CREATE TABLE connections (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  requester_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined')),
  responded_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT connections_not_self CHECK (requester_id <> addressee_id)
);
CREATE UNIQUE INDEX connections_pair_key ON connections
  (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id));
CREATE INDEX connections_addressee_idx ON connections (addressee_id, status);

CREATE TABLE blocks (
  blocker_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id),
  CONSTRAINT blocks_not_self CHECK (blocker_id <> blocked_id)
);
CREATE INDEX blocks_blocked_idx ON blocks (blocked_id);

CREATE TABLE reports (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  reporter_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type  text NOT NULL CHECK (target_type IN ('user', 'advocate', 'post', 'comment', 'job', 'message', 'sos')),
  target_id    uuid NOT NULL,
  reason       text NOT NULL,
  note         text,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'actioned', 'dismissed')),
  resolved_by  uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  resolution   text,
  resolved_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reporter_id, target_type, target_id)
);
CREATE INDEX reports_queue_idx ON reports (status, created_at);

CREATE TABLE proxy_requests (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  requested_by    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  court_id        uuid NOT NULL REFERENCES courts(id) ON DELETE RESTRICT,
  case_id         uuid REFERENCES cases(id) ON DELETE SET NULL,
  needed_at       timestamptz NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('pass_over', 'appearance', 'mention')),
  matter          text NOT NULL,
  item_no         integer,
  instructions    text,
  fee_paise       bigint CHECK (fee_paise > 0),     -- NULL = mutual favour; settled outside the app
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'completed', 'cancelled', 'expired')),
  accepted_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  accepted_at     timestamptz,
  completed_at    timestamptz,
  cancelled_at    timestamptz,
  notified_count  integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT proxy_requests_accepted CHECK (status NOT IN ('accepted', 'completed') OR accepted_by IS NOT NULL),
  CONSTRAINT proxy_requests_not_self CHECK (accepted_by IS NULL OR accepted_by <> requested_by)
);
CREATE INDEX proxy_requests_open_idx ON proxy_requests (court_id, needed_at) WHERE status = 'open';
CREATE INDEX proxy_requests_requested_by_idx ON proxy_requests (requested_by, created_at DESC);
CREATE INDEX proxy_requests_accepted_by_idx ON proxy_requests (accepted_by, created_at DESC);

CREATE TABLE jobs (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  posted_by        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_name         text NOT NULL,
  title            text NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('full_time', 'internship', 'associate')),
  location         text,
  pay_text         text,
  experience_text  text,
  practice_areas   text[] NOT NULL DEFAULT '{}',
  description      text NOT NULL,
  status           text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'live', 'closed', 'rejected')),
  reviewed_by      uuid REFERENCES admin_users(id) ON DELETE SET NULL,
  reject_reason    text,
  applicant_count  integer NOT NULL DEFAULT 0,
  deleted_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_list_idx ON jobs (status, kind, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX jobs_posted_by_idx ON jobs (posted_by, created_at DESC);

CREATE TABLE job_applications (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  job_id          uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  applicant_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resume_file_id  uuid REFERENCES files(id) ON DELETE SET NULL,
  note            text,
  status          text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'shortlisted', 'rejected', 'hired', 'withdrawn')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, applicant_id)
);
CREATE INDEX job_applications_applicant_idx ON job_applications (applicant_id, created_at DESC);

CREATE TABLE resumes (
  advocate_id  uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  file_id      uuid NOT NULL REFERENCES files(id) ON DELETE RESTRICT,
  visibility   text NOT NULL DEFAULT 'only_me' CHECK (visibility IN ('only_me', 'verified', 'everyone')),
  share_slug   text UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- =============================================================================
-- 5.7 Content, Premium and notifications
-- =============================================================================

CREATE TABLE legal_updates (
  id            uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  title         text NOT NULL,
  category      text NOT NULL,
  source        text NOT NULL,                     -- 'Advo360 Editorial', 'Pune Bar Association'
  excerpt       text,
  body_md       text NOT NULL,
  published_at  timestamptz,
  read_mins     integer,
  court         text,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX legal_updates_published_idx ON legal_updates (category, published_at DESC) WHERE status = 'published';

CREATE TABLE bare_acts (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  name        text NOT NULL UNIQUE,
  short_name  text,
  year        integer,
  sections    integer,
  is_new      boolean NOT NULL DEFAULT false,
  replaces    text,                                -- 'Indian Penal Code, 1860'
  file_id     uuid REFERENCES files(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bare_acts_name_trgm ON bare_acts USING gin (name gin_trgm_ops);

CREATE TABLE bookmarks (
  id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type  text NOT NULL CHECK (target_type IN ('legal_update', 'bare_act', 'post')),
  target_id    uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, target_type, target_id)
);

CREATE TABLE subscriptions (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id             uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id          text NOT NULL CHECK (product_id IN ('premium_monthly', 'premium_yearly')),
  store               text NOT NULL CHECK (store IN ('play', 'app_store')),
  original_txn_id     text NOT NULL,             -- Apple originalTransactionId / Play purchaseToken
  status              text NOT NULL CHECK (status IN ('active', 'grace', 'expired', 'cancelled', 'refunded')),
  current_period_end  timestamptz,
  auto_renew          boolean,
  raw                 jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store, original_txn_id)
);
CREATE INDEX subscriptions_user_idx ON subscriptions (user_id, current_period_end DESC);

-- Store webhook idempotency (App Store notificationUUID / Play RTDN messageId).
CREATE TABLE store_notifications (
  id               uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  store            text NOT NULL CHECK (store IN ('play', 'app_store')),
  notification_id  text NOT NULL,
  type             text NOT NULL,
  subtype          text,
  original_txn_id  text,
  processed_at     timestamptz,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store, notification_id)
);

CREATE TABLE broadcast_lists (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            text NOT NULL,
  source_file_id  uuid REFERENCES files(id) ON DELETE SET NULL,
  import_status   text NOT NULL DEFAULT 'queued' CHECK (import_status IN ('queued', 'processing', 'completed', 'failed')),
  import_errors   jsonb NOT NULL DEFAULT '[]',   -- [{ row, value, message }]
  imported_at     timestamptz,
  total           integer,
  valid           integer,
  duplicates      integer,
  invalid         integer,
  no_consent      integer,
  deleted_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX broadcast_lists_advocate_idx ON broadcast_lists (advocate_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE broadcast_recipients (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  list_id     uuid NOT NULL REFERENCES broadcast_lists(id) ON DELETE CASCADE,
  name        text,
  phone_e164  text NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  consent_at  timestamptz,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'opted_out')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (list_id, phone_e164)
);

CREATE TABLE broadcasts (
  id                  uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  advocate_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  list_id             uuid NOT NULL REFERENCES broadcast_lists(id) ON DELETE CASCADE,
  message             text NOT NULL,
  attachment_file_id  uuid REFERENCES files(id) ON DELETE SET NULL,
  shared_at           timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX broadcasts_advocate_idx ON broadcasts (advocate_id, shared_at DESC);

CREATE TABLE notifications (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        text NOT NULL,                     -- 'sos.incoming', 'hearing.reminder', ...
  title       text NOT NULL,
  body        text,
  data        jsonb NOT NULL DEFAULT '{}',
  deep_link   text,                              -- 'advo360://sos/<id>'
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_page_idx ON notifications (user_id, id DESC);
CREATE INDEX notifications_user_unread_idx ON notifications (user_id) WHERE read_at IS NULL;

CREATE TABLE notification_prefs (
  id          uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        text NOT NULL,
  push        boolean NOT NULL DEFAULT true,
  sms         boolean NOT NULL DEFAULT false,
  email       boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, type)
);

-- =============================================================================
-- updated_at triggers (every base table that has the column)
-- =============================================================================
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT c.table_name
    FROM information_schema.columns c
    JOIN pg_class rel ON rel.relname = c.table_name AND rel.relkind IN ('r', 'p')
    JOIN pg_namespace ns ON ns.oid = rel.relnamespace AND ns.nspname = c.table_schema
    WHERE c.table_schema = 'public' AND c.column_name = 'updated_at'
      AND NOT rel.relispartition
  LOOP
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
      t || '_set_updated_at', t);
  END LOOP;
END;
$$;
