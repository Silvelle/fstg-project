package access

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jung-kurt/gofpdf"
	"github.com/xuri/excelize/v2"
)

const reportFilters = `
	AND ($3='' OR strpos(lower(r.registration_number),lower($3))>0
	          OR strpos(lower(r.cargo_name),lower($3))>0 OR strpos(lower(r.counterparty_name),lower($3))>0)
	AND ($4='' OR r.status=$4)
	AND ($5::timestamptz IS NULL OR r.planned_pickup_at >= $5)
	AND ($6::timestamptz IS NULL OR r.planned_pickup_at < $6)
	AND ($7='' OR strpos(lower(r.origin_address),lower($7))>0 OR strpos(lower(r.destination_address),lower($7))>0)
	AND ($8='' OR r.required_vehicle_type=$8)
	AND ($9::bigint IS NULL OR r.driver_id=$9)
	AND ($10::timestamptz IS NULL OR r.created_at >= $10)
	AND ($11::timestamptz IS NULL OR r.created_at < $11)
	AND ($12::timestamptz IS NULL OR r.actual_delivery_at >= $12)
	AND ($13::timestamptz IS NULL OR r.actual_delivery_at < $13)`

func requestFilters(w http.ResponseWriter, r *http.Request, u user) ([]any, string, bool) {
	query := r.URL.Query()
	args := []any{u.Role, u.Department, query.Get("q"), query.Get("status"), nil, nil, query.Get("route"), query.Get("vehicleType"), nil, nil, nil, nil, nil}
	for _, key := range []string{"q", "status", "route", "vehicleType"} {
		if len(query.Get(key)) > 1000 || strings.ContainsRune(query.Get(key), 0) {
			fail(w, http.StatusBadRequest, "invalid_filter")
			return nil, "", false
		}
	}
	for _, filter := range []struct {
		name  string
		index int
		end   bool
	}{{"from", 4, false}, {"to", 5, true}, {"createdFrom", 9, false}, {"createdTo", 10, true},
		{"deliveredFrom", 11, false}, {"deliveredTo", 12, true}} {
		if value := query.Get(filter.name); value != "" {
			day, err := time.ParseInLocation(time.DateOnly, value, time.FixedZone("MSK", 3*3600))
			if err != nil {
				fail(w, http.StatusBadRequest, "invalid_filter_date")
				return nil, "", false
			}
			if filter.end {
				day = day.AddDate(0, 0, 1)
			}
			args[filter.index] = day
		}
	}
	if value := query.Get("driver"); value != "" {
		id, err := strconv.ParseInt(value, 10, 64)
		if err != nil || id < 1 {
			fail(w, http.StatusBadRequest, "invalid_filter_driver")
			return nil, "", false
		}
		args[8] = id
	}
	order := map[string]string{
		"pickup":  "r.planned_pickup_at NULLS LAST,r.request_id",
		"created": "r.created_at DESC,r.request_id DESC",
		"status":  "r.status,r.request_id DESC",
	}[query.Get("sort")]
	if order == "" {
		order = "r.request_id DESC"
		if u.Role == "transport" {
			order = "(r.status='approved') DESC,r.planned_pickup_at NULLS LAST,r.request_id"
		}
	}
	return args, order, true
}

func (a access) report(w http.ResponseWriter, r *http.Request, u user) {
	kind, format := r.PathValue("kind"), r.URL.Query().Get("format")
	args, order, ok := requestFilters(w, r, u)
	if !ok {
		return
	}
	title := ""
	heading := []string{}
	query := ""
	var notes []string
	switch kind {
	case "request":
		id, err := strconv.ParseInt(r.URL.Query().Get("id"), 10, 64)
		if err != nil || id < 1 || format != "pdf" {
			fail(w, http.StatusBadRequest, "invalid_report")
			return
		}
		a.printRequest(w, r, u, id)
		return
	case "register":
		title = "Реестр заявок"
		heading = []string{"Номер", "Подразделение", "Статус", "Груз", "Откуда", "Куда", "Подача (МСК)"}
		query = `SELECT r.registration_number,r.department,r.status,coalesce(r.cargo_name,''),
			coalesce(r.origin_address,''),coalesce(r.destination_address,''),
			coalesce(to_char(r.planned_pickup_at AT TIME ZONE 'Europe/Moscow','YYYY-MM-DD HH24:MI'),'')
			FROM transport_requests r WHERE ` + requestScope + reportFilters + ` ORDER BY ` + order
		ok = format == "csv" || format == "xlsx"
	case "punctuality":
		title = "Соблюдение сроков"
		heading = []string{"Номер", "Подача план", "Подача факт", "Опоздание, мин", "Доставка план", "Доставка факт", "Опоздание, мин"}
		query = `SELECT r.registration_number,r.planned_pickup_at::text,coalesce(r.actual_pickup_at::text,''),
			coalesce(round(extract(epoch FROM r.actual_pickup_at-r.planned_pickup_at)/60,1)::text,''),
			r.planned_delivery_at::text,coalesce(r.actual_delivery_at::text,''),
			coalesce(round(extract(epoch FROM r.actual_delivery_at-r.planned_delivery_at)/60,1)::text,'')
			FROM transport_requests r WHERE ` + requestScope + reportFilters + `
			 AND r.status IN ('approved','assigned','in_transit','delivered','closed') ORDER BY ` + order
		ok = format == "xlsx" || format == "pdf"
	case "workload":
		title = "Загрузка транспорта и водителей"
		heading = []string{"Ресурс", "Наименование", "Закрыто заявок"}
		query = `WITH eligible AS (SELECT r.vehicle_id,r.driver_id FROM transport_requests r
			WHERE ` + requestScope + reportFilters + ` AND r.status='closed')
			SELECT 'ТС',v.plate_number,count(*)::text FROM eligible JOIN vehicles v USING(vehicle_id) GROUP BY v.vehicle_id
			UNION ALL SELECT 'Водитель',d.full_name,count(*)::text FROM eligible JOIN drivers d USING(driver_id)
			GROUP BY d.driver_id ORDER BY 1,2`
		ok = format == "xlsx"
	default:
		ok = false
	}
	if !ok {
		fail(w, http.StatusBadRequest, "invalid_report")
		return
	}
	rows, err := a.db.Query(r.Context(), query+` LIMIT 10001`, args...)
	if err != nil {
		internalError(w, err)
		return
	}
	defer rows.Close()
	table := [][]string{heading}
	for rows.Next() {
		row := make([]string, len(heading))
		fields := make([]any, len(row))
		for i := range row {
			fields[i] = &row[i]
		}
		if err := rows.Scan(fields...); err != nil {
			internalError(w, err)
			return
		}
		table = append(table, row)
	}
	if err := rows.Err(); err != nil {
		internalError(w, err)
		return
	}
	if len(table) > 10001 || (format == "pdf" && len(table) > 501) {
		fail(w, http.StatusUnprocessableEntity, "narrow_report_filters")
		return
	}
	if kind == "punctuality" {
		for _, column := range []int{3, 6} {
			measured, late := 0, 0
			for _, row := range table[1:] {
				if deviation, err := strconv.ParseFloat(row[column], 64); err == nil {
					measured++
					if deviation > 0 {
						late++
					}
				}
			}
			label := map[int]string{3: "Подача", 6: "Доставка"}[column]
			line := fmt.Sprintf("%s: %d из %d с опозданием", label, late, measured)
			if measured > 0 {
				line = fmt.Sprintf("%s (%.1f%%)", line, 100*float64(late)/float64(measured))
			}
			notes = append(notes, line)
		}
	}
	a.writeReport(w, kind, format, title, notes, table)
}

func (a access) printRequest(w http.ResponseWriter, r *http.Request, u user, id int64) {
	var number, department, cargo, origin, destination, status, counterparty, weight, volume, pickup, delivery, approval string
	err := a.db.QueryRow(r.Context(), `SELECT r.registration_number,r.department,coalesce(r.cargo_name,''),
		coalesce(r.origin_address,''),coalesce(r.destination_address,''),r.status,coalesce(r.counterparty_name,''),
		coalesce(r.weight_kg::text,''),coalesce(r.volume_m3::text,''),
		coalesce(r.planned_pickup_at::text,''),coalesce(r.planned_delivery_at::text,''),
		coalesce((SELECT string_agg(s.approver_name||': '||s.decision, E'\n' ORDER BY s.step_no)
		  FROM approval_steps s WHERE s.request_id=r.request_id AND s.cycle_no=r.approval_cycle),'')
		FROM transport_requests r WHERE `+requestScope+` AND r.request_id=$3`, u.Role, u.Department, id).
		Scan(&number, &department, &cargo, &origin, &destination, &status, &counterparty, &weight, &volume, &pickup, &delivery, &approval)
	if err != nil {
		workflowError(w, err)
		return
	}
	a.writeReport(w, "request", "pdf", "Заявка "+number, nil, [][]string{
		{"Поле", "Значение"}, {"Подразделение", department}, {"Статус", status}, {"Груз", cargo}, {"Масса, кг", weight},
		{"Объём, м³", volume}, {"Откуда", origin}, {"Куда", destination}, {"Контрагент", counterparty},
		{"Подача", pickup}, {"Доставка", delivery}, {"Согласование", approval},
	})
}

func (a access) writeReport(w http.ResponseWriter, kind, format, title string, notes []string, table [][]string) {
	var buffer bytes.Buffer
	var err error
	contentType := ""
	switch format {
	case "csv":
		contentType = "text/csv; charset=utf-8"
		buffer.WriteString("\uFEFF")
		writer := csv.NewWriter(&buffer)
		// Avoid spreadsheet formula evaluation for user-supplied values.
		for _, row := range table {
			for i, value := range row {
				if strings.HasPrefix(strings.TrimLeft(value, " \t\r\n"), "=") || strings.HasPrefix(strings.TrimLeft(value, " \t\r\n"), "+") ||
					strings.HasPrefix(strings.TrimLeft(value, " \t\r\n"), "-") || strings.HasPrefix(strings.TrimLeft(value, " \t\r\n"), "@") {
					row[i] = "'" + value
				}
			}
		}
		err = writer.WriteAll(table)
	case "xlsx":
		contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
		book := excelize.NewFile()
		defer book.Close()
		for i, row := range table {
			values := make([]any, len(row))
			for j, value := range row {
				values[j] = value
			}
			if err = book.SetSheetRow("Sheet1", fmt.Sprintf("A%d", i+1), &values); err != nil {
				break
			}
		}
		for i, note := range notes {
			if err == nil {
				err = book.SetCellStr("Sheet1", fmt.Sprintf("A%d", len(table)+i+2), note)
			}
		}
		if err == nil {
			err = book.Write(&buffer)
		}
	case "pdf":
		contentType = "application/pdf"
		err = pdfReport(&buffer, title, notes, table)
	}
	if err != nil {
		internalError(w, err)
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.%s"`, kind, format))
	w.Write(buffer.Bytes())
}

func pdfReport(buffer *bytes.Buffer, title string, notes []string, table [][]string) error {
	font, err := os.ReadFile("/usr/share/fonts/dejavu/DejaVuSans.ttf")
	if err != nil {
		return err
	}
	pdf := gofpdf.New("L", "mm", "A4", "")
	pdf.AddUTF8FontFromBytes("DejaVu", "", font)
	pdf.SetHeaderFunc(func() {
		pdf.SetFont("DejaVu", "", 13)
		pdf.CellFormat(277, 9, title, "", 1, "L", false, 0, "")
		pdf.SetFont("DejaVu", "", 9)
		pdf.CellFormat(277, 7, strings.Join(table[0], " | "), "B", 1, "L", false, 0, "")
	})
	pdf.AddPage()
	for _, note := range notes {
		pdf.MultiCell(277, 6, note, "", "L", false)
	}
	for _, row := range table[1:] {
		parts := make([]string, len(row))
		for i, value := range row {
			if !utf8.ValidString(value) {
				value = strings.ToValidUTF8(value, "�")
			}
			parts[i] = value
		}
		pdf.MultiCell(277, 6, strings.Join(parts, " | "), "B", "L", false)
	}
	return pdf.Output(buffer)
}
