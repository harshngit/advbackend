-- =============================================================================
-- Module 16a: chat (plans/16-chat.md, final decisions 17 Dec).
-- Additive only and safe to run twice.
--   1. messages CHECK: a message may lose its sender (account purge sets sender_id null); the 001
--      rule ((kind = 'system') = (sender_id IS NULL)) made that purge fail.
--   2. messages.body_encrypted (user text is stored encrypted; system lines are plain) and
--      messages.deleted_by (sender = deleted for everyone; null with deleted_at = moderator / purge).
--   3. chat_threads.pair_key: one consultation thread per client + advocate.
--   4. notifications.in_list = false: push-only rows (chat), never in the bell list or its count.
--   5. Backfill: a thread for every pair with an already accepted consultation.
-- =============================================================================

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_system_sender') THEN
    ALTER TABLE messages DROP CONSTRAINT messages_system_sender;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'messages_system_no_sender') THEN
    ALTER TABLE messages ADD CONSTRAINT messages_system_no_sender
      CHECK (kind <> 'system' OR sender_id IS NULL) NOT VALID;
  END IF;
END $$;

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS body_encrypted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_by     uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS messages_sender_idx ON messages (sender_id) WHERE sender_id IS NOT NULL;

ALTER TABLE chat_threads ADD COLUMN IF NOT EXISTS pair_key text;
CREATE UNIQUE INDEX IF NOT EXISTS chat_threads_pair_key_idx ON chat_threads (pair_key)
  WHERE pair_key IS NOT NULL;
-- New direct chats per advocate per day.
CREATE INDEX IF NOT EXISTS chat_threads_created_by_idx ON chat_threads (created_by, created_at)
  WHERE kind = 'direct';

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS in_list boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS notifications_hidden_idx ON notifications (created_at) WHERE NOT in_list;

-- Backfill. `cancelled` is only reachable from `accepted`.
INSERT INTO chat_threads (kind, pair_key, consultation_id, created_by)
SELECT DISTINCT ON (c.client_id, c.advocate_id)
       'consultation', c.client_id || ':' || c.advocate_id, c.id, c.advocate_id
  FROM consultation_requests c
 WHERE c.status IN ('accepted', 'completed', 'no_show', 'cancelled')
   AND NOT EXISTS (SELECT 1 FROM chat_threads t
                    WHERE t.pair_key = c.client_id || ':' || c.advocate_id)
 ORDER BY c.client_id, c.advocate_id, c.id
ON CONFLICT DO NOTHING;

INSERT INTO chat_members (thread_id, user_id)
SELECT t.id, u.id
  FROM chat_threads t
  JOIN users u ON u.id::text IN (split_part(t.pair_key, ':', 1), split_part(t.pair_key, ':', 2))
 WHERE t.pair_key IS NOT NULL
ON CONFLICT DO NOTHING;

WITH line AS (
  INSERT INTO messages (thread_id, kind, body)
  SELECT t.id, 'system', 'Consultation accepted'
    FROM chat_threads t
   WHERE t.pair_key IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id)
  RETURNING thread_id, created_at
)
UPDATE chat_threads t SET last_message_at = line.created_at FROM line WHERE line.thread_id = t.id;

UPDATE consultation_requests c
   SET chat_thread_id = t.id
  FROM chat_threads t
 WHERE t.pair_key = c.client_id || ':' || c.advocate_id
   AND c.chat_thread_id IS NULL
   AND c.status IN ('accepted', 'completed', 'no_show', 'cancelled');
