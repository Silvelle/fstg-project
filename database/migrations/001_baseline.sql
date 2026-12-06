-- АС ФЗТГ / PostgreSQL 16+ / UTF-8
BEGIN;
CREATE TABLE users (
    user_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    department varchar(150) NOT NULL,
    login varchar(100) NOT NULL UNIQUE,
    password_hash text NOT NULL,
    full_name varchar(250) NOT NULL,
    email varchar(254) NOT NULL,
    role varchar(20) NOT NULL CHECK (role IN ('dispatcher','approver','transport','admin')),
    is_active boolean NOT NULL DEFAULT true,
    approval_order integer ,
    CHECK ((role='approver' AND coalesce(approval_order,0) > 0) OR (role<>'approver' AND approval_order IS NULL)),
    UNIQUE (department, approval_order)
);

CREATE TABLE vehicles (
    vehicle_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    vehicle_type varchar(120) NOT NULL,
    plate_number varchar(20) NOT NULL UNIQUE,
    required_category varchar(3) NOT NULL,
    capacity_kg numeric(12,3) NOT NULL CHECK (capacity_kg > 0),
    capacity_m3 numeric(12,3) NOT NULL CHECK (capacity_m3 > 0),
    is_active boolean NOT NULL DEFAULT true
);

CREATE TABLE drivers (
    driver_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    full_name varchar(250) NOT NULL,
    phone varchar(30),
    license_number varchar(30) NOT NULL UNIQUE,
    is_active boolean NOT NULL DEFAULT true
);

CREATE TABLE driver_licenses (
    driver_id bigint NOT NULL REFERENCES drivers(driver_id),
    category varchar(3) NOT NULL ,
    PRIMARY KEY (driver_id, category)
);

CREATE TABLE transport_requests (
    request_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    registration_number varchar(20) NOT NULL UNIQUE,
    department varchar(150) NOT NULL,
    vehicle_id bigint REFERENCES vehicles(vehicle_id),
    driver_id bigint REFERENCES drivers(driver_id),
    created_by bigint NOT NULL REFERENCES users(user_id),
    counterparty_name varchar(250),
    origin_address text,
    destination_address text,
    cargo_type varchar(120),
    required_vehicle_type varchar(120),
    cargo_name varchar(250),
    weight_kg numeric(12,3) CHECK (weight_kg > 0),
    volume_m3 numeric(12,3) CHECK (volume_m3 > 0),
    special_conditions text,
    planned_pickup_at timestamptz,
    planned_delivery_at timestamptz,
    actual_pickup_at timestamptz,
    actual_delivery_at timestamptz,
    status varchar(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','rework','approved','rejected','assigned','in_transit','delivered','closed')),
    approval_cycle integer NOT NULL DEFAULT 0 CHECK (approval_cycle >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now() ,
    CHECK (planned_delivery_at > planned_pickup_at),
    CHECK (actual_delivery_at IS NULL OR (actual_pickup_at IS NOT NULL AND actual_delivery_at >= actual_pickup_at)),
    CHECK (origin_address IS NULL OR destination_address IS NULL OR origin_address <> destination_address),
    CHECK ((vehicle_id IS NULL) = (driver_id IS NULL))
);

CREATE TABLE approval_steps (
    approval_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id bigint NOT NULL REFERENCES transport_requests(request_id),
    cycle_no integer NOT NULL CHECK (cycle_no > 0),
    step_no integer NOT NULL CHECK (step_no > 0),
    approver_id bigint NOT NULL REFERENCES users(user_id),
    approver_name varchar(250) NOT NULL,
    decision varchar(20) NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','approved','rejected','rework')),
    comment text,
    decided_at timestamptz ,
    UNIQUE (request_id, cycle_no, step_no),
    CHECK ((decision = 'pending' AND decided_at IS NULL) OR (decision <> 'pending' AND decided_at IS NOT NULL)),
    CHECK (decision NOT IN ('rejected','rework') OR coalesce(length(btrim(comment)),0) >= 10)
);

CREATE TABLE documents (
    document_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id bigint NOT NULL REFERENCES transport_requests(request_id),
    uploaded_by bigint NOT NULL REFERENCES users(user_id),
    kind varchar(20) NOT NULL CHECK (kind IN ('accompanying','delivery_proof')),
    file_name varchar(255) NOT NULL,
    mime_type varchar(40) NOT NULL CHECK (mime_type IN ('application/pdf','image/jpeg','image/png')),
    file_data bytea NOT NULL,
    uploaded_at timestamptz NOT NULL DEFAULT now() ,
    CHECK (octet_length(file_data) BETWEEN 1 AND 10485760),
    CHECK (kind <> 'delivery_proof' OR mime_type IN ('application/pdf','image/jpeg'))
);

CREATE TABLE request_history (
    history_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id bigint NOT NULL REFERENCES transport_requests(request_id),
    changed_by bigint NOT NULL REFERENCES users(user_id),
    changed_at timestamptz NOT NULL DEFAULT now(),
    old_values jsonb,
    new_values jsonb NOT NULL
);

CREATE TABLE notifications (
    notification_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id bigint NOT NULL REFERENCES transport_requests(request_id),
    recipient_id bigint NOT NULL REFERENCES users(user_id),
    channel varchar(10) NOT NULL CHECK (channel IN ('email','in_app')),
    event_key varchar(100) NOT NULL,
    message text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    sent_at timestamptz,
    delivery_status varchar(12) NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending','sent','failed')) ,
    UNIQUE (request_id, recipient_id, channel, event_key)
);

-- [start, end): adjacent reservations are allowed, overlapping ones are not.
-- Singleton int8range gives exact ID equality with the built-in range GiST
-- operator class, so no btree_gist extension is needed.
ALTER TABLE transport_requests ADD CONSTRAINT no_vehicle_overlap
EXCLUDE USING gist (int8range(vehicle_id, vehicle_id, '[]') WITH &&, tstzrange(planned_pickup_at, planned_delivery_at, '[)') WITH &&)
WHERE (status IN ('assigned','in_transit','delivered'));
ALTER TABLE transport_requests ADD CONSTRAINT no_driver_overlap
EXCLUDE USING gist (int8range(driver_id, driver_id, '[]') WITH &&, tstzrange(planned_pickup_at, planned_delivery_at, '[)') WITH &&)
WHERE (status IN ('assigned','in_transit','delivered'));

CREATE INDEX requests_filters ON transport_requests (department, status, planned_pickup_at);
CREATE INDEX requests_created ON transport_requests (created_at);
CREATE INDEX requests_route ON transport_requests (origin_address, destination_address);
CREATE INDEX requests_counterparty ON transport_requests (counterparty_name);
CREATE INDEX requests_creator ON transport_requests (created_by);
CREATE INDEX requests_vehicle_type ON transport_requests (required_vehicle_type);
CREATE INDEX requests_cargo_type ON transport_requests (cargo_type);
CREATE INDEX history_request_time ON request_history (request_id, changed_at, history_id);
CREATE INDEX approval_inbox ON approval_steps (approver_id, decision, request_id);
CREATE INDEX notification_outbox ON notifications (created_at) WHERE delivery_status <> 'sent';
CREATE INDEX documents_request ON documents (request_id);
CREATE INDEX users_department ON users (department);
CREATE INDEX requests_driver ON transport_requests (driver_id);
CREATE INDEX requests_vehicle ON transport_requests (vehicle_id);

-- One PostgreSQL sequence per year, without a separate counter table.
-- The advisory lock protects concurrent first use of a new year's sequence.
CREATE FUNCTION next_registration_number() RETURNS text LANGUAGE plpgsql AS $$
DECLARE yr integer := extract(year FROM current_timestamp AT TIME ZONE 'Europe/Moscow'); n bigint; seq_name text;
BEGIN
    seq_name := 'request_numbers_' || yr;
    IF to_regclass(seq_name) IS NULL THEN
        PERFORM pg_advisory_xact_lock(67678, yr);
        EXECUTE format('CREATE SEQUENCE IF NOT EXISTS %I MAXVALUE 999999', seq_name);
    END IF;
    EXECUTE 'SELECT nextval($1::regclass)' INTO n USING seq_name;
    RETURN 'ЗТГ-' || yr || '-' || lpad(n::text, 6, '0');
END $$;
ALTER TABLE transport_requests ALTER COLUMN registration_number SET DEFAULT next_registration_number();

-- Each application transaction sets: SET LOCAL app.user_id = '...'.
-- Database login is a service account; end users never receive direct SQL access.
CREATE FUNCTION current_actor() RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE actor bigint;
BEGIN
    actor := nullif(current_setting('app.user_id',true),'')::bigint;
    IF actor IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE user_id=actor AND is_active) THEN
        RAISE EXCEPTION 'Active app.user_id is required';
    END IF;
    RETURN actor;
END $$;

CREATE FUNCTION validate_request() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v vehicles; actor bigint := current_actor(); actor_role text; actor_dept text;
BEGIN
    SELECT role, department INTO actor_role, actor_dept FROM users WHERE user_id=actor;
    IF TG_OP='INSERT' THEN
        IF actor_role <> 'dispatcher' OR NEW.created_by <> actor OR NEW.department <> actor_dept OR NEW.status <> 'draft' OR NEW.vehicle_id IS NOT NULL OR NEW.driver_id IS NOT NULL THEN
            RAISE EXCEPTION 'Only dispatcher may create own department draft';
        END IF;
    ELSE
        IF OLD.status='closed' THEN RAISE EXCEPTION 'Closed request is read-only'; END IF;
        IF (NEW.request_id,NEW.registration_number,NEW.created_by,NEW.department,NEW.created_at)
           IS DISTINCT FROM (OLD.request_id,OLD.registration_number,OLD.created_by,OLD.department,OLD.created_at) THEN
            RAISE EXCEPTION 'Request identity is immutable';
        END IF;
        IF OLD.status NOT IN ('draft','rework') AND
            (to_jsonb(NEW)-ARRAY['status','updated_at','actual_pickup_at','actual_delivery_at','approval_cycle','vehicle_id','driver_id'])
            IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','updated_at','actual_pickup_at','actual_delivery_at','approval_cycle','vehicle_id','driver_id']) THEN
            RAISE EXCEPTION 'Request details are locked after submission';
        END IF;
        IF (NEW.vehicle_id,NEW.driver_id) IS DISTINCT FROM (OLD.vehicle_id,OLD.driver_id)
        AND NOT (OLD.status='approved' AND NEW.status='assigned' AND actor_role='transport') THEN
            RAISE EXCEPTION 'Resources can only be set when assigning an approved request';
        END IF;
        IF OLD.status IN ('draft','rework') AND (actor <> OLD.created_by OR actor_role <> 'dispatcher') THEN
            RAISE EXCEPTION 'Only author can edit draft/rework';
        END IF;
        IF NEW.status <> OLD.status AND NOT (
            (OLD.status IN ('draft','rework') AND NEW.status='submitted') OR
            (OLD.status='submitted' AND NEW.status IN ('approved','rejected','rework')) OR
            (OLD.status='approved' AND NEW.status='assigned') OR
            (OLD.status='assigned' AND NEW.status='in_transit') OR
            (OLD.status='in_transit' AND NEW.status='delivered') OR
            (OLD.status='delivered' AND NEW.status='closed')) THEN
            RAISE EXCEPTION 'Illegal status transition: % -> %',OLD.status,NEW.status;
        END IF;
        IF OLD.status='submitted' AND NEW.status<>OLD.status AND actor_role<>'approver' THEN RAISE EXCEPTION 'Approver required'; END IF;
        IF OLD.status IN ('approved','assigned','in_transit','delivered') AND actor_role<>'transport' THEN RAISE EXCEPTION 'Transport specialist required'; END IF;
    END IF;
    IF NEW.status NOT IN ('draft','rework') THEN
        IF nullif(btrim(NEW.counterparty_name),'') IS NULL OR nullif(btrim(NEW.origin_address),'') IS NULL
        OR nullif(btrim(NEW.destination_address),'') IS NULL OR nullif(btrim(NEW.cargo_type),'') IS NULL
        OR nullif(btrim(NEW.required_vehicle_type),'') IS NULL OR nullif(btrim(NEW.cargo_name),'') IS NULL
        OR NEW.weight_kg IS NULL OR NEW.volume_m3 IS NULL OR NEW.planned_pickup_at IS NULL OR NEW.planned_delivery_at IS NULL THEN
            RAISE EXCEPTION 'Request has missing mandatory fields';
        END IF;
    END IF;
    IF NEW.status='submitted' AND (TG_OP='INSERT' OR OLD.status<>'submitted') THEN
        IF NEW.planned_pickup_at < now() OR (NEW.planned_pickup_at AT TIME ZONE 'Europe/Moscow')::date > (now() AT TIME ZONE 'Europe/Moscow')::date+90 THEN
            RAISE EXCEPTION 'Pickup must be within the next 90 calendar days';
        END IF;
        IF NOT EXISTS(SELECT 1 FROM vehicles WHERE is_active AND vehicle_type=NEW.required_vehicle_type
            AND capacity_kg>=NEW.weight_kg AND capacity_m3>=NEW.volume_m3) THEN RAISE EXCEPTION 'Type capacity exceeded or unknown vehicle type'; END IF;
        IF NOT EXISTS(SELECT 1 FROM users WHERE department=NEW.department AND role='approver' AND is_active) THEN RAISE EXCEPTION 'Approval chain is not configured'; END IF;
        NEW.approval_cycle := OLD.approval_cycle+1;
    END IF;
    IF NEW.status='approved' AND EXISTS (SELECT 1 FROM approval_steps WHERE request_id=NEW.request_id AND cycle_no=NEW.approval_cycle AND decision<>'approved') THEN
        RAISE EXCEPTION 'All approval steps must be approved';
    END IF;
    IF NEW.status='assigned' AND (TG_OP='INSERT' OR OLD.status<>'assigned') THEN
        IF NEW.vehicle_id IS NULL OR NEW.driver_id IS NULL THEN RAISE EXCEPTION 'Assignment required'; END IF;
        SELECT * INTO v FROM vehicles WHERE vehicle_id=NEW.vehicle_id FOR SHARE;
        IF NOT v.is_active OR v.vehicle_type<>NEW.required_vehicle_type OR v.capacity_kg<NEW.weight_kg OR v.capacity_m3<NEW.volume_m3 THEN RAISE EXCEPTION 'Vehicle is not suitable'; END IF;
        IF NOT EXISTS(SELECT 1 FROM drivers d JOIN driver_licenses l USING(driver_id) WHERE d.driver_id=NEW.driver_id AND d.is_active AND l.category=v.required_category) THEN RAISE EXCEPTION 'Driver category is not suitable'; END IF;
    END IF;
    IF NEW.status IN ('in_transit','delivered','closed') AND NEW.actual_pickup_at IS NULL THEN RAISE EXCEPTION 'Actual pickup required'; END IF;
    IF NEW.status IN ('delivered','closed') AND NEW.actual_delivery_at IS NULL THEN RAISE EXCEPTION 'Actual delivery required'; END IF;
    IF NEW.status='closed' AND NOT EXISTS (SELECT 1 FROM documents WHERE request_id=NEW.request_id AND kind='delivery_proof') THEN RAISE EXCEPTION 'Delivery proof required'; END IF;
    NEW.updated_at := now();
    RETURN NEW;
END $$;
CREATE TRIGGER request_guard BEFORE INSERT OR UPDATE ON transport_requests FOR EACH ROW EXECUTE FUNCTION validate_request();

CREATE FUNCTION notify_recipient(rid bigint, uid bigint, ev text, body text) RETURNS void LANGUAGE sql AS $$
    INSERT INTO notifications(request_id,recipient_id,channel,event_key,message)
    VALUES (rid,uid,'email',ev,body),(rid,uid,'in_app',ev,body) ON CONFLICT DO NOTHING;
$$;
CREATE FUNCTION record_request_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s record;
BEGIN
    INSERT INTO request_history(request_id,changed_by,old_values,new_values)
    VALUES(NEW.request_id,current_actor(),CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) END,to_jsonb(NEW));
    IF TG_OP='UPDATE' AND OLD.status<>NEW.status THEN
        IF NEW.status='submitted' THEN
            INSERT INTO approval_steps(request_id,cycle_no,step_no,approver_id,approver_name)
            SELECT NEW.request_id,NEW.approval_cycle,u.approval_order,u.user_id,u.full_name
            FROM users u WHERE u.department=NEW.department AND u.role='approver' AND u.is_active ORDER BY u.approval_order;
            SELECT approver_id INTO s FROM approval_steps WHERE request_id=NEW.request_id AND cycle_no=NEW.approval_cycle ORDER BY step_no LIMIT 1;
            PERFORM notify_recipient(NEW.request_id,s.approver_id,'approval:'||NEW.approval_cycle,NEW.registration_number||': требуется согласование');
        ELSIF NEW.status IN ('approved','rejected','rework') THEN
            PERFORM notify_recipient(NEW.request_id,NEW.created_by,'decision:'||NEW.approval_cycle,NEW.registration_number||': '||NEW.status||coalesce((SELECT ': '||a.comment FROM approval_steps a WHERE a.request_id=NEW.request_id AND a.cycle_no=NEW.approval_cycle AND a.decision IN ('rejected','rework') ORDER BY step_no LIMIT 1),''));
            IF NEW.status='approved' THEN
                FOR s IN SELECT user_id FROM users WHERE role='transport' AND is_active LOOP
                    PERFORM notify_recipient(NEW.request_id,s.user_id,'ready:'||NEW.approval_cycle,NEW.registration_number||': ожидает назначения');
                END LOOP;
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER request_audit AFTER INSERT OR UPDATE ON transport_requests FOR EACH ROW EXECUTE FUNCTION record_request_change();
CREATE FUNCTION immutable_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'History and completed approval decisions are immutable'; END $$;
CREATE TRIGGER history_immutable BEFORE UPDATE OR DELETE ON request_history FOR EACH ROW EXECUTE FUNCTION immutable_record();
CREATE TRIGGER history_no_truncate BEFORE TRUNCATE ON request_history EXECUTE FUNCTION immutable_record();

CREATE FUNCTION decide_approval(aid bigint, verdict text, note text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE a approval_steps; r transport_requests; next_user bigint;
BEGIN
    SELECT request_id INTO a.request_id FROM approval_steps WHERE approval_id=aid;
    SELECT * INTO r FROM transport_requests WHERE request_id=a.request_id FOR UPDATE;
    SELECT * INTO a FROM approval_steps WHERE approval_id=aid FOR UPDATE;
    IF a.approval_id IS NULL OR r.status<>'submitted' OR a.cycle_no<>r.approval_cycle OR a.approver_id<>current_actor() OR a.decision<>'pending' THEN RAISE EXCEPTION 'Not the active approver'; END IF;
    IF verdict NOT IN ('approved','rejected','rework') OR EXISTS(SELECT 1 FROM approval_steps WHERE request_id=a.request_id AND cycle_no=a.cycle_no AND step_no<a.step_no AND decision<>'approved') THEN RAISE EXCEPTION 'Invalid decision or step order'; END IF;
    UPDATE approval_steps SET decision=verdict,comment=note,decided_at=now() WHERE approval_id=aid;
    IF verdict='approved' THEN
        SELECT approver_id INTO next_user FROM approval_steps WHERE request_id=a.request_id AND cycle_no=a.cycle_no AND decision='pending' ORDER BY step_no LIMIT 1;
        IF next_user IS NULL THEN UPDATE transport_requests SET status='approved' WHERE request_id=a.request_id;
        ELSE PERFORM notify_recipient(a.request_id,next_user,'approval:'||a.cycle_no||':'||a.step_no,r.registration_number||': требуется согласование'); END IF;
    ELSE UPDATE transport_requests SET status=verdict WHERE request_id=a.request_id;
    END IF;
END $$;
CREATE TRIGGER decision_immutable BEFORE UPDATE OR DELETE ON approval_steps FOR EACH ROW WHEN (OLD.decision<>'pending') EXECUTE FUNCTION immutable_record();

CREATE FUNCTION document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rid bigint;
BEGIN
    IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'Upload a new document instead of changing the original'; END IF;
    rid := CASE WHEN TG_OP='DELETE' THEN OLD.request_id ELSE NEW.request_id END;
    PERFORM 1 FROM transport_requests WHERE request_id=rid FOR UPDATE;
    IF EXISTS(SELECT 1 FROM transport_requests WHERE request_id=rid AND status='closed') THEN RAISE EXCEPTION 'Closed documents are read-only'; END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER document_lock BEFORE INSERT OR UPDATE OR DELETE ON documents FOR EACH ROW EXECUTE FUNCTION document_guard();

CREATE VIEW v_deadlines AS
SELECT request_id,registration_number,status,planned_pickup_at,actual_pickup_at,planned_delivery_at,actual_delivery_at,
    extract(epoch FROM (coalesce(actual_pickup_at,now())-planned_pickup_at))/60 AS pickup_delay_minutes,
    extract(epoch FROM (coalesce(actual_delivery_at,now())-planned_delivery_at))/60 AS delivery_delay_minutes,
    actual_pickup_at IS NULL AND now()>planned_pickup_at+interval '30 minutes' AND status IN ('approved','assigned') AS pickup_alert
FROM transport_requests WHERE status IN ('approved','assigned','in_transit','delivered','closed');
CREATE VIEW v_resource_workload AS
SELECT vehicle_id,driver_id,count(*) FILTER (WHERE status='closed') AS completed_requests
FROM transport_requests WHERE vehicle_id IS NOT NULL GROUP BY vehicle_id,driver_id;

CREATE FUNCTION enqueue_late_pickup_alerts() RETURNS void LANGUAGE plpgsql AS $$
DECLARE x record;
BEGIN
    FOR x IN SELECT r.request_id,r.registration_number,u.user_id FROM v_deadlines d
      JOIN transport_requests r USING(request_id) JOIN users u ON u.role='transport' AND u.is_active WHERE d.pickup_alert LOOP
      PERFORM notify_recipient(x.request_id,x.user_id,'late-pickup',x.registration_number||': транспорт не подан более 30 минут');
    END LOOP;
END $$;

COMMENT ON TABLE transport_requests IS 'Одна заявка = один груз, маршрут и назначение; сведения о контрагенте, маршруте и типах хранятся в заявке';
COMMENT ON TABLE documents IS 'Файлы хранятся в БД, входят в резервную копию; до 10 МиБ каждый';
COMMENT ON TABLE request_history IS 'Полные снимки: old_values/new_values; сравнение ключей даёт изменения каждого поля';
COMMENT ON COLUMN users.approval_order IS 'Порядок согласующих внутри подразделения; при отправке копируется в approval_steps';
COMMENT ON VIEW v_resource_workload IS 'Базовое представление; период отчёта задаётся условием по actual_delivery_at при выборке';

COMMIT;
