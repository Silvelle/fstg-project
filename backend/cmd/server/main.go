package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"time"

	"fztg/backend/internal/access"

	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	db, err := pgxpool.New(context.Background(), os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal("invalid database configuration")
	}
	defer db.Close()

	if len(os.Args) > 1 {
		if len(os.Args) != 3 || os.Args[1] != "set-password" {
			log.Fatal("usage: fztg-server set-password LOGIN (password on stdin)")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := access.SetPassword(ctx, db, os.Args[2], os.Stdin); err != nil {
			log.Fatal(err)
		}
		log.Print("Password updated; existing sessions revoked")
		return
	}

	mux := http.NewServeMux()
	access.Register(mux, db, os.Getenv("FZTG_ORIGIN"), os.Getenv("FZTG_INSECURE_COOKIE") != "1")
	go access.StartNotifications(context.Background(), db)
	mux.HandleFunc("GET /api/v1/health", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()

		var hasRequests bool
		err := db.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM transport_requests)").Scan(&hasRequests)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")

		status := "ready"
		if err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			status = "unavailable"
		}
		json.NewEncoder(w).Encode(map[string]string{"status": status})
	})

	server := http.Server{
		Addr: ":8080", Handler: mux, ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second,
	}
	log.Fatal(server.ListenAndServe())
}
