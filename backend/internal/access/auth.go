package access

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/bcrypt"
)

const (
	cookieName   = "fztg_session"
	passwordCost = 12
)

type user struct {
	ID            int64  `json:"id"`
	Login         string `json:"login"`
	Name          string `json:"name"`
	Role          string `json:"role"`
	Department    string `json:"department"`
	ApprovalOrder *int   `json:"approvalOrder"`
	// MustChangePassword limits the session to changing the one-time password.
	MustChangePassword bool `json:"mustChangePassword"`
}

type access struct {
	db        *pgxpool.Pool
	origin    string
	secure    bool
	dummyHash []byte
}

func Register(mux *http.ServeMux, db *pgxpool.Pool, origin string, secure bool) {
	dummyHash, err := bcrypt.GenerateFromPassword([]byte(rand.Text()), passwordCost)
	if err != nil {
		panic(err)
	}
	a := access{db: db, origin: origin, secure: secure, dummyHash: dummyHash}
	mux.HandleFunc("POST /api/v1/session", a.sameOrigin(a.login))
	mux.HandleFunc("GET /api/v1/session", a.authenticate("", true, a.session))
	mux.HandleFunc("DELETE /api/v1/session", a.sameOrigin(a.logout))
	mux.HandleFunc("PUT /api/v1/password", a.sameOrigin(a.authenticate("", true, a.changePassword)))
	mux.HandleFunc("GET /api/v1/requests", a.requireUser("", a.requests))
	mux.HandleFunc("GET /api/v1/admin/users", a.requireUser("admin", a.users))
	mux.HandleFunc("POST /api/v1/admin/users", a.sameOrigin(a.requireUser("admin", a.createUser)))
	mux.HandleFunc("PATCH /api/v1/admin/users/{id}", a.sameOrigin(a.requireUser("admin", a.configureUser)))
	mux.HandleFunc("DELETE /api/v1/admin/users/{id}", a.sameOrigin(a.requireUser("admin", a.deleteUser)))
	a.registerWorkflow(mux)
}

func (a access) login(w http.ResponseWriter, r *http.Request) {
	var input struct{ Login, Password string }
	if !readJSON(w, r, &input) {
		return
	}
	input.Login = strings.TrimSpace(input.Login)
	if input.Login == "" || len(input.Login) > 400 || len(input.Password) == 0 || len(input.Password) > 72 {
		fail(w, http.StatusBadRequest, "invalid_credentials_format")
		return
	}

	ctx := r.Context()
	tx, err := a.db.Begin(ctx)
	if err != nil {
		internalError(w, err)
		return
	}
	defer tx.Rollback(ctx)

	var id int64
	var hash string
	var active, locked bool
	// Serialize login attempts for this account, including across processes.
	err = tx.QueryRow(ctx, `
		SELECT user_id, password_hash, is_active, coalesce(locked_until > clock_timestamp(), false)
		FROM users WHERE login = $1 FOR UPDATE`, input.Login).Scan(&id, &hash, &active, &locked)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		internalError(w, err)
		return
	}
	usable := active && hash != "!LOGIN_DISABLED!" && !locked
	checkHash := a.dummyHash
	if usable {
		checkHash = []byte(hash)
	}
	valid := bcrypt.CompareHashAndPassword(checkHash, []byte(input.Password)) == nil
	if !usable || !valid {
		if usable {
			_, err = tx.Exec(ctx, `
				UPDATE users SET
				  failed_logins = CASE WHEN locked_until IS NOT NULL THEN 1 ELSE failed_logins + 1 END,
				  locked_until = CASE WHEN locked_until IS NULL AND failed_logins >= 4
				                      THEN clock_timestamp() + interval '15 minutes' END
				WHERE user_id = $1`, id)
			if err == nil {
				err = tx.Commit(ctx)
			}
			if err != nil {
				internalError(w, err)
				return
			}
		}
		fail(w, http.StatusUnauthorized, "invalid_credentials")
		return
	}

	token := base64.RawURLEncoding.EncodeToString(randomBytes(32))
	hashToken := sha256.Sum256([]byte(token))
	_, err = tx.Exec(ctx, "UPDATE users SET failed_logins = 0, locked_until = NULL WHERE user_id = $1", id)
	if err == nil {
		// Replacing the identity in this browser must also retire its previous token.
		_, err = tx.Exec(ctx, `DELETE FROM auth.sessions
			WHERE token_hash = $1 OR last_seen_at <= now() - interval '30 minutes'`, sessionHash(r))
	}
	if err == nil {
		_, err = tx.Exec(ctx, "INSERT INTO auth.sessions (token_hash, user_id) VALUES ($1, $2)", hashToken[:], id)
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		internalError(w, err)
		return
	}

	http.SetCookie(w, a.cookie(token, 0))
	w.WriteHeader(http.StatusNoContent)
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	rand.Read(b) // Go's crypto/rand terminates the process on entropy failure.
	return b
}

func (a access) cookie(value string, maxAge int) *http.Cookie {
	return &http.Cookie{Name: cookieName, Value: value, Path: "/api/v1", MaxAge: maxAge,
		HttpOnly: true, Secure: a.secure, SameSite: http.SameSiteStrictMode}
}

func sessionHash(r *http.Request) []byte {
	c, err := r.Cookie(cookieName)
	if err != nil || len(c.Value) != base64.RawURLEncoding.EncodedLen(32) {
		return nil
	}
	hash := sha256.Sum256([]byte(c.Value))
	return hash[:]
}

func (a access) requireUser(role string, next func(http.ResponseWriter, *http.Request, user)) http.HandlerFunc {
	return a.authenticate(role, false, next)
}

// authenticate resolves the session user. While the one-time password is still
// in force, only handlers that pass allowPending are reachable.
func (a access) authenticate(role string, allowPending bool, next func(http.ResponseWriter, *http.Request, user)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		hash := sessionHash(r)
		if hash == nil {
			fail(w, http.StatusUnauthorized, "sign_in_required")
			return
		}
		var u user
		err := a.db.QueryRow(r.Context(), `
			UPDATE auth.sessions AS s SET last_seen_at = now()
			FROM users AS u
			WHERE s.token_hash = $1 AND s.user_id = u.user_id AND u.is_active
			  AND s.last_seen_at > now() - interval '30 minutes'
			RETURNING u.user_id, u.login, u.full_name, u.role, u.department, u.approval_order, u.must_change_password`, hash).
			Scan(&u.ID, &u.Login, &u.Name, &u.Role, &u.Department, &u.ApprovalOrder, &u.MustChangePassword)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			// A delayed response for an old session must not clear a newer login cookie.
			fail(w, http.StatusUnauthorized, "sign_in_required")
		case err != nil:
			internalError(w, err)
		case u.MustChangePassword && !allowPending:
			fail(w, http.StatusForbidden, "password_change_required")
		case role != "" && u.Role != role:
			fail(w, http.StatusForbidden, "forbidden")
		default:
			next(w, r, u)
		}
	}
}

func (a access) session(w http.ResponseWriter, _ *http.Request, u user) {
	writeJSON(w, http.StatusOK, u)
}

func (a access) logout(w http.ResponseWriter, r *http.Request) {
	if hash := sessionHash(r); hash != nil {
		if _, err := a.db.Exec(r.Context(), "DELETE FROM auth.sessions WHERE token_hash = $1", hash); err != nil {
			internalError(w, err)
			return
		}
	}
	http.SetCookie(w, a.cookie("", -1))
	w.WriteHeader(http.StatusNoContent)
}

// SetPassword is a local provisioning command, not part of the HTTP API.
func SetPassword(ctx context.Context, db *pgxpool.Pool, login string, source io.Reader) error {
	raw, err := io.ReadAll(io.LimitReader(source, 75))
	if err != nil {
		return err
	}
	password := strings.TrimSuffix(strings.TrimSuffix(string(raw), "\n"), "\r")
	if !validPassword(password) {
		return errors.New("provide a single password of 12 to 72 bytes on stdin")
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), passwordCost)
	if err != nil {
		return err
	}
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	var id int64
	err = tx.QueryRow(ctx, `UPDATE users SET password_hash = $1, failed_logins = 0, locked_until = NULL
		WHERE login = $2 RETURNING user_id`, string(hash), login).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return errors.New("user not found")
	}
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "DELETE FROM auth.sessions WHERE user_id = $1", id); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
