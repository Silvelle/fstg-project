import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError, roles } from "./api";
import type { User } from "./api";
import { Register } from "./Workflow";
import { Directories } from "./Directories";
import { ChangePassword, DepartmentField, NewAccount } from "./Accounts";

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    let revision = 0;
    function sync() {
      const current = ++revision;
      const latest = () => active && current === revision;
      return api<User>("/session").then((profile) => {
        if (latest()) { setUser(profile); setError(""); }
      }).catch((err) => {
        if (!latest()) return;
        setUser(null);
        setError(err instanceof ApiError && err.status === 401 ? "" : "Не удалось подключиться к системе.");
      }).finally(() => { if (latest()) setLoading(false); });
    }
    function onStorage(event: StorageEvent) {
      if (event.key === "fztg-session") { setLoading(true); void sync(); }
    }
    window.addEventListener("storage", onStorage);
    void sync();
    return () => { active = false; window.removeEventListener("storage", onStorage); };
  }, []);

  function showError(err: unknown) {
    if (err instanceof ApiError && err.status === 401) {
      setUser(null);
      setError("Сеанс завершён. Войдите снова.");
    } else if (err instanceof ApiError && err.code === "password_change_required") {
      // The session cookie is shared by all tabs: another tab signed in with a one-time password.
      api<User>("/session").then(setUser).catch(showError);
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
      localStorage.setItem("fztg-session", String(Date.now()));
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
      localStorage.setItem("fztg-session", String(Date.now()));
    } catch (err) {
      showError(err);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <a className="skip" href="#content" onClick={(event) => {
      event.preventDefault(); document.getElementById("content")?.focus();
    }}>К содержанию</a>
    <header className="masthead">
      <div className="brand"><svg width="37" height="32" viewBox="0 0 37 32" aria-hidden="true">
        <path fill="none" stroke="currentColor" strokeWidth="3" d="M2 9 18.5 2 35 9v14l-16.5 7L2 23Zm0 0 16.5 7L35 9M18.5 16v14M10 5.5l16.5 7V20"/>
      </svg><b>ФЗТГ</b><span>Транспортная служба</span></div>
      {user && !loading && <div className="identity"><div><strong>{user.name}</strong>
        <small>{roles[user.role]} · {user.department}</small></div>
        <button className="secondary" disabled={busy} onClick={signOut}>Выйти</button></div>}
    </header>
    <main id="content" tabIndex={-1}>
      {error && <p role="alert">{error}</p>}
      {loading ? <p role="status">Загрузка…</p> : user ? (user.mustChangePassword
        ? <section className="narrow"><h1>Первый вход</h1><ChangePassword forced onError={showError} onChanged={async () => {
          setUser(await api<User>("/session")); localStorage.setItem("fztg-session", String(Date.now()));
        }} /></section>
        : <Workspace key={user.id} user={user} onError={showError} refreshProfile={() => api<User>("/session").then(setUser)} />)
        : <div className="signin">
          <div className="intro"><p className="eyebrow">Рабочее пространство</p>
            <h1>Заявки на<br />перевозку грузов</h1>
            <ol className="stages"><li>Заявка</li><li>Согласование</li><li>Перевозка</li></ol>
          </div>
          <form onSubmit={signIn} className="signin-form"><h2>Вход в систему</h2>
            <label>Логин<input name="login" autoComplete="username" autoCapitalize="none" spellCheck={false} required /></label>
            <label>Пароль<input name="password" type="password" autoComplete="current-password" required /></label>
            <button disabled={busy}>{busy ? "Входим…" : "Войти"} <span aria-hidden="true">→</span></button>
          </form>
        </div>}
    </main>
  </>;
}

function Workspace({ user, onError, refreshProfile }: {
  user: User; onError: (err: unknown) => void; refreshProfile: () => Promise<void>;
}) {
  const [hash, setHash] = useState(() => location.hash.slice(1));
  useEffect(() => {
    const change = () => setHash(location.hash.slice(1));
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  const pages = [
    ["requests", "Заявки"],
    ...(user.role === "admin" ? [["directories", "Справочники"], ["employees", "Сотрудники"]] : []),
    ["profile", "Профиль"],
  ];
  const [page, title] = pages.find(([id]) => id === hash) ?? pages[0];
  return <>
    <nav aria-label="Разделы">{pages.map(([id, name]) =>
      <a key={id} href={`#${id}`} aria-current={page === id ? "page" : undefined}>{name}</a>)}</nav>
    <div className="page-title"><p className="eyebrow">{user.department}</p><h1>{title}</h1></div>
    {page === "requests" && <Register user={user} onError={onError} />}
    {page === "directories" && <Directories onError={onError} />}
    {page === "employees" && <Employees user={user} onError={onError} refreshProfile={refreshProfile} />}
    {page === "profile" && <section className="narrow"><h2>{user.name}</h2>
      <p>{user.login} · {roles[user.role]} · {user.department}</p>
      <ChangePassword forced={false} onError={onError} onChanged={refreshProfile} /></section>}
  </>;
}

function Employees({ user, onError, refreshProfile }: {
  user: User; onError: (err: unknown) => void; refreshProfile: () => Promise<void>;
}) {
  const [users, setUsers] = useState<User[] | null>(null);
  const [revision, setRevision] = useState(0);
  const [employeeId, setEmployeeId] = useState("");

  useEffect(() => {
    let active = true;
    api<User[]>("/admin/users").then((items) => { if (active) setUsers(items); })
      .catch((err) => { if (active) onError(err); });
    return () => { active = false; };
  }, [revision]);

  if (!users) return <p role="status">Получаем список сотрудников…</p>;
  const departments = [...new Set(users.map((item) => item.department))].sort((a, b) => a.localeCompare(b, "ru"));
  const employee = users.find(({ id }) => String(id) === employeeId);
  const reload = () => setRevision((value) => value + 1);
  return <section className="narrow">
    <details><summary>Добавить сотрудника</summary><NewAccount departments={departments} onError={onError} onCreated={reload} /></details>
    <h2>Настройки сотрудника</h2>
    <label>Сотрудник<select value={employee?.id ?? ""} onChange={(event) => setEmployeeId(event.target.value)}>
      <option value="">Выберите сотрудника</option>{users.map((item) =>
        <option key={item.id} value={item.id}>{item.name} · {item.login}</option>)}</select></label>
    {employee && <EmployeeSettings key={employee.id} employee={employee} departments={departments}
      isSelf={employee.id === user.id} onError={onError} onSaved={async () => {
        reload(); if (employee.id === user.id) await refreshProfile();
      }} />}
  </section>;
}

function EmployeeSettings({ employee, departments, isSelf, onError, onSaved }: {
  employee: User; departments: string[]; isSelf: boolean; onError: (err: unknown) => void; onSaved: () => Promise<void>;
}) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function remove() {
    if (!window.confirm(`Удалить учётную запись «${employee.name}»? Вход будет закрыт, история заявок сохранится.`)) return;
    setMessage("");
    setBusy(true);
    try {
      await api<void>(`/admin/users/${employee.id}`, "DELETE");
      await onSaved();
    } catch (err) {
      const reasons: Record<string, string> = {
        unfinished_requests: "У диспетчера есть незавершённые заявки.",
        pending_approvals: "У согласующего есть заявки, ожидающие его решения.",
        last_admin: "Нельзя удалить последнего администратора.",
        user_not_found: "Учётная запись уже удалена.",
      };
      if (err instanceof ApiError && reasons[err.code]) setMessage(reasons[err.code]);
      else onError(err);
      setBusy(false);
    }
  }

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
      if (err instanceof ApiError && err.code === "approval_order_in_use") setMessage("Этот номер уже занят в подразделении.");
      else if (err instanceof ApiError && err.code === "unfinished_requests") setMessage("Нельзя перевести диспетчера: есть незавершённые заявки.");
      else if (err instanceof ApiError && err.code === "pending_approvals") setMessage("Нельзя перевести согласующего: есть заявки, ожидающие его решения.");
      else if (err instanceof ApiError && err.status === 400) setMessage("Проверьте подразделение и номер.");
      else onError(err);
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={save} className="employee">
    <h3>{employee.name} · {roles[employee.role]}</h3>
    <DepartmentField departments={departments} initial={employee.department} />
    {employee.role === "approver" &&
      <label>Порядок согласования<input name="order" type="number" min={1} max={2147483647}
        defaultValue={employee.approvalOrder ?? ""} required /></label>}
    <button disabled={busy}>Сохранить</button>
    {!isSelf && <button className="secondary" type="button" disabled={busy} onClick={remove}>Удалить</button>}
    <span role="status">{message}</span>
  </form>;
}
