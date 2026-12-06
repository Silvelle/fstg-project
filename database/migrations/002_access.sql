\set ON_ERROR_STOP on
BEGIN;
SELECT pg_advisory_xact_lock(724002);

ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS failed_logins integer NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS locked_until timestamptz;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.sessions (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    user_id bigint NOT NULL REFERENCES public.users(user_id) ON DELETE CASCADE,
    last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON auth.sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_idle_idx ON auth.sessions(last_seen_at);

COMMIT;
