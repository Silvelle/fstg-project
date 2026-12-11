import { useState } from "react";
import type { SubmitEvent } from "react";
import { api, ApiError, roles } from "./api";
import type { User } from "./api";

export function ChangePassword({ forced, onChanged, onError }: {
  forced: boolean; onChanged: () => Promise<void>; onError: (err: unknown) => void;
}) {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [formKey, setFormKey] = useState(0);

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setMessage("");
    if (values.get("newPassword") !== values.get("repeat")) {
      setMessage("Новые пароли не совпадают.");
      return;
    }
    setBusy(true);
    try {
      await api<void>("/password", "PUT", {
        currentPassword: values.get("currentPassword"), newPassword: values.get("newPassword"),
      });
      setFormKey((value) => value + 1);
      setMessage("Пароль изменён.");
      await onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.code === "invalid_current_password") setMessage("Текущий пароль неверен.");
      else if (err instanceof ApiError && err.status === 400) {
        setMessage("Новый пароль: от 12 до 72 байт, отличается от текущего.");
      } else onError(err);
    } finally {
      setBusy(false);
    }
  }

  return <form key={formKey} onSubmit={save}>
    <h2>{forced ? "Смените временный пароль" : "Смена пароля"}</h2>
    {forced && <p>Пароль выдан администратором. Придумайте свой, чтобы продолжить работу.</p>}
    <label>{forced ? "Временный пароль" : "Текущий пароль"}
      <input name="currentPassword" type="password" autoComplete="current-password" maxLength={72} required /></label>
    <label>Новый пароль
      <input name="newPassword" type="password" autoComplete="new-password" minLength={12} maxLength={72} required /></label>
    <label>Повторите новый пароль
      <input name="repeat" type="password" autoComplete="new-password" minLength={12} maxLength={72} required /></label>
    <button disabled={busy}>Сменить пароль</button>
    <span role="status">{message}</span>
  </form>;
}

export function DepartmentField({ departments, initial = "" }: { departments: string[]; initial?: string }) {
  const [custom, setCustom] = useState(false);
  return <>
    <label>Подразделение<select name={custom ? undefined : "department"} defaultValue={initial} required
      onChange={(event) => setCustom(event.target.selectedOptions[0].hasAttribute("data-new"))}>
      <option value="" disabled>Выберите подразделение</option>
      {departments.map((name) => <option key={name}>{name}</option>)}
      <option data-new>Добавить подразделение…</option>
    </select></label>
    {custom && <label>Название нового подразделения<input name="department" maxLength={150} required /></label>}
  </>;
}

export function NewAccount({ departments, onCreated, onError }: {
  departments: string[]; onCreated: () => void; onError: (err: unknown) => void;
}) {
  const [role, setRole] = useState<User["role"]>("dispatcher");
  const [message, setMessage] = useState("");
  const [temporary, setTemporary] = useState("");
  const [busy, setBusy] = useState(false);
  const [formKey, setFormKey] = useState(0);

  async function create(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setMessage("");
    setTemporary("");
    setBusy(true);
    try {
      const created = await api<{ user: User; temporaryPassword: string }>("/admin/users", "POST", {
        login: values.get("login"), name: values.get("name"), email: values.get("email"), role,
        department: values.get("department"),
        approvalOrder: role === "approver" ? Number(values.get("order")) : null,
      });
      setTemporary(created.temporaryPassword);
      setMessage(`Учётная запись ${created.user.login} создана. Временный пароль показан один раз, передайте его сотруднику:`);
      setRole("dispatcher");
      setFormKey((value) => value + 1);
      onCreated();
    } catch (err) {
      if (err instanceof ApiError && err.code === "login_in_use") setMessage("Такой логин уже существует.");
      else if (err instanceof ApiError && err.code === "approval_order_in_use") {
        setMessage("Этот номер уже занят в подразделении.");
      } else if (err instanceof ApiError && err.status === 400) {
        setMessage("Проверьте поля: логин из латиницы, цифр и . _ - (от 3 символов), корректный e-mail.");
      } else onError(err);
    } finally {
      setBusy(false);
    }
  }

  return <section>
    <h2>Новый сотрудник</h2>
    <form key={formKey} onSubmit={create}>
      <label>Логин<input name="login" autoComplete="off" pattern="[a-z0-9][a-z0-9._\-]{2,99}" required /></label>
      <label>ФИО<input name="name" maxLength={250} required /></label>
      <label>E-mail<input name="email" type="email" maxLength={254} required /></label>
      <label>Роль<select value={role} onChange={(event) => setRole(event.target.value as User["role"])}>
        {Object.entries(roles).map(([id, title]) => <option value={id} key={id}>{title}</option>)}</select></label>
      <DepartmentField departments={departments} />
      {role === "approver" &&
        <label>Порядок согласования<input name="order" type="number" min={1} max={2147483647} required /></label>}
      <button disabled={busy}>Создать</button>
    </form>
    {message && <p role="status">{message} {temporary && <code>{temporary}</code>}</p>}
  </section>;
}
