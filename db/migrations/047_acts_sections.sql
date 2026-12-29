-- Module 17-7: sections in a case + bare acts (India Code via eCourtsIndia). Additive, safe to run
-- twice. Everything is cached and shared: a section is paid for once for all users per corpus
-- version (acts/status, free).

-- GET /case/{cnr}/provisions, per CNR + the court record's last change.
CREATE TABLE IF NOT EXISTS court_case_provisions (
  cnr                 text PRIMARY KEY CHECK (cnr ~ '^[A-Z]{4}[0-9]{12}$'),
  provider_updated_at text,
  data                jsonb NOT NULL,
  sections_charged    integer NOT NULL DEFAULT 0,
  fetched_at          timestamptz NOT NULL DEFAULT now()
);

-- One section of an act (never purged; a new corpus version is a new row).
CREATE TABLE IF NOT EXISTS act_sections (
  act_key         text NOT NULL,
  unit            text NOT NULL,
  number          text NOT NULL,
  corpus_version  text NOT NULL,
  data            jsonb NOT NULL,
  fetched_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (act_key, unit, number, corpus_version)
);

-- Act name → key, section search and old ↔ new equivalents, per normalised query + corpus.
CREATE TABLE IF NOT EXISTS act_lookups (
  kind            text NOT NULL CHECK (kind IN ('resolve', 'search', 'equivalents')),
  query_hash      text NOT NULL CHECK (query_hash ~ '^[0-9a-f]{64}$'),
  corpus_version  text NOT NULL,
  query           jsonb NOT NULL,
  data            jsonb,
  fetched_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, query_hash, corpus_version)
);
