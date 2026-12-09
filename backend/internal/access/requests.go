package access

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const requestScope = `($1 = 'admin'
	OR ($1 IN ('dispatcher', 'approver') AND r.department = $2)
	OR ($1 = 'transport' AND r.status IN ('approved','assigned','in_transit','delivered','closed')))`

func (a access) registerWorkflow(mux *http.ServeMux) {
	mutation := func(pattern, role string, handler func(http.ResponseWriter, *http.Request, user)) {
		mux.HandleFunc(pattern, a.sameOrigin(a.requireUser(role, handler)))
	}
	mutation("POST /api/v1/requests", "dispatcher", a.createDraft)
	mutation("PUT /api/v1/requests/{id}", "dispatcher", a.saveDraft)
	mutation("POST /api/v1/requests/{id}/submit", "dispatcher", a.submit)
	mutation("POST /api/v1/requests/{id}/approval", "approver", a.approval)
	mutation("POST /api/v1/requests/{id}/assign", "transport", a.assign)
	mutation("POST /api/v1/requests/{id}/execution", "transport", a.execute)
	mutation("POST /api/v1/requests/{id}/documents", "", a.upload)
	mutation("PUT /api/v1/admin/catalog/{kind}/{name}", "admin", a.catalogEntry)
	mutation("PUT /api/v1/admin/fleet/{kind}/{name}", "admin", a.fleetEntry)
	mux.HandleFunc("GET /api/v1/requests/{id}", a.requireUser("", a.detail))
	mux.HandleFunc("GET /api/v1/requests/{id}/documents/{document}", a.requireUser("", a.download))
	mux.HandleFunc("GET /api/v1/requests/{id}/availability", a.requireUser("transport", a.availability))
	mux.HandleFunc("GET /api/v1/schedule", a.requireUser("transport", a.schedule))
	mux.HandleFunc("GET /api/v1/catalog", a.requireUser("", a.catalog))
	mux.HandleFunc("GET /api/v1/inbox", a.requireUser("", a.inbox))
	mux.HandleFunc("GET /api/v1/reports/{kind}", a.requireUser("", a.report))
}

type draft struct {
	Cargo        *string    `json:"cargo"`
	CargoType    *string    `json:"cargoType"`
	Origin       *string    `json:"origin"`
	Destination  *string    `json:"destination"`
	Counterparty *string    `json:"counterparty"`
	VehicleType  *string    `json:"vehicleType"`
	Conditions   *string    `json:"conditions"`
	Weight       *float64   `json:"weight"`
	Volume       *float64   `json:"volume"`
	Pickup       *time.Time `json:"pickup"`
	Delivery     *time.Time `json:"delivery"`
}

func validDraft(d draft) bool {
	values := []*string{d.Cargo, d.CargoType, d.Origin, d.Destination, d.Counterparty, d.VehicleType, d.Conditions}
	for i, value := range values {
		if value == nil {
			continue
		}
		*value = strings.TrimSpace(*value)
		limit := [...]int{250, 120, 250, 250, 250, 120, 500}[i]
		if utf8.RuneCountInString(*value) > limit || strings.ContainsRune(*value, 0) {
			return false
		}
	}
	for _, value := range []*float64{d.Weight, d.Volume} {
		if value != nil && (*value <= 0 || *value >= 1e9) {
			return false
		}
	}
	return true
}

func (d draft) args() []any {
	return []any{d.Cargo, d.CargoType, d.Origin, d.Destination, d.Counterparty,
		d.VehicleType, d.Conditions, d.Weight, d.Volume, d.Pickup, d.Delivery}
}

func (a access) actorTx(ctx context.Context, u user) (pgx.Tx, error) {
	tx, err := a.db.Begin(ctx)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock_shared($1), set_config('app.user_id', $2, true)`,
		accountChangeLock, strconv.FormatInt(u.ID, 10)); err != nil {
		tx.Rollback(ctx)
		return nil, err
	}
	return tx, nil
}

func workflowError(w http.ResponseWriter, err error) {
	var dbErr *pgconn.PgError
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		fail(w, http.StatusNotFound, "request_not_available")
	case errors.As(err, &dbErr):
		switch dbErr.Code {
		case "23P01", "23505", "40001", "40P01":
			fail(w, http.StatusConflict, "conflict")
		case "23503", "23514", "22001", "22003", "P0001":
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": "validation_failed", "detail": dbErr.Message})
		default:
			internalError(w, err)
		}
	default:
		internalError(w, err)
	}
}

func requestID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 {
		fail(w, http.StatusBadRequest, "invalid_request_id")
		return 0, false
	}
	return id, true
}

func (a access) createDraft(w http.ResponseWriter, r *http.Request, u user) {
	a.writeDraft(w, r, u, 0)
}

func (a access) saveDraft(w http.ResponseWriter, r *http.Request, u user) {
	if id, ok := requestID(w, r); ok {
		a.writeDraft(w, r, u, id)
	}
}

func (a access) writeDraft(w http.ResponseWriter, r *http.Request, u user, id int64) {
	var d draft
	if !readJSON(w, r, &d) {
		return
	}
	if !validDraft(d) {
		fail(w, http.StatusBadRequest, "invalid_draft_fields")
		return
	}
	ctx := r.Context()
	tx, err := a.actorTx(ctx, u)
	if err != nil {
		internalError(w, err)
		return
	}
	defer tx.Rollback(ctx)
	args := append(d.args(), u.ID, u.Department)
	var number string
	status := http.StatusCreated
	if id == 0 {
		err = tx.QueryRow(ctx, `INSERT INTO transport_requests
			(cargo_name,cargo_type,origin_address,destination_address,counterparty_name,required_vehicle_type,
			 special_conditions,weight_kg,volume_m3,planned_pickup_at,planned_delivery_at,created_by,department)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING request_id, registration_number`, args...).Scan(&id, &number)
	} else {
		status = http.StatusOK
		err = tx.QueryRow(ctx, `UPDATE transport_requests SET
			cargo_name=$1,cargo_type=$2,origin_address=$3,destination_address=$4,counterparty_name=$5,
			required_vehicle_type=$6,special_conditions=$7,weight_kg=$8,volume_m3=$9,
			planned_pickup_at=$10,planned_delivery_at=$11
			WHERE created_by=$12 AND department=$13 AND request_id=$14 AND status IN ('draft','rework')
			RETURNING registration_number`, append(args, id)...).Scan(&number)
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		workflowError(w, err)
		return
	}
	writeJSON(w, status, map[string]any{"id": id, "number": number})
}

func (a access) submit(w http.ResponseWriter, r *http.Request, u user) {
	id, ok := requestID(w, r)
	if !ok {
		return
	}
	a.change(w, r, u, `UPDATE transport_requests SET status='submitted'
		WHERE request_id=$1 AND created_by=$2 AND department=$3 AND status IN ('draft','rework')`, id, u.ID, u.Department)
}

func (a access) change(w http.ResponseWriter, r *http.Request, u user, query string, args ...any) {
	ctx := r.Context()
	tx, err := a.actorTx(ctx, u)
	if err != nil {
		internalError(w, err)
		return
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, query, args...)
	if err == nil && tag.RowsAffected() == 0 {
		err = pgx.ErrNoRows
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		workflowError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a access) approval(w http.ResponseWriter, r *http.Request, u user) {
	id, ok := requestID(w, r)
	if !ok {
		return
	}
	var input struct{ Decision, Comment string }
	if !readJSON(w, r, &input) {
		return
	}
	input.Comment = strings.TrimSpace(input.Comment)
	length := utf8.RuneCountInString(input.Comment)
	switch input.Decision {
	case "approved", "rejected", "rework":
	default:
		fail(w, http.StatusBadRequest, "invalid_decision")
		return
	}
	if (input.Decision != "approved" && length < 10) || length > 500 || strings.ContainsRune(input.Comment, 0) {
		fail(w, http.StatusBadRequest, "invalid_decision_comment")
		return
	}
	a.change(w, r, u, `SELECT decide_approval(s.approval_id,$4,nullif($5,''))
		FROM transport_requests r JOIN approval_steps s USING(request_id)
		WHERE r.request_id=$1 AND r.department=$2 AND r.status='submitted' AND s.approver_id=$3
		  AND s.cycle_no=r.approval_cycle AND s.decision='pending'
		  AND NOT EXISTS (SELECT 1 FROM approval_steps p WHERE p.request_id=s.request_id
		    AND p.cycle_no=s.cycle_no AND p.step_no<s.step_no AND p.decision <> 'approved')`,
		id, u.Department, u.ID, input.Decision, input.Comment)
}

func (a access) assign(w http.ResponseWriter, r *http.Request, u user) {
	id, ok := requestID(w, r)
	if !ok {
		return
	}
	var input struct{ VehicleID, DriverID int64 }
	if !readJSON(w, r, &input) {
		return
	}
	if input.VehicleID < 1 || input.DriverID < 1 {
		fail(w, http.StatusBadRequest, "invalid_resources")
		return
	}
	a.change(w, r, u, `UPDATE transport_requests SET status='assigned',vehicle_id=$2,driver_id=$3
		WHERE request_id=$1 AND status='approved'`, id, input.VehicleID, input.DriverID)
}

func (a access) execute(w http.ResponseWriter, r *http.Request, u user) {
	id, ok := requestID(w, r)
	if !ok {
		return
	}
	var input struct {
		Status string
		At     *time.Time
	}
	if !readJSON(w, r, &input) {
		return
	}
	switch {
	case input.Status == "in_transit" && input.At != nil:
		a.change(w, r, u, `UPDATE transport_requests SET status='in_transit',actual_pickup_at=$2
			WHERE request_id=$1 AND status='assigned'`, id, input.At)
	case input.Status == "delivered" && input.At != nil:
		a.change(w, r, u, `UPDATE transport_requests SET status='delivered',actual_delivery_at=$2
			WHERE request_id=$1 AND status='in_transit'`, id, input.At)
	case input.Status == "closed" && input.At == nil:
		a.change(w, r, u, `UPDATE transport_requests SET status='closed'
			WHERE request_id=$1 AND status='delivered'`, id)
	default:
		fail(w, http.StatusBadRequest, "invalid_execution_step")
	}
}

func (a access) detail(w http.ResponseWriter, r *http.Request, u user) {
	id, ok := requestID(w, r)
	if !ok {
		return
	}
	a.sendQueryJSON(w, r, `SELECT jsonb_build_object(
		'request',to_jsonb(r)||jsonb_build_object('creator_name',creator.full_name,
			'plate_number',v.plate_number,'driver_name',driver.full_name),
		'approval',coalesce((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.cycle_no,s.step_no)
			FROM approval_steps s WHERE s.request_id=r.request_id),'[]'::jsonb),
		'history',coalesce((SELECT jsonb_agg(to_jsonb(h)||jsonb_build_object('changed_by_name',actor.full_name)
			ORDER BY h.history_id) FROM request_history h JOIN users actor ON actor.user_id=h.changed_by
			WHERE h.request_id=r.request_id),'[]'::jsonb),
		'documents',coalesce((SELECT jsonb_agg(to_jsonb(d) ORDER BY d.document_id) FROM (
			SELECT document_id,request_id,uploaded_by,kind,file_name,mime_type,uploaded_at
			FROM documents WHERE request_id=r.request_id) d),'[]'::jsonb))
		FROM transport_requests r JOIN users creator ON creator.user_id=r.created_by
		LEFT JOIN vehicles v ON v.vehicle_id=r.vehicle_id LEFT JOIN drivers driver ON driver.driver_id=r.driver_id
		WHERE `+requestScope+` AND r.request_id=$3`, u.Role, u.Department, id)
}
