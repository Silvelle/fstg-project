\set ON_ERROR_STOP on
BEGIN;
SELECT pg_advisory_xact_lock(724004);

-- Accounts created by an administrator start with a one-time password
-- that the employee must replace at first sign-in.
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;

COMMIT;
