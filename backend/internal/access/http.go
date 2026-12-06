package access

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func (a access) sameOrigin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if a.origin == "" || r.Header.Get("Origin") != a.origin {
			fail(w, http.StatusForbidden, "invalid_origin")
			return
		}
		next(w, r)
	}
}

func readJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		fail(w, http.StatusUnsupportedMediaType, "json_required")
		return false
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	d.DisallowUnknownFields()
	if err := d.Decode(dst); err != nil || d.Decode(new(any)) != io.EOF {
		fail(w, http.StatusBadRequest, "invalid_json")
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

func fail(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func internalError(w http.ResponseWriter, err error) {
	log.Printf("access request failed: %T", err)
	fail(w, http.StatusInternalServerError, "internal_error")
}

type requestSummary struct {
	ID         int64  `json:"id"`
	Number     string `json:"number"`
	Department string `json:"department"`
	Status     string `json:"status"`
}

func (a access) requests(w http.ResponseWriter, r *http.Request, u user) {
	// The role and department come from the session lookup, never query parameters.
	rows, err := a.db.Query(r.Context(), `
		SELECT request_id, registration_number, department, status
		FROM transport_requests
		WHERE $1 = 'admin'
		   OR ($1 IN ('dispatcher', 'approver') AND department = $2)
		   OR ($1 = 'transport' AND status IN ('approved', 'assigned', 'in_transit', 'delivered', 'closed'))
		ORDER BY request_id DESC LIMIT 100`, u.Role, u.Department)
	if err != nil {
		internalError(w, err)
		return
	}
	result, err := pgx.CollectRows(rows, pgx.RowToStructByPos[requestSummary])
	if err != nil {
		internalError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (a access) users(w http.ResponseWriter, r *http.Request, _ user) {
	rows, err := a.db.Query(r.Context(), `
		SELECT user_id, login, full_name, role, department, approval_order
		FROM users WHERE is_active
		ORDER BY department, approval_order NULLS LAST, login`)
	if err != nil {
		internalError(w, err)
		return
	}
	result, err := pgx.CollectRows(rows, pgx.RowToStructByPos[user])
	if err != nil {
		internalError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (a access) configureUser(w http.ResponseWriter, r *http.Request, _ user) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 {
		fail(w, http.StatusBadRequest, "invalid_user_id")
		return
	}
	var input struct {
		Department    string `json:"department"`
		ApprovalOrder *int32 `json:"approvalOrder"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	input.Department = strings.TrimSpace(input.Department)
	if input.Department == "" || utf8.RuneCountInString(input.Department) > 150 ||
		strings.ContainsRune(input.Department, 0) || (input.ApprovalOrder != nil && *input.ApprovalOrder < 1) {
		fail(w, http.StatusBadRequest, "invalid_organization_settings")
		return
	}

	var role string
	ctx := r.Context()
	err = a.db.QueryRow(ctx, "SELECT role FROM users WHERE user_id = $1 AND is_active", id).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, http.StatusNotFound, "user_not_found")
		return
	}
	if err != nil {
		internalError(w, err)
		return
	}
	if (role == "approver") != (input.ApprovalOrder != nil) {
		fail(w, http.StatusBadRequest, "invalid_approval_order")
		return
	}

	cmd, err := a.db.Exec(ctx, `
		UPDATE users SET department = $2, approval_order = $3
		WHERE user_id = $1 AND is_active`, id, input.Department, input.ApprovalOrder)
	var dbErr *pgconn.PgError
	switch {
	case errors.As(err, &dbErr) && dbErr.Code == "23505":
		fail(w, http.StatusConflict, "approval_order_in_use")
	case err != nil:
		internalError(w, err)
	case cmd.RowsAffected() == 0:
		fail(w, http.StatusNotFound, "user_not_found")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}
