package access

import (
	"fmt"
	"io"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"unicode/utf8"
)

func (a access) sendQueryJSON(w http.ResponseWriter, r *http.Request, query string, args ...any) {
	var body []byte
	if err := a.db.QueryRow(r.Context(), query, args...).Scan(&body); err != nil {
		workflowError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(body)
}

func (a access) catalog(w http.ResponseWriter, r *http.Request, u user) {
	a.sendQueryJSON(w, r, `SELECT jsonb_build_object(
		'entries',coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY kind,name)
			FROM workflow.catalog c WHERE c.active OR $1='admin'),'[]'),
		'vehicleTypes',coalesce((SELECT jsonb_agg(DISTINCT vehicle_type) FROM vehicles WHERE is_active),'[]'),
		'vehicles',coalesce((SELECT jsonb_agg(to_jsonb(v) ORDER BY plate_number) FROM vehicles v WHERE $1='admin'),'[]'),
		'drivers',coalesce((SELECT jsonb_agg(to_jsonb(d)||jsonb_build_object('categories',
			coalesce((SELECT jsonb_agg(category ORDER BY category) FROM driver_licenses l WHERE l.driver_id=d.driver_id),'[]'))
			ORDER BY license_number) FROM drivers d WHERE $1='admin'),'[]'))`, u.Role)
}

func (a access) catalogEntry(w http.ResponseWriter, r *http.Request, _ user) {
	kind, name := r.PathValue("kind"), strings.TrimSpace(r.PathValue("name"))
	if (kind != "address" && kind != "cargo" && kind != "counterparty") ||
		name == "" || utf8.RuneCountInString(name) > 250 ||
		(kind == "cargo" && utf8.RuneCountInString(name) > 120) || strings.ContainsRune(name, 0) {
		fail(w, http.StatusBadRequest, "invalid_catalog_entry")
		return
	}
	var body struct{ Active *bool }
	if !readJSON(w, r, &body) {
		return
	}
	if body.Active == nil {
		fail(w, http.StatusBadRequest, "invalid_catalog_entry")
		return
	}
	_, err := a.db.Exec(r.Context(), `INSERT INTO workflow.catalog(kind,name,active) VALUES ($1,$2,$3)
		ON CONFLICT (kind,name) DO UPDATE SET active=excluded.active`, kind, name, *body.Active)
	if err != nil {
		workflowError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a access) fleetEntry(w http.ResponseWriter, r *http.Request, _ user) {
	name := strings.TrimSpace(r.PathValue("name"))
	if name == "" || utf8.RuneCountInString(name) > 30 || strings.ContainsRune(name, 0) {
		fail(w, http.StatusBadRequest, "invalid_fleet_entry")
		return
	}
	ctx := r.Context()
	var err error
	switch r.PathValue("kind") {
	case "vehicles":
		var body struct {
			VehicleType, Category string
			Weight, Volume        float64
			Active                *bool
		}
		if !readJSON(w, r, &body) {
			return
		}
		body.Category = strings.TrimSpace(body.Category)
		body.VehicleType = strings.TrimSpace(body.VehicleType)
		if body.Active == nil || body.VehicleType == "" || body.Category == "" || body.Weight <= 0 || body.Volume <= 0 {
			fail(w, http.StatusBadRequest, "invalid_vehicle")
			return
		}
		_, err = a.db.Exec(ctx, `INSERT INTO vehicles(plate_number,vehicle_type,required_category,capacity_kg,capacity_m3,is_active)
			VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (plate_number) DO UPDATE SET
			vehicle_type=excluded.vehicle_type,required_category=excluded.required_category,capacity_kg=excluded.capacity_kg,
			capacity_m3=excluded.capacity_m3,is_active=excluded.is_active`,
			name, body.VehicleType, body.Category, body.Weight, body.Volume, *body.Active)
	case "drivers":
		var body struct {
			Name, Phone string
			Categories  []string
			Active      *bool
		}
		if !readJSON(w, r, &body) {
			return
		}
		body.Name = strings.TrimSpace(body.Name)
		if body.Active == nil || body.Name == "" || len(body.Categories) == 0 || len(body.Categories) > 20 {
			fail(w, http.StatusBadRequest, "invalid_driver")
			return
		}
		for i, category := range body.Categories {
			body.Categories[i] = strings.TrimSpace(category)
			if body.Categories[i] == "" {
				fail(w, http.StatusBadRequest, "invalid_driver_category")
				return
			}
		}
		tx, beginErr := a.db.Begin(ctx)
		if beginErr != nil {
			internalError(w, beginErr)
			return
		}
		defer tx.Rollback(ctx)
		var id int64
		err = tx.QueryRow(ctx, `INSERT INTO drivers(license_number,full_name,phone,is_active) VALUES ($1,$2,nullif($3,''),$4)
			ON CONFLICT (license_number) DO UPDATE SET full_name=excluded.full_name,phone=excluded.phone,is_active=excluded.is_active
			RETURNING driver_id`, name, body.Name, body.Phone, *body.Active).Scan(&id)
		if err == nil {
			_, err = tx.Exec(ctx, `DELETE FROM driver_licenses WHERE driver_id=$1`, id)
		}
		if err == nil {
			_, err = tx.Exec(ctx, `INSERT INTO driver_licenses(driver_id,category) SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING`, id, body.Categories)
		}
		if err == nil {
			err = tx.Commit(ctx)
		}
	default:
		fail(w, http.StatusNotFound, "unknown_directory")
		return
	}
	if err != nil {
		workflowError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a access) availability(w http.ResponseWriter, r *http.Request, _ user) {
	id, ok := requestID(w, r)
	if !ok {
		return
	}
	a.sendQueryJSON(w, r, `SELECT jsonb_build_object(
		'vehicles',coalesce((SELECT jsonb_agg(jsonb_build_object('id',v.vehicle_id,'name',v.plate_number,'category',v.required_category) ORDER BY v.plate_number)
			FROM vehicles v WHERE v.is_active AND v.vehicle_type=r.required_vehicle_type AND v.capacity_kg>=r.weight_kg
			AND v.capacity_m3>=r.volume_m3 AND NOT EXISTS (SELECT 1 FROM transport_requests booked
				WHERE booked.vehicle_id=v.vehicle_id AND booked.status IN ('assigned','in_transit','delivered')
				  AND tstzrange(booked.planned_pickup_at,booked.planned_delivery_at) && tstzrange(r.planned_pickup_at,r.planned_delivery_at))),'[]'),
		'drivers',coalesce((SELECT jsonb_agg(jsonb_build_object('id',d.driver_id,'name',d.full_name,'categories',
			(SELECT jsonb_agg(category) FROM driver_licenses l WHERE l.driver_id=d.driver_id)) ORDER BY d.full_name)
			FROM drivers d WHERE d.is_active AND NOT EXISTS (SELECT 1 FROM transport_requests booked
				WHERE booked.driver_id=d.driver_id AND booked.status IN ('assigned','in_transit','delivered')
				  AND tstzrange(booked.planned_pickup_at,booked.planned_delivery_at) && tstzrange(r.planned_pickup_at,r.planned_delivery_at))),'[]'))
		FROM transport_requests r WHERE r.request_id=$1 AND r.status='approved'`, id)
}

func (a access) inbox(w http.ResponseWriter, r *http.Request, u user) {
	a.sendQueryJSON(w, r, `SELECT coalesce(jsonb_agg(to_jsonb(n) ORDER BY notification_id DESC),'[]')
		FROM (SELECT n.notification_id,n.request_id,n.message,n.created_at FROM notifications n
		      JOIN transport_requests r USING(request_id)
		      WHERE `+requestScope+` AND n.recipient_id=$3 AND n.channel='in_app'
		      ORDER BY n.notification_id DESC LIMIT 100) n`, u.Role, u.Department, u.ID)
}

func (a access) schedule(w http.ResponseWriter, r *http.Request, u user) {
	args, order, ok := requestFilters(w, r, u)
	if !ok {
		return
	}
	a.sendQueryJSON(w, r, `SELECT coalesce(jsonb_agg(to_jsonb(bookings)), '[]') FROM (
		SELECT r.request_id,r.registration_number,r.planned_pickup_at,r.planned_delivery_at,r.status,
		       v.plate_number,d.full_name
		FROM transport_requests r JOIN vehicles v USING(vehicle_id) JOIN drivers d USING(driver_id)
		WHERE `+requestScope+reportFilters+` AND r.status IN ('assigned','in_transit','delivered')
		ORDER BY `+order+` LIMIT 100) bookings`, args...)
}

const fileLimit = 10 * 1024 * 1024

func (a access) upload(w http.ResponseWriter, r *http.Request, u user) {
	id, ok := requestID(w, r)
	if !ok {
		return
	}
	if u.Role != "transport" && u.Role != "dispatcher" {
		fail(w, http.StatusForbidden, "forbidden")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, fileLimit+8192)
	parts, err := r.MultipartReader()
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_attachment")
		return
	}
	part, err := parts.NextPart()
	if err != nil || part.FormName() != "file" {
		fail(w, http.StatusBadRequest, "invalid_attachment")
		return
	}
	name := path.Base(strings.ReplaceAll(part.FileName(), `\`, `/`))
	data, err := io.ReadAll(io.LimitReader(part, fileLimit+1))
	if err != nil || len(data) == 0 || len(data) > fileLimit || name == "." || name == "/" ||
		utf8.RuneCountInString(name) > 255 || strings.ContainsAny(name, "\x00\r\n") {
		fail(w, http.StatusBadRequest, "invalid_attachment")
		return
	}
	contentType := http.DetectContentType(data)
	kind := "accompanying"
	if u.Role == "transport" {
		kind = "delivery_proof"
	}
	if contentType != "application/pdf" && contentType != "image/jpeg" &&
		!(contentType == "image/png" && kind == "accompanying") {
		fail(w, http.StatusUnsupportedMediaType, "invalid_attachment_type")
		return
	}
	a.change(w, r, u, `INSERT INTO documents(request_id,uploaded_by,kind,file_name,mime_type,file_data)
		SELECT request_id,$2,$3::varchar,$4::varchar,$5::varchar,$6::bytea FROM transport_requests WHERE request_id=$1 AND
		(($3::varchar='delivery_proof' AND status='delivered') OR
		 ($3::varchar='accompanying' AND created_by=$2 AND department=$7 AND status IN ('draft','rework'))) FOR UPDATE`,
		id, u.ID, kind, name, contentType, data, u.Department)
}

func (a access) download(w http.ResponseWriter, r *http.Request, u user) {
	id, ok := requestID(w, r)
	if !ok {
		return
	}
	document, err := strconv.ParseInt(r.PathValue("document"), 10, 64)
	if err != nil || document < 1 {
		fail(w, http.StatusBadRequest, "invalid_attachment")
		return
	}
	var name, contentType string
	var data []byte
	err = a.db.QueryRow(r.Context(), `SELECT d.file_name,d.mime_type,d.file_data FROM documents d
		JOIN transport_requests r USING (request_id) WHERE `+requestScope+` AND r.request_id=$3 AND d.document_id=$4`,
		u.Role, u.Department, id, document).Scan(&name, &contentType, &data)
	if err != nil {
		workflowError(w, err)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	w.Header().Set("Content-Length", fmt.Sprint(len(data)))
	w.Write(data)
}
