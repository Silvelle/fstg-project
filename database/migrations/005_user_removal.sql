\set ON_ERROR_STOP on
BEGIN;
SELECT pg_advisory_xact_lock(724005);

-- A removed account keeps its row (requests and history reference it), so its
-- approval position must stop blocking the department's active approvers.
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_department_approval_order_key;
CREATE UNIQUE INDEX IF NOT EXISTS users_active_approval_order
    ON public.users (department, approval_order) WHERE is_active;

COMMIT;
