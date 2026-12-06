package access

import (
	"crypto/rand"
	"errors"
	"net/http"
	"net/mail"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/crypto/bcrypt"
)

var loginPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,99}$`)

// validPassword enforces the length bcrypt can use and keeps one-line input.
func validPassword(password string) bool {
	return len(password) >= 12 && len(password) <= 72 && !strings.ContainsAny(password, "\r\n")
}

// plainText accepts a non-empty single-line value of at most max characters.
func plainText(value string, max int) bool {
	return value != "" && utf8.RuneCountInString(value) <= max &&
		strings.IndexFunc(value, unicode.IsControl) < 0
}

func validEmail(value string) bool {
	if len(value) > 254 {
		return false
	}
	address, err := mail.ParseAddress(value)
	return err == nil && address.Address == value
}

// Accounts are provisioned by an administrator, not self-registered: the
// system serves one organization and roles grant access to its requests.
func (a access) createUser(w http.ResponseWriter, r *http.Request, _ user) {
	var input struct {
		Login         string `json:"login"`
		Name          string `json:"name"`
		Email         string `json:"email"`
		Role          string `json:"role"`
		Department    string `json:"department"`
		ApprovalOrder *int32 `json:"approvalOrder"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	input.Login = strings.TrimSpace(input.Login)
	input.Name = strings.TrimSpace(input.Name)
	input.Email = strings.TrimSpace(input.Email)
	input.Department = strings.TrimSpace(input.Department)
	switch input.Role {
	case "dispatcher", "approver", "transport", "admin":
	default:
		fail(w, http.StatusBadRequest, "invalid_role")
		return
	}
	if !loginPattern.MatchString(input.Login) || !plainText(input.Name, 250) || !validEmail(input.Email) ||
		!plainText(input.Department, 150) {
		fail(w, http.StatusBadRequest, "invalid_account")
		return
	}
	if (input.Role == "approver") != (input.ApprovalOrder != nil) ||
		(input.ApprovalOrder != nil && *input.ApprovalOrder < 1) {
		fail(w, http.StatusBadRequest, "invalid_approval_order")
		return
	}

	// 16 base32 characters carry 80 bits and are easy to read out or type.
	password := rand.Text()[:16]
	hash, err := bcrypt.GenerateFromPassword([]byte(password), passwordCost)
	if err != nil {
		internalError(w, err)
		return
	}
	created := user{Login: input.Login, Name: input.Name, Role: input.Role, Department: input.Department,
		MustChangePassword: true}
	if input.ApprovalOrder != nil {
		order := int(*input.ApprovalOrder)
		created.ApprovalOrder = &order
	}
	err = a.db.QueryRow(r.Context(), `
		INSERT INTO users (department, login, password_hash, full_name, email, role, approval_order, must_change_password)
		VALUES ($1, $2, $3, $4, $5, $6, $7, true) RETURNING user_id`,
		input.Department, input.Login, string(hash), input.Name, input.Email, input.Role, input.ApprovalOrder).
		Scan(&created.ID)
	var dbErr *pgconn.PgError
	switch {
	case errors.As(err, &dbErr) && dbErr.Code == "23505" && dbErr.ConstraintName == "users_login_key":
		fail(w, http.StatusConflict, "login_in_use")
	case errors.As(err, &dbErr) && dbErr.Code == "23505":
		fail(w, http.StatusConflict, "approval_order_in_use")
	case err != nil:
		internalError(w, err)
	default:
		writeJSON(w, http.StatusCreated, map[string]any{"user": created, "temporaryPassword": password})
	}
}

// changePassword replaces the caller's password and revokes their other sessions.
func (a access) changePassword(w http.ResponseWriter, r *http.Request, u user) {
	var input struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	if len(input.CurrentPassword) == 0 || len(input.CurrentPassword) > 72 || !validPassword(input.NewPassword) ||
		input.NewPassword == input.CurrentPassword {
		fail(w, http.StatusBadRequest, "invalid_password")
		return
	}

	ctx := r.Context()
	tx, err := a.db.Begin(ctx)
	if err != nil {
		internalError(w, err)
		return
	}
	defer tx.Rollback(ctx)

	var current string
	err = tx.QueryRow(ctx, "SELECT password_hash FROM users WHERE user_id = $1 FOR UPDATE", u.ID).Scan(&current)
	if err != nil {
		internalError(w, err)
		return
	}
	if bcrypt.CompareHashAndPassword([]byte(current), []byte(input.CurrentPassword)) != nil {
		fail(w, http.StatusForbidden, "invalid_current_password")
		return
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(input.NewPassword), passwordCost)
	if err != nil {
		internalError(w, err)
		return
	}
	_, err = tx.Exec(ctx, "UPDATE users SET password_hash = $2, must_change_password = false WHERE user_id = $1",
		u.ID, string(hash))
	if err == nil {
		_, err = tx.Exec(ctx, "DELETE FROM auth.sessions WHERE user_id = $1 AND token_hash <> $2", u.ID, sessionHash(r))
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
