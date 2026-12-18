-- Module 18c: follows, connections, suggestions. Additive, safe to run twice.
-- Tables follows / connections exist since 001 (pair-unique + addressee indexes too).
CREATE INDEX IF NOT EXISTS follows_follower_created_idx ON follows (follower_id, created_at DESC);
CREATE INDEX IF NOT EXISTS follows_followee_created_idx ON follows (followee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS connections_requester_idx ON connections (requester_id, status);
