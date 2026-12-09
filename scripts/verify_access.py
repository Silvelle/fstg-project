"""HTTP integration checks for the disposable stack started by verify-access.sh."""

import json
import os
import subprocess
from http.cookiejar import CookieJar
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, Request, build_opener

ORIGIN = os.environ["FZTG_ORIGIN"]
PASSWORD = "local-integration-password"


def compose(*args, stdin=None):
    subprocess.run(["docker", "compose", "exec", "-T", *args],
                   input=stdin, text=True, check=True, stdout=subprocess.DEVNULL)


def sql(statement):
    compose("db", "psql", "-v", "ON_ERROR_STOP=1", "-U", "fztg", "-d", "as_fztg", "-c", statement)


class Client:
    def __init__(self):
        self.cookies = CookieJar()
        self.opener = build_opener(HTTPCookieProcessor(self.cookies))

    def request(self, method, path, status, body=None, origin=ORIGIN, cookie=None, content_type=None, raw=False):
        headers = {"Origin": origin}
        if body is not None:
            headers["Content-Type"] = content_type or "application/json"
        if cookie is not None:
            headers["Cookie"] = cookie
        request = Request(f"{ORIGIN}/api/v1{path}", method=method, headers=headers,
                          data=body if isinstance(body, bytes) else None if body is None else json.dumps(body).encode())
        try:
            response = self.opener.open(request, timeout=15)
        except HTTPError as err:
            response = err
        with response:
            assert response.code == status, (method, path, status, response.code, response.read())
            data = response.read()
            return data if raw else json.loads(data) if data else None

    def login(self, login, status=204, password=PASSWORD):
        self.request("POST", "/session", status, {"login": login, "password": password})


def main():
    for role in ("dispatcher", "approver", "admin", "transport"):
        compose("backend", "fztg-server", "set-password", f"{role}.demo", stdin=PASSWORD + "\n")

    sql("""
        INSERT INTO users(department, login, password_hash, full_name, email, role, approval_order)
        VALUES ('Другой отдел', 'other.demo', '!LOGIN_DISABLED!', 'Другой диспетчер', 'other@example.invalid', 'dispatcher', NULL),
               ('Логистика', 'second.demo', '!LOGIN_DISABLED!', 'Второй согласующий', 'second@example.invalid', 'approver', 2);
        SELECT set_config('app.user_id', (SELECT user_id::text FROM users WHERE login = 'other.demo'), true);
        INSERT INTO transport_requests(department, created_by)
        SELECT department, user_id FROM users WHERE login = 'other.demo';
    """)

    dispatcher = Client()
    dispatcher.request("GET", "/requests", 401)
    dispatcher.request("POST", "/session", 403, {"login": "dispatcher.demo", "password": PASSWORD},
                       origin="https://invalid.example")
    dispatcher.login("dispatcher.demo")
    cookie = next(iter(dispatcher.cookies))
    assert cookie.has_nonstandard_attr("HttpOnly") and cookie.get_nonstandard_attr("SameSite") == "Strict"
    assert dispatcher.request("GET", "/session", 200)["role"] == "dispatcher"
    requests = dispatcher.request("GET", "/requests?department=other", 200)
    assert len(requests) == 1 and requests[0]["department"] == "Логистика"
    dispatcher.request("POST", "/requests/1/approval", 403)
    dispatcher.request("PATCH", "/admin/users/2", 403, {"department": "Test", "approvalOrder": 4})
    print("PASS Dispatcher sees own department only and cannot approve or administer")

    approver = Client()
    approver.login("approver.demo")
    approver.request("POST", "/requests/1/approval", 404, {"decision": "approved"})
    transport = Client()
    transport.login("transport.demo")
    assert [row["status"] for row in transport.request("GET", "/requests", 200)] == ["assigned"]
    print("PASS Approver role gate and transport access scope")

    admin = Client()
    admin.login("admin.demo")
    assert len(admin.request("GET", "/requests", 200)) == 2
    accounts = admin.request("GET", "/admin/users", 200)
    names = {account["id"]: account["name"] for account in accounts}
    for client in (dispatcher, approver, transport, admin):
        catalog = client.request("GET", "/catalog", 200)
        assert catalog["vehicleTypes"] and any(entry["kind"] == "address" for entry in catalog["entries"])
        if client is admin:
            assert catalog["vehicles"] and all(driver["categories"] for driver in catalog["drivers"])
        else:
            assert catalog["drivers"] == [] and catalog["vehicles"] == []
            client.request("GET", "/admin/users", 403)
        detail = client.request("GET", "/requests/1", 200)
        request = detail["request"]
        assert request["status"] == "assigned" and request["plate_number"] == "DEMO-001"
        assert request["driver_name"] == "Водитель 1 (пример)"
        assert request["creator_name"] == names[request["created_by"]]
        assert all(entry["changed_by_name"] == names[entry["changed_by"]] for entry in detail["history"])
    assert approver.request("GET", "/inbox", 200)
    approver_id = next(account["id"] for account in accounts if account["login"] == "approver.demo")
    path = f"/admin/users/{approver_id}"
    admin.request("PATCH", path, 409, {"department": "Логистика", "approvalOrder": 2})
    admin.request("PATCH", path, 204, {"department": "Новая дирекция", "approvalOrder": 3})
    profile = approver.request("GET", "/session", 200)
    assert profile["department"] == "Новая дирекция" and profile["approvalOrder"] == 3
    assert approver.request("GET", "/requests", 200) == []
    approver.request("GET", "/requests/1", 404)
    assert approver.request("GET", "/inbox", 200) == []
    print("PASS Administrator can configure departments and approval order; duplicates are rejected")

    account = {"login": "new.dispatcher", "name": "Новый диспетчер", "email": "new@example.invalid",
               "role": "dispatcher", "department": "Новая дирекция", "approvalOrder": None}
    dispatcher.request("POST", "/admin/users", 403, account)
    admin.request("POST", "/admin/users", 403, account, origin="https://invalid.example")
    admin.request("POST", "/admin/users", 400, {**account, "login": "Bad Login"})
    admin.request("POST", "/admin/users", 400, {**account, "approvalOrder": 1})
    admin.request("POST", "/admin/users", 400, {**account, "role": "approver"})
    created = admin.request("POST", "/admin/users", 201, account)
    temporary = created["temporaryPassword"]
    assert created["user"]["mustChangePassword"] is True
    admin.request("POST", "/admin/users", 409, account)
    admin.request("POST", "/admin/users", 409, {**account, "login": "second.approver", "role": "approver",
                                               "department": "Логистика", "approvalOrder": 2})
    newcomer = Client()
    newcomer.login("new.dispatcher", password=temporary)
    assert newcomer.request("GET", "/session", 200)["mustChangePassword"] is True
    newcomer.request("GET", "/requests", 403)
    newcomer.request("PUT", "/password", 403, {"currentPassword": "wrong-password", "newPassword": PASSWORD})
    newcomer.request("PUT", "/password", 400, {"currentPassword": temporary, "newPassword": "short"})
    newcomer.request("PUT", "/password", 400, {"currentPassword": temporary, "newPassword": temporary})
    newcomer.request("PUT", "/password", 204, {"currentPassword": temporary, "newPassword": PASSWORD})
    assert newcomer.request("GET", "/session", 200)["mustChangePassword"] is False
    assert newcomer.request("GET", "/requests", 200) == []
    Client().login("new.dispatcher", 401, temporary)
    Client().login("new.dispatcher", password=PASSWORD)
    print("PASS Administrator creates accounts; the one-time password must be replaced before any other access")

    newcomer_id = next(a["id"] for a in admin.request("GET", "/admin/users", 200) if a["login"] == "new.dispatcher")
    other_id = next(a["id"] for a in admin.request("GET", "/admin/users", 200) if a["login"] == "other.demo")
    second_id = next(a["id"] for a in admin.request("GET", "/admin/users", 200) if a["login"] == "second.demo")
    admin_id = admin.request("GET", "/session", 200)["id"]
    dispatcher.request("DELETE", f"/admin/users/{newcomer_id}", 403)
    admin.request("DELETE", f"/admin/users/{newcomer_id}", 403, origin="https://invalid.example")
    admin.request("DELETE", f"/admin/users/{admin_id}", 409)
    admin.request("DELETE", f"/admin/users/{other_id}", 409)  # has an unfinished draft
    admin.request("DELETE", f"/admin/users/{newcomer_id}", 204)
    newcomer.request("GET", "/session", 401)
    Client().login("new.dispatcher", 401, PASSWORD)
    assert all(a["login"] != "new.dispatcher" for a in admin.request("GET", "/admin/users", 200))
    admin.request("DELETE", f"/admin/users/{newcomer_id}", 404)
    admin.request("DELETE", f"/admin/users/{second_id}", 204)
    admin.request("POST", "/admin/users", 201, {**account, "login": "second.approver", "role": "approver",
                                                "department": "Логистика", "approvalOrder": 2})
    print("PASS Administrator removes accounts: sessions end, history stays, approval position is freed, "
          "self-removal and stranded drafts are refused")

    token = f"{cookie.name}={cookie.value}"
    dispatcher.request("DELETE", "/session", 403, origin="https://invalid.example")
    dispatcher.request("GET", "/session", 200)
    dispatcher.request("DELETE", "/session", 204)
    Client().request("GET", "/session", 401, cookie=token)
    print("PASS Cross-origin logout is blocked; valid logout revokes the server session")

    dispatcher.login("dispatcher.demo")
    previous = next(iter(dispatcher.cookies))
    dispatcher.login("approver.demo")
    dispatcher.request("GET", "/session", 401, cookie=f"{previous.name}={previous.value}")
    assert dispatcher.request("GET", "/session", 200)["role"] == "approver"
    print("PASS Switching accounts retires the old token without clearing the replacement session")

    dispatcher.login("dispatcher.demo")
    sql("""UPDATE auth.sessions SET last_seen_at = now() - interval '30 minutes 1 second'
           WHERE user_id = (SELECT user_id FROM users WHERE login = 'dispatcher.demo')""")
    dispatcher.request("GET", "/session", 401)
    print("PASS Session expires after 30 minutes idle")

    for _ in range(5):
        dispatcher.login("dispatcher.demo", 401, "wrong-password")
    dispatcher.login("dispatcher.demo", 401)
    sql("UPDATE users SET locked_until = now() - interval '1 second' WHERE login = 'dispatcher.demo'")
    dispatcher.login("dispatcher.demo")
    print("PASS Five failures lock out valid credentials until the lock expires")

    compose("backend", "fztg-server", "set-password", "dispatcher.demo", stdin=PASSWORD + "\n")
    dispatcher.request("GET", "/session", 401)
    print("PASS Password reset revokes existing sessions")


if __name__ == "__main__":
    main()
