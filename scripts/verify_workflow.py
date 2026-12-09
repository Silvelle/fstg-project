"""Exercise the freight workflow over HTTP using four separate sessions."""

import subprocess
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from verify_access import Client, PASSWORD, compose, sql


def upload(client, url, status, data, name):
    boundary = "fztg-file-boundary"
    payload = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"'
               '\r\nContent-Type: application/octet-stream\r\n\r\n').encode()
    payload += data + f"\r\n--{boundary}--\r\n".encode()
    client.request("POST", url + "/documents", status, payload,
                   content_type=f"multipart/form-data; boundary={boundary}")


def main():
    dispatcher, approver, transport, admin = Client(), Client(), Client(), Client()
    for role, client in zip(("dispatcher", "approver", "transport", "admin"), (dispatcher, approver, transport, admin)):
        compose("backend", "fztg-server", "set-password", f"{role}.demo", stdin=PASSWORD + "\n")
        client.login(f"{role}.demo")

    def new_draft(client):
        return client.request("POST", "/requests", 201, {})

    another_dispatcher_session = Client()
    another_dispatcher_session.login("dispatcher.demo")
    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = list(pool.map(new_draft, (dispatcher, another_dispatcher_session)))
    assert first["number"] != second["number"]
    first_url, second_url = (f"/requests/{item['id']}" for item in (first, second))
    dispatcher.request("POST", first_url + "/submit", 422)
    dispatcher.request("DELETE", "/session", 204)
    dispatcher.login("dispatcher.demo")
    assert dispatcher.request("GET", first_url, 200)["request"]["registration_number"] == first["number"]
    transport.request("GET", first_url, 404)
    print("PASS Concurrent draft numbers, persistence after sign-in, and rejected incomplete submission")

    admin.request("PUT", "/admin/catalog/address/Terminal-A", 204, {"active": True})
    admin.request("PUT", "/admin/catalog/address/Terminal-B", 204, {"active": True})
    admin.request("PUT", "/admin/catalog/cargo/Parcels", 204, {"active": True})
    admin.request("PUT", "/admin/catalog/counterparty/Partner", 204, {"active": True})
    admin.request("PUT", "/admin/fleet/vehicles/TEST-03", 204, {
        "vehicleType": "Грузовой фургон", "category": "B", "weight": 1000, "volume": 5, "active": True})
    admin.request("PUT", "/admin/fleet/drivers/TEST-03", 204, {"name": "Test driver", "categories": ["B", "C"], "active": True})
    day = datetime.now(timezone.utc) + timedelta(days=5)
    payload = {"cargo": "Учебный груз", "cargoType": "Parcels", "origin": "Terminal-A",
               "destination": "Terminal-B", "counterparty": "Partner", "vehicleType": "Грузовой фургон",
               "weight": 200, "volume": 2, "pickup": day.isoformat(), "delivery": (day + timedelta(hours=4)).isoformat()}
    assert dispatcher.request("PUT", first_url, 200, payload | {"origin": "Unlisted"})["number"] == first["number"]
    dispatcher.request("POST", first_url + "/submit", 422)
    dispatcher.request("PUT", first_url, 200, payload)
    dispatcher.request("PUT", second_url, 200, payload)
    pdf = dispatcher.request("GET", f"/reports/request?format=pdf&id={first['id']}", 200, raw=True)
    assert pdf.startswith(b"%PDF-")
    upload(dispatcher, first_url, 415, b"not a document", "wrong.pdf")
    upload(dispatcher, first_url, 204, pdf, "request.pdf")
    print("PASS Catalog-backed submission, PDF generation, and attachment type validation")

    for url in (first_url, second_url):
        dispatcher.request("POST", url + "/submit", 204)
    assert approver.request("GET", "/inbox", 200)
    for client, order, reason in ((dispatcher, None, "unfinished_requests"), (approver, 1, "pending_approvals")):
        account = client.request("GET", "/session", 200)
        path = f"/admin/users/{account['id']}"
        assert admin.request("PATCH", path, 409, {"department": "Новая дирекция", "approvalOrder": order})["error"] == reason
        assert admin.request("DELETE", path, 409)["error"] == reason
    dispatcher.request("POST", first_url + "/approval", 403, {"decision": "approved"})
    approver.request("POST", first_url + "/approval", 204, {"decision": "rework", "comment": "Review the route coordinates"})
    dispatcher.request("POST", first_url + "/submit", 204)
    approver.request("POST", first_url + "/approval", 204, {"decision": "approved"})
    approver.request("POST", second_url + "/approval", 204, {"decision": "approved"})
    result = dispatcher.request("GET", first_url, 200)
    assert [step["decision"] for step in result["approval"]] == ["rework", "approved"]
    rejected = new_draft(dispatcher)
    rejected_url = f"/requests/{rejected['id']}"
    dispatcher.request("PUT", rejected_url, 200, payload)
    dispatcher.request("POST", rejected_url + "/submit", 204)
    approver.request("POST", rejected_url + "/approval", 204, {"decision": "rejected", "comment": "The shipment was withdrawn"})
    assert dispatcher.request("GET", rejected_url, 200)["request"]["status"] == "rejected"
    print("PASS Notifications, return and resubmission preserve approval cycles, and rejection is recorded")

    assert len(transport.request("GET", first_url + "/availability", 200)["vehicles"]) >= 2
    transport.request("POST", first_url + "/assign", 204, {"vehicleId": 1, "driverId": 1})
    transport.request("POST", second_url + "/assign", 409, {"vehicleId": 1, "driverId": 2})
    transport.request("POST", second_url + "/assign", 409, {"vehicleId": 2, "driverId": 1})
    assert 1 not in [row["id"] for row in transport.request("GET", second_url + "/availability", 200)["vehicles"]]
    # The seeded request is an independent fixture; move its old reservation into the past.
    sql("""BEGIN; SET LOCAL app.user_id='3'; ALTER TABLE transport_requests DISABLE TRIGGER request_guard;
        UPDATE transport_requests SET planned_pickup_at=now()-interval '31 minutes',planned_delivery_at=now()+interval '1 hour' WHERE request_id=1;
        ALTER TABLE transport_requests ENABLE TRIGGER request_guard; SELECT enqueue_late_pickup_alerts(); SELECT enqueue_late_pickup_alerts(); COMMIT;""")
    assert sum("не подан" in item["message"] for item in transport.request("GET", "/inbox", 200)) == 1
    transport.request("POST", first_url + "/execution", 204, {"status": "in_transit", "at": day.isoformat()})
    transport.request("POST", first_url + "/execution", 204,
                      {"status": "delivered", "at": (day + timedelta(hours=5)).isoformat()})
    transport.request("POST", first_url + "/execution", 422, {"status": "closed"})
    upload(transport, first_url, 204, pdf, "delivery.pdf")
    transport.request("POST", first_url + "/execution", 204, {"status": "closed"})
    transport.request("POST", second_url + "/assign", 204, {"vehicleId": 1, "driverId": 1})
    upload(transport, first_url, 404, pdf, "another.pdf")
    closed = dispatcher.request("GET", first_url, 200)
    assert closed["request"]["status"] == "closed" and len(closed["history"]) >= 8
    assert dispatcher.request("GET", first_url + f"/documents/{closed['documents'][-1]['document_id']}", 200, raw=True) == pdf
    assert second["number"] in [row["registration_number"] for row in transport.request("GET", "/schedule", 200)]
    dispatcher.request("GET", "/schedule", 403)
    print("PASS Booking conflicts, overdue alert deduplication, proof of delivery, immutable closure and resource release")

    urls = []
    for _ in range(2):
        created = dispatcher.request("POST", "/requests", 201, payload)
        url = f"/requests/{created['id']}"
        dispatcher.request("POST", url + "/submit", 204)
        approver.request("POST", url + "/approval", 204, {"decision": "approved"})
        urls.append(url)
    concurrent_transport = Client()
    concurrent_transport.login("transport.demo")

    def book(item):
        client, url = item
        try:
            client.request("POST", url + "/assign", 204, {"vehicleId": 2, "driverId": 2})
            return 204
        except AssertionError as mismatch:
            if mismatch.args[0][3] == 409:
                return 409
            raise

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(book, zip((transport, concurrent_transport), urls))) == [204, 409]
    print("PASS Only one of two concurrent assignments of the same resources succeeds")

    register = dispatcher.request("GET", f"/reports/register?format=csv&q={first['number'].split('-')[-1]}",
                                  200, raw=True)
    assert first["number"] in register.decode("utf-8-sig")
    for kind in ("register", "punctuality", "workload"):
        workbook = admin.request("GET", f"/reports/{kind}?format=xlsx", 200, raw=True)
        with ZipFile(BytesIO(workbook)) as archive:
            assert "xl/worksheets/sheet1.xml" in archive.namelist()
    assert admin.request("GET", "/reports/punctuality?format=pdf", 200, raw=True).startswith(b"%PDF-")
    print("PASS Scoped CSV, valid XLSX reports and printable PDF reports")

    with TemporaryDirectory() as directory:
        archive = Path(subprocess.check_output(["sh", "scripts/backup.sh", directory], text=True).strip())
        subprocess.run(["sh", "scripts/restore-check.sh", str(archive)], check=True)
        compose("db", "createdb", "-U", "fztg", "acceptance_restore")
        with archive.open("rb") as source:
            subprocess.run(["docker", "compose", "exec", "-T", "db", "pg_restore", "-U", "fztg",
                            "--exit-on-error", "-d", "acceptance_restore"], stdin=source, check=True)
        result = subprocess.check_output(["docker", "compose", "exec", "-T", "db", "psql", "-U", "fztg", "-d",
                                          "acceptance_restore", "-Atc", "SELECT count(*) FROM documents d "
                                          "JOIN transport_requests r USING (request_id) WHERE status='closed' AND kind='delivery_proof';"], text=True)
        assert result.strip() == "1"
    print("PASS Backup restores a closed request with its delivery attachment")


if __name__ == "__main__":
    main()
