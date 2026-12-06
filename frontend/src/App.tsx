import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError, roles } from "./api";
import type { User } from "./api";

type RequestSummary = { id: number; number: string; department: string; status: string };
const statuses: Record<string, string> = {
  draft: "Черновик", submitted: "На согласовании", rework: "На доработке",
  approved: "Согласована", rejected: "Отклонена", assigned: "Назначена",
  in_transit: "В пути", delivered: "Доставлена", closed: "Закрыта",
};

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    api<User>("/session").then(setUser).catch((err) => {
      if (!(err instanceof ApiError && err.status === 401)) setError("Не удалось подключиться к системе.");
    }).finally(() => setLoading(false));
  }, []);

  function showError(err: unknown) {
    if (err instanceof ApiError && err.status === 401) {
      setUser(null);
      setError("Сеанс завершён. Войдите снова.");
    } else {
      setError("Не удалось выполнить запрос.");
    }
  }

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError("");
    setBusy(true);
    try {
      await api<void>("/session", "POST", { login: form.get("login"), password: form.get("password") });
      setUser(await api<User>("/session"));
    } catch (err) {
      if (err instanceof ApiError && [400, 401].includes(err.status)) {
        setError("Неверный логин или пароль, либо вход временно заблокирован.");
      } else {
        showError(err);
      }
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    setError("");
    setBusy(true);
    try {
      await api<void>("/session", "DELETE");
      setUser(null);
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <h1>Заявки на транспортировку грузов</h1>
    {error && <p role="alert">{error}</p>}
    {loading ? <p role="status">Загрузка…</p> : user ? <>
      <header><p><strong>{user.name}</strong><br />{roles[user.role]} · {user.department}</p>
        <button disabled={busy} onClick={signOut}>Выйти</button></header>
      <Workspace user={user} onError={showError} refreshProfile={() => api<User>("/session").then(setUser)} />
    </> : <form onSubmit={signIn}>
      <h2>Вход в систему</h2>
      <label>Логин<input name="login" autoComplete="username" required /></label>
      <label>Пароль<input name="password" type="password" autoComplete="current-password" required /></label>
      <button disabled={busy}>Войти</button>
    </form>}
  </>;
}

function Workspace({ user, onError, refreshProfile }: {
  user: User; onError: (err: unknown) => void; refreshProfile: () => Promise<void>;
}) {
  const [requests, setRequests] = useState<RequestSummary[] | null>(null);
  const [users, setUsers] = useState<User[] | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    api<RequestSummary[]>("/requests").then((items) => { if (active) setRequests(items); })
      .catch((err) => { if (active) onError(err); });
    if (user.role === "admin") {
      api<User[]>("/admin/users").then((items) => { if (active) setUsers(items); })
        .catch((err) => { if (active) onError(err); });
    }
    return () => { active = false; };
  }, [user.role, revision]); // Refresh on entry and after an admin change, not on a timer.

  return <>
    <h2>Доступные заявки</h2>
    {requests === null ? <p>Получаем список…</p> : requests.length === 0 ? <p>Нет доступных заявок.</p> :
      <ul>{requests.map((request) => <li key={request.id}>
        {request.number} · {request.department} · {statuses[request.status] ?? request.status}
      </li>)}</ul>}
    {user.role === "admin" && <section>
      <h2>Подразделения и порядок согласования</h2>
      {users === null ? <p>Получаем список…</p> : users.map((employee) =>
        <EmployeeSettings key={employee.id} employee={employee} onError={onError} onSaved={async () => {
          setRevision((value) => value + 1);
          if (employee.id === user.id) await refreshProfile();
        }} />)}
    </section>}
  </>;
}

function EmployeeSettings({ employee, onError, onSaved }: {
  employee: User; onError: (err: unknown) => void; onSaved: () => Promise<void>;
}) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setMessage("");
    setBusy(true);
    try {
      await api<void>(`/admin/users/${employee.id}`, "PATCH", {
        department: values.get("department"),
        approvalOrder: employee.role === "approver" ? Number(values.get("order")) : null,
      });
      await onSaved();
      setMessage("Сохранено.");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) setMessage("Этот номер уже занят в подразделении.");
      else if (err instanceof ApiError && err.status === 400) setMessage("Проверьте подразделение и номер.");
      else onError(err);
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={save} className="employee">
    <h3>{employee.name} · {roles[employee.role]}</h3>
    <label>Подразделение<input name="department" defaultValue={employee.department} maxLength={150} required /></label>
    {employee.role === "approver" &&
      <label>Порядок согласования<input name="order" type="number" min={1} max={2147483647}
        defaultValue={employee.approvalOrder ?? ""} required /></label>}
    <button disabled={busy}>Сохранить</button>
    <span role="status">{message}</span>
  </form>;
}
