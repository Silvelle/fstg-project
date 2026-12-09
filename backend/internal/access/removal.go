package access

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/jackc/pgx/v5"
)

// Account changes take this lock exclusively; freight mutations take it shared.
// Thus a transfer or removal cannot race with a draft or approval cycle being created.
const accountChangeLock = 724005

func (a access) lockAccount(w http.ResponseWriter, r *http.Request, id int64) (pgx.Tx, string, string) {
	ctx := r.Context()
	tx, err := a.db.Begin(ctx)
	if err != nil {
		internalError(w, err)
		return nil, "", ""
	}
	var role, department string
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock($1)", accountChangeLock); err == nil {
		err = tx.QueryRow(ctx, `SELECT role, department FROM users
			WHERE user_id = $1 AND is_active FOR UPDATE`, id).Scan(&role, &department)
	}
	if err == nil {
		return tx, role, department
	}
	tx.Rollback(ctx)
	if errors.Is(err, pgx.ErrNoRows) {
		fail(w, http.StatusNotFound, "user_not_found")
	} else {
		internalError(w, err)
	}
	return nil, "", ""
}

func canLeaveDepartment(w http.ResponseWriter, r *http.Request, tx pgx.Tx, id int64) bool {
	// A submitted request can still be returned to its original dispatcher.
	var blocker *string
	err := tx.QueryRow(r.Context(), `
		SELECT CASE
		  WHEN EXISTS (SELECT 1 FROM transport_requests
		               WHERE created_by = $1 AND status IN ('draft', 'submitted', 'rework')) THEN 'unfinished_requests'
		  WHEN EXISTS (SELECT 1 FROM approval_steps s JOIN transport_requests r USING (request_id)
		               WHERE s.approver_id = $1 AND s.decision = 'pending'
		                 AND r.status = 'submitted' AND s.cycle_no = r.approval_cycle) THEN 'pending_approvals'
		END`, id).Scan(&blocker)
	if err != nil {
		internalError(w, err)
		return false
	}
	if blocker != nil {
		fail(w, http.StatusConflict, *blocker)
		return false
	}
	return true
}

// deleteUser deactivates the account instead of deleting its row: requests,
// approval decisions and history reference users and must stay readable.
func (a access) deleteUser(w http.ResponseWriter, r *http.Request, actor user) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 {
		fail(w, http.StatusBadRequest, "invalid_user_id")
		return
	}
	if id == actor.ID {
		fail(w, http.StatusConflict, "cannot_delete_self")
		return
	}

	ctx := r.Context()
	tx, role, _ := a.lockAccount(w, r, id)
	if tx == nil {
		return
	}
	defer tx.Rollback(ctx)

	if role == "admin" {
		var others int
		err = tx.QueryRow(ctx, "SELECT count(*) FROM users WHERE role = 'admin' AND is_active AND user_id <> $1", id).Scan(&others)
		if err != nil {
			internalError(w, err)
			return
		}
		if others == 0 {
			fail(w, http.StatusConflict, "last_admin")
			return
		}
	}

	if !canLeaveDepartment(w, r, tx, id) {
		return
	}

	_, err = tx.Exec(ctx, "UPDATE users SET is_active = false, password_hash = '!LOGIN_DISABLED!' WHERE user_id = $1", id)
	if err == nil {
		_, err = tx.Exec(ctx, "DELETE FROM auth.sessions WHERE user_id = $1", id)
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		internalError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
