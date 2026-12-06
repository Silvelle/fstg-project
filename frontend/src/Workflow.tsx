import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError } from "./api";
import type { User } from "./api";

type Summary = { id: number; number: string; department: string; status: string };
type RequestRecord = {
  request_id: number; registration_number: string; department: string; status: string;
  created_by: number; approval_cycle: number; cargo_name: string | null; cargo_type: string | null;
  origin_address: string | null; destination_address: string | null; counterparty_name: string | null;
  required_vehicle_type: string | null; special_conditions: string | null;
  weight_kg: number | null; volume_m3: number | null; planned_pickup_at: string | null;
  planned_delivery_at: string | null; actual_pickup_at: string | null; actual_delivery_at: string | null;
};
type Step = { approval_id: number; cycle_no: number; step_no: number; approver_id: number; approver_name: string; decision: string; comment: string | null };
type RequestDetails = {
  request: RequestRecord; approval: Step[];
  history: { history_id: number; changed_at: string; changed_by: number; new_values: RequestRecord }[];
  documents: { document_id: number; file_name: string; kind: string }[];
};
type InboxItem = { notification_id: number; message: string; created_at: string };
type Booking = { request_id: number; registration_number: string; planned_pickup_at: string; planned_delivery_at: string; plate_number: string; full_name: string };
export type Catalog = {
  entries: { kind: string; name: string; active: boolean }[];
  vehicleTypes: string[];
  vehicles: { plate_number: string; vehicle_type: string; required_category: string; capacity_kg: number; capacity_m3: number; is_active: boolean }[];
  drivers: { license_number: string; full_name: string; phone: string | null; categories: string[]; is_active: boolean }[];
};
const statuses: Record<string, string> = {
  draft: "Черновик", submitted: "На согласовании", rework: "На доработке",
  approved: "Согласована", rejected: "Отклонена", assigned: "Назначена",
  in_transit: "В пути", delivered: "Доставлена", closed: "Закрыта",
};
const decisions: Record<string, string> = { pending: "Ожидает решения", approved: "Согласовано", rejected: "Отклонено", rework: "На доработку" };
const messages: Record<string, string> = {
  conflict: "Конфликт назначения или повторяющаяся запись. Обновите список и попробуйте снова.",
  request_not_available: "Заявка недоступна или её состояние изменилось.",
  invalid_attachment_type: "Формат файла не поддерживается.",
  invalid_attachment: "Проверьте размер и имя файла (не более 10 МиБ).",
  invalid_decision_comment: "Для отклонения или возврата укажите причину от 10 символов.",
  "Request has missing mandatory fields": "Заполните все обязательные поля перед отправкой.",
  "Pickup must be within the next 90 calendar days": "Плановая подача должна быть в пределах 90 дней.",
  "Type capacity exceeded or unknown vehicle type": "Нет подходящего типа ТС для указанных массы и объёма.",
  "Approval chain is not configured": "В подразделении не настроено согласование.",
  "Choose active addresses, cargo type and counterparty from the directories": "Выберите действующие записи из справочников.",
  "Delivery proof required": "Перед закрытием приложите документ о доставке.",
};
export function explain(err: unknown) {
  if (err instanceof ApiError) return messages[err.detail ?? ""] ?? messages[err.code] ?? err.detail ?? "Проверьте данные и повторите.";
  return "Не удалось выполнить запрос.";
}
const showDate = (value: string | null) => value ? new Date(value).toLocaleString("ru-RU") : "—";
const localInput = (value?: string | null) => {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const iso = (value: FormDataEntryValue | null) => value ? new Date(String(value)).toISOString() : null;

export function Register({ user, onError }: { user: User; onError: (err: unknown) => void }) {
  const [items, setItems] = useState<Summary[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<number | "new" | null>(null);
  const [detail, setDetail] = useState<RequestDetails | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    Promise.all([api<Summary[]>(`/requests?${filter}`), api<InboxItem[]>("/inbox"), api<Catalog>("/catalog")])
      .then(([requests, notifications, directories]) => {
        if (active) { setItems(requests); setInbox(notifications); setCatalog(directories); }
      }).catch((err) => { if (active) onError(err); });
    if (user.role === "transport") {
      api<Booking[]>(`/schedule?${filter}`).then((rows) => { if (active) setBookings(rows); })
        .catch((err) => { if (active) onError(err); });
    }
    return () => { active = false; };
  }, [filter, revision, user.role]);

  useEffect(() => {
    if (typeof selected !== "number") return;
    let active = true;
    api<RequestDetails>(`/requests/${selected}`).then((value) => { if (active) setDetail(value); })
      .catch((err) => { if (active) { setDetail(null); onError(err); } });
    return () => { active = false; };
  }, [selected, revision]);

  function select(id: typeof selected) {
    if (id === selected) return;
    setDetail(null);
    setMessage("");
    setSelected(id);
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await action();
      setRevision((value) => value + 1);
      setMessage("Изменения сохранены.");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onError(err);
      else setMessage(explain(err));
    } finally {
      setBusy(false);
    }
  }

  const request = detail?.request;
  const editor = detail && request && user.role === "dispatcher" && request.created_by === user.id &&
    user.department === request.department && ["draft", "rework"].includes(request.status);
  const workflow = detail && request ? `/requests/${request.request_id}` : "";
  const currentApproval = detail?.approval.find((step) => step.cycle_no === request?.approval_cycle && step.decision !== "approved");

  return <>
    <details><summary>Уведомления ({inbox.length})</summary>
      {inbox.length ? <ul>{inbox.map((item) => <li key={item.notification_id}>{showDate(item.created_at)} — {item.message}</li>)}</ul>
        : <p>Уведомлений пока нет.</p>}
    </details>
    <h2>Реестр заявок</h2>
    <form className="filters" onSubmit={(event) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const params = new URLSearchParams();
      for (const [name, value] of values) if (value) params.set(name, String(value));
      setFilter(params.toString());
      setRevision((value) => value + 1);
    }}>
      <label>Номер, груз или контрагент<input name="q" /></label>
      <label>Статус<select name="status"><option value="">Все</option>{Object.entries(statuses).map(([id, title]) =>
        <option value={id} key={id}>{title}</option>)}</select></label>
      <label>Маршрут<input name="route" /></label>
      <label>Тип ТС<select name="vehicleType"><option value="">Все</option>{catalog?.vehicleTypes.map((name) =>
        <option key={name}>{name}</option>)}</select></label>
      <label>Подача с<input type="date" name="from" /></label><label>Подача по<input type="date" name="to" /></label>
      <label>Создана с<input type="date" name="createdFrom" /></label><label>Создана по<input type="date" name="createdTo" /></label>
      <label>Доставка с<input type="date" name="deliveredFrom" /></label><label>Доставка по<input type="date" name="deliveredTo" /></label>
      <label>Порядок<select name="sort"><option value="">По умолчанию</option><option value="pickup">Подача</option>
        <option value="created">Создание</option><option value="status">Статус</option></select></label>
      <button>Применить фильтры</button>
    </form>
    <details><summary>Скачать отчёт с текущими фильтрами</summary><ul>
      {[
        ["register", "csv", "Реестр CSV"], ["register", "xlsx", "Реестр XLSX"],
        ["punctuality", "xlsx", "Сроки XLSX"], ["punctuality", "pdf", "Сроки PDF"], ["workload", "xlsx", "Загрузка XLSX"],
      ].map(([kind, format, title]) => <li key={`${kind}-${format}`}>
        <a href={`/api/v1/reports/${kind}?format=${format}&${filter}`}>{title}</a>
      </li>)}
    </ul></details>
    {user.role === "transport" && <details>
      <summary>График занятости</summary>
      {bookings.length ? <ul>{bookings.map((item) => <li key={item.request_id}>
        <button className="link" onClick={() => select(item.request_id)}>{item.registration_number}</button>
        {" · "}{item.plate_number} · {item.full_name} · {showDate(item.planned_pickup_at)} — {showDate(item.planned_delivery_at)}
      </li>)}</ul> : <p>Нет активных назначений по текущим фильтрам.</p>}
    </details>}
    {user.role === "dispatcher" && <button onClick={() => select("new")}>Новая заявка</button>}
    {items.length > 0 ? <ul>{items.map((item) => <li key={item.id}>
      <button className="link" onClick={() => select(item.id)}>{item.number}</button> · {item.department} · {statuses[item.status]}
    </li>)}</ul> : <p>Нет доступных заявок.</p>}
    {message && <p role="status">{message}</p>}
    {(selected === "new" || editor) && catalog && <DraftForm key={selected} request={request} catalog={catalog} busy={busy}
      onSave={(payload) => run(async () => {
        const saved = await api<{ id: number }>(selected === "new" ? "/requests" : workflow, selected === "new" ? "POST" : "PUT", payload);
        if (selected === "new") select(saved.id);
      })} />}
    {request && detail && <section>
      <h2>{request.registration_number} · {statuses[request.status]}</h2>
      <p>{request.cargo_name ?? "Груз не указан"} · {request.origin_address ?? "—"} → {request.destination_address ?? "—"}</p>
      <p>Подача: {showDate(request.planned_pickup_at)} / {showDate(request.actual_pickup_at)}<br />
        Доставка: {showDate(request.planned_delivery_at)} / {showDate(request.actual_delivery_at)}</p>
      {["approved","assigned"].includes(request.status) && request.planned_pickup_at &&
        Date.now() > Date.parse(request.planned_pickup_at) + 30 * 60000 && <p role="alert">Просрочена подача транспорта.</p>}
      <a href={`/api/v1/reports/request?format=pdf&id=${request.request_id}`}>Печатная форма (PDF)</a>
      {editor && <p><button disabled={busy} onClick={() => run(() => api(`${workflow}/submit`, "POST"))}>Отправить сохранённую заявку</button></p>}
      {user.role === "approver" && request.status === "submitted" && currentApproval?.approver_id === user.id &&
        <form onSubmit={(event) => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          void run(() => api(`${workflow}/approval`, "POST", { decision: values.get("decision"), comment: values.get("comment") }));
        }}>
          <label>Решение<select name="decision"><option value="approved">Согласовать</option>
            <option value="rework">Вернуть на доработку</option><option value="rejected">Отклонить</option></select></label>
          <label>Причина возврата или отказа<input name="comment" maxLength={500} /></label>
          <button disabled={busy}>Принять решение</button>
        </form>}
      {user.role === "transport" && request.status === "approved" &&
        <Assignment key={request.request_id} url={workflow} busy={busy} run={run} revision={revision} />}
      {user.role === "transport" && ["assigned", "in_transit", "delivered"].includes(request.status) &&
        <form key={request.status} onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const status = request.status === "assigned" ? "in_transit" : request.status === "in_transit" ? "delivered" : "closed";
          void run(() => api(`${workflow}/execution`, "POST", { status, at: iso(form.get("at")) }));
        }}>
          {request.status !== "delivered" && <label>Фактическое время<input type="datetime-local" name="at" defaultValue={localInput(new Date().toISOString())} required /></label>}
          <button disabled={busy}>{request.status === "assigned" ? "Отметить подачу" : request.status === "in_transit" ? "Отметить доставку" : "Закрыть заявку"}</button>
        </form>}
      <h3>Документы</h3>
      <ul>{detail.documents.map((doc) => <li key={doc.document_id}>
        <a href={`/api/v1${workflow}/documents/${doc.document_id}`}>{doc.file_name}</a> ({doc.kind === "delivery_proof" ? "доставка" : "приложение"})
      </li>)}</ul>
      {(editor || (user.role === "transport" && request.status === "delivered")) && <form onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        void run(async () => { await api(`${workflow}/documents`, "POST", data); form.reset(); });
      }}>
        <label>{editor ? "Приложение" : "Подтверждение доставки"}<input name="file" type="file"
          accept={editor ? "application/pdf,image/jpeg,image/png" : "application/pdf,image/jpeg"} required /></label>
        <button disabled={busy}>Загрузить</button>
      </form>}
      <details><summary>Согласование и журнал изменений</summary>
        <ul>{detail.approval.map((step) => <li key={step.approval_id}>Цикл {step.cycle_no}, шаг {step.step_no}: {step.approver_name} — {decisions[step.decision]} {step.comment}</li>)}</ul>
        <ol>{detail.history.map((entry) => <li key={entry.history_id}>
          <details><summary>{showDate(entry.changed_at)} · пользователь {entry.changed_by} · {statuses[entry.new_values.status]}</summary>
            <p>{entry.new_values.cargo_name ?? "Без названия"} · {entry.new_values.origin_address ?? "—"} → {entry.new_values.destination_address ?? "—"}</p>
          </details>
        </li>)}</ol>
      </details>
    </section>}
  </>;
}

function DraftForm({ request, catalog, busy, onSave }: {
  request?: RequestRecord; catalog: Catalog; busy: boolean; onSave: (data: object) => void;
}) {
  const names = (kind: string) => catalog.entries.filter((item) => item.kind === kind && item.active).map((item) => item.name);
  const field = (label: string, name: string, value: string | null | undefined, options: string[]) =>
    <label>{label}<select name={name} defaultValue={value ?? ""}><option value="">Не выбрано</option>
      {[...new Set(value ? [value, ...options] : options)].map((item) => <option key={item}>{item}</option>)}</select></label>;
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? "").trim() || null;
    const number = (key: string) => text(key) ? Number(text(key)) : null;
    onSave({ cargo: text("cargo"), cargoType: text("cargoType"), origin: text("origin"), destination: text("destination"),
      counterparty: text("counterparty"), vehicleType: text("vehicleType"), conditions: text("conditions"),
      weight: number("weight"), volume: number("volume"), pickup: iso(form.get("pickup")), delivery: iso(form.get("delivery")) });
  }
  return <form onSubmit={save} className="filters">
    <h3>{request ? "Редактирование заявки" : "Новая заявка"}</h3>
    <label>Груз<input name="cargo" maxLength={250} defaultValue={request?.cargo_name ?? ""} /></label>
    {field("Вид груза", "cargoType", request?.cargo_type, names("cargo"))}
    {field("Откуда", "origin", request?.origin_address, names("address"))}
    {field("Куда", "destination", request?.destination_address, names("address"))}
    {field("Контрагент", "counterparty", request?.counterparty_name, names("counterparty"))}
    {field("Тип ТС", "vehicleType", request?.required_vehicle_type, catalog.vehicleTypes)}
    <label>Масса, кг<input name="weight" type="number" step=".001" min=".001" defaultValue={request?.weight_kg ?? ""} /></label>
    <label>Объём, м³<input name="volume" type="number" step=".001" min=".001" defaultValue={request?.volume_m3 ?? ""} /></label>
    <label>Плановая подача<input name="pickup" type="datetime-local" defaultValue={localInput(request?.planned_pickup_at)} /></label>
    <label>Плановая доставка<input name="delivery" type="datetime-local" defaultValue={localInput(request?.planned_delivery_at)} /></label>
    <label>Особые условия<input name="conditions" maxLength={500} defaultValue={request?.special_conditions ?? ""} /></label>
    <button disabled={busy}>Сохранить</button>
  </form>;
}

type Availability = { vehicles: { id: number; name: string; category: string }[];
  drivers: { id: number; name: string; categories: string[] | null }[] };

function Assignment({ url, busy, revision, run }: {
  url: string; busy: boolean; revision: number; run: (action: () => Promise<void>) => Promise<void>;
}) {
  const [choices, setChoices] = useState<Availability>();
  const [vehicle, setVehicle] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    api<Availability>(`${url}/availability`).then((values) => { if (active) setChoices(values); })
      .catch((err) => { if (active) setError(explain(err)); });
    return () => { active = false; };
  }, [url, revision]);
  const category = choices?.vehicles.find(({ id }) => String(id) === vehicle)?.category;
  const drivers = choices?.drivers.filter((driver) => category && driver.categories?.includes(category));
  return <form onSubmit={(event) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void run(() => api(`${url}/assign`, "POST", { vehicleId: Number(vehicle), driverId: Number(values.get("driver")) }));
  }}>
    <h3>Назначить свободные ресурсы</h3>
    {error && <p role="alert">{error}</p>}
    <label>Транспорт<select value={vehicle} onChange={(event) => setVehicle(event.target.value)} required>
      <option value="">Выберите ТС</option>{choices?.vehicles.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label>
    <label>Водитель<select key={vehicle} name="driver" required>
      <option value="">Выберите водителя</option>{drivers?.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label>
    <button disabled={busy || !drivers?.length}>Назначить</button>
  </form>;
}
