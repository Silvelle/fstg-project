\set ON_ERROR_STOP on
BEGIN;
SELECT pg_advisory_xact_lock(724003);

CREATE SCHEMA IF NOT EXISTS workflow;
CREATE TABLE IF NOT EXISTS workflow.catalog (
    kind text NOT NULL CHECK (kind IN ('address','cargo','counterparty')),
    name varchar(250) NOT NULL,
    active boolean NOT NULL DEFAULT true,
    PRIMARY KEY (kind,name)
);

-- Preserve the values already used by the local installation during upgrade.
INSERT INTO workflow.catalog(kind,name)
SELECT 'address',origin_address FROM transport_requests WHERE length(origin_address) BETWEEN 1 AND 250
UNION SELECT 'address',destination_address FROM transport_requests WHERE length(destination_address) BETWEEN 1 AND 250
UNION SELECT 'cargo',cargo_type FROM transport_requests WHERE length(cargo_type) BETWEEN 1 AND 250
UNION SELECT 'counterparty',counterparty_name FROM transport_requests WHERE length(counterparty_name) BETWEEN 1 AND 250
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION workflow.check_catalog() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status='submitted' AND OLD.status IN ('draft','rework') AND EXISTS (
        SELECT 1 FROM (VALUES ('address',NEW.origin_address),('address',NEW.destination_address),
          ('cargo',NEW.cargo_type),('counterparty',NEW.counterparty_name)) AS required(kind,name)
        WHERE NOT EXISTS (SELECT 1 FROM workflow.catalog c WHERE c.kind=required.kind AND c.name=required.name AND c.active)
    ) THEN
        RAISE EXCEPTION 'Choose active addresses, cargo type and counterparty from the directories';
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER submit_catalog_guard BEFORE UPDATE ON transport_requests
FOR EACH ROW EXECUTE FUNCTION workflow.check_catalog();

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS retry_after timestamptz;
COMMIT;
