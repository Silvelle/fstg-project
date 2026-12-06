package access

import (
	"context"
	"crypto/tls"
	"fmt"
	"log"
	"mime"
	"net"
	"net/mail"
	"net/smtp"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func StartNotifications(ctx context.Context, db *pgxpool.Pool) {
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		if err := processNotifications(ctx, db); err != nil {
			log.Printf("notification job failed: %T", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func processNotifications(parent context.Context, db *pgxpool.Pool) error {
	ctx, cancel := context.WithTimeout(parent, 13*time.Second)
	defer cancel()
	if _, err := db.Exec(ctx, "SELECT enqueue_late_pickup_alerts()"); err != nil {
		return err
	}
	if _, err := db.Exec(ctx, `UPDATE notifications SET delivery_status='sent',sent_at=now()
		WHERE channel='in_app' AND delivery_status='pending'`); err != nil {
		return err
	}
	address := os.Getenv("FZTG_SMTP_ADDRESS")
	if address == "" {
		return nil
	}
	sender, err := mail.ParseAddress(os.Getenv("FZTG_SMTP_FROM"))
	if err != nil {
		return err
	}
	for i := 0; i < 10 && ctx.Err() == nil; i++ {
		done, err := sendNextEmail(ctx, db, address, sender.Address)
		if err != nil || done {
			return err
		}
	}
	return nil
}

func sendNextEmail(ctx context.Context, db *pgxpool.Pool, address, from string) (bool, error) {
	tx, err := db.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var id int64
	var to, message string
	var found bool
	rows, err := tx.Query(ctx, `SELECT n.notification_id,u.email,n.message FROM notifications n
		JOIN users u ON u.user_id=n.recipient_id WHERE n.channel='email' AND n.delivery_status<>'sent'
		  AND (n.retry_after IS NULL OR n.retry_after<=now()) AND u.is_active
		ORDER BY n.created_at,n.notification_id LIMIT 1 FOR UPDATE OF n SKIP LOCKED`)
	if err == nil && rows.Next() {
		found = true
		err = rows.Scan(&id, &to, &message)
	}
	if rows != nil {
		rows.Close()
		if err == nil {
			err = rows.Err()
		}
	}
	if err != nil || !found {
		return !found, err
	}
	if err := sendEmail(address, from, to, message, id); err != nil {
		log.Printf("SMTP notification %d deferred: %T", id, err)
		_, err = tx.Exec(ctx, "UPDATE notifications SET delivery_status='failed',retry_after=now()+interval '1 minute' WHERE notification_id=$1", id)
	} else {
		_, err = tx.Exec(ctx, "UPDATE notifications SET delivery_status='sent',retry_after=NULL,sent_at=now() WHERE notification_id=$1", id)
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	return false, err
}

func sendEmail(address, from, to, message string, id int64) error {
	recipient, err := mail.ParseAddress(to)
	if err != nil {
		return err
	}
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	conn, err := net.DialTimeout("tcp", address, 3*time.Second)
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(4 * time.Second))
	client, err := smtp.NewClient(conn, host)
	if err != nil {
		return err
	}
	defer client.Close()
	if err := client.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}); err != nil {
		return err
	}
	if login := os.Getenv("FZTG_SMTP_USER"); login != "" {
		if err := client.Auth(smtp.PlainAuth("", login, os.Getenv("FZTG_SMTP_PASSWORD"), host)); err != nil {
			return err
		}
	}
	if err := client.Mail(from); err != nil {
		return err
	}
	if err := client.Rcpt(recipient.Address); err != nil {
		return err
	}
	writer, err := client.Data()
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(writer, "From: <%s>\r\nTo: <%s>\r\nSubject: %s\r\nDate: %s\r\nMessage-ID: <fztg-%d@%s>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n%s\r\n",
		from, recipient.Address, mime.QEncoding.Encode("UTF-8", "АС ФЗТГ: уведомление"),
		time.Now().Format(time.RFC1123Z), id, host, message)
	if err != nil {
		return err
	}
	return writer.Close()
}
