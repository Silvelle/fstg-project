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
  request: RequestRecord & { creator_name: string; plate_number: string | null; driver_name: string | null };
  approval: Step[];
  history: { history_id: number; changed_at: string; changed_by_name: string; new_values: RequestRecord }[];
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
  forbidden: "Для вашей роли это действие недоступно.",
  invalid_draft_fields: "Проверьте длину полей, массу и объём груза.",
  invalid_vehicle: "Укажите тип транспорта, категорию прав, грузоподъёмность и вместимость.",
  invalid_driver: "Укажите имя водителя и категории прав.",
  invalid_catalog_entry: "Проверьте название записи справочника.",
  "Vehicle is not suitable": "Этот транспорт больше не подходит для заявки.",
  "Driver category is not suitable": "У водителя нет нужной категории прав.",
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
  if (err instanceof ApiError) return messages[err.detail ?? ""] ?? messages[err.code] ??
    (err.status >= 500 ? "Сервер не ответил. Попробуйте ещё раз." : "Не удалось выполнить действие. Проверьте данные и повторите.");
  return "Не удалось связаться с сервером. Проверьте подключение и повторите.";
}
const showDate = (value: string | null) => value ? new Date(value).toLocaleString("ru-RU") : "—";
const localInput = (value?: string | null, seconds = false) => {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, seconds ? 19 : 16);
};
const iso = (value: FormDataEntryValue | null) => value ? new Date(String(value)).toISOString() : null;

function submissionHint(request: RequestRecord, catalog: Catalog) {
  const required = [[request.cargo_name, "наименование груза"], [request.cargo_type, "вид груза"],
    [request.origin_address, "адрес подачи"], [request.destination_address, "адрес доставки"],
    [request.counterparty_name, "контрагент"], [request.required_vehicle_type, "тип транспорта"],
    [request.weight_kg, "масса"], [request.volume_m3, "объём"], [request.planned_pickup_at, "время подачи"],
    [request.planned_delivery_at, "время доставки"]];
  const missing = required.filter(([value]) => !value).map(([, label]) => label);
  if (missing.length) return `Для отправки заполните: ${missing.join(", ")}.`;
  const active = (kind: string, name: string | null) => catalog.entries.some((item) => item.active && item.kind === kind && item.name === name);
  if (!active("address", request.origin_address) || !active("address", request.destination_address) ||
      !active("cargo", request.cargo_type) || !active("counterparty", request.counterparty_name) ||
      !catalog.vehicleTypes.includes(request.required_vehicle_type!)) {
    return "Некоторые записи больше не действуют. Выберите актуальные значения в справочниках.";
  }
  const pickup = Date.parse(request.planned_pickup_at!);
  const now = Date.now();
  const moscowDay = (time: number) => Math.floor((time + 3 * 3600000) / 86400000);
  return pickup < now || moscowDay(pickup) > moscowDay(now) + 90
    ? "Перед отправкой выберите будущую дату подачи в пределах 90 дней." : "";
}

export function Register({ user, onError }: { user: User; onError: (err: unknown) => void }) {
  const [items, setItems] = useState<Summary[] | null>(null);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<number | "new" | null>(null);
  const [detail, setDetail] = useState<RequestDetails | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [listError, setListError] = useState("");

  useEffect(() => {
    let active = true;
    setItems(null);
    setListError("");
    Promise.all([api<Summary[]>(`/requests?${filter}`), user.role === "transport"
      ? api<Booking[]>(`/schedule?${filter}`) : Promise.resolve([])])
      .then(([requests, schedule]) => { if (active) { setItems(requests); setBookings(schedule); } })
      .catch((err) => { if (active) { setListError(explain(err)); onError(err); } });
    return () => { active = false; };
  }, [filter, revision, user.role]);

  useEffect(() => {
    let active = true;
    api<Catalog>("/catalog").then((value) => { if (active) setCatalog(value); }).catch((err) => { if (active) onError(err); });
    api<InboxItem[]>("/inbox").then((value) => { if (active) setInbox(value); }).catch((err) => { if (active) onError(err); });
    return () => { active = false; };
  }, [revision, user.id]);

  useEffect(() => {
    if (typeof selected !== "number") return;
    let active = true;
    api<RequestDetails>(`/requests/${selected}`).then((value) => { if (active) setDetail(value); })
      .catch((err) => { if (active) { setDetailError(explain(err)); if (err instanceof ApiError && err.status === 401) onError(err); } });
    return () => { active = false; };
  }, [selected, revision]);

  function select(id: typeof selected) {
    if (id === selected) return;
    setDetail(null);
    setDetailError("");
    setEditing(false);
    setMessage("");
    setSelected(id);
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await action();
      setDetail(null);
      setDetailError("");
      setEditing(false);
      setRevision((value) => value + 1);
      setMessage("Изменения сохранены.");
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.code === "password_change_required" || err.code === "invalid_origin")) onError(err);
      else {
        setMessage(explain(err));
        if (err instanceof ApiError && (err.status === 409 || err.code === "request_not_available")) {
          setDetail(null);
          setRevision((value) => value + 1);
        }
      }
    } finally {
      setBusy(false);
    }
  }

  const request = detail?.request;
  const editor = detail && request && user.role === "dispatcher" && request.created_by === user.id &&
    user.department === request.department && ["draft", "rework"].includes(request.status);
  const workflow = detail && request ? `/requests/${request.request_id}` : "";
  const currentApproval = detail?.approval.find((step) => step.cycle_no === request?.approval_cycle && step.decision !== "approved");
  const hint = editor && catalog ? submissionHint(request, catalog) : "";
  const canApprove = user.role === "approver" && request?.status === "submitted" && user.department === request.department &&
    currentApproval?.decision === "pending" && currentApproval.approver_id === user.id;
  const hasProof = detail?.documents.some((doc) => doc.kind === "delivery_proof");

  return <>
    <section hidden={selected !== null}>
    <header><h2>Реестр заявок</h2>
      <button onClick={() => setRevision((value) => value + 1)} disabled={items === null && !listError}>Обновить реестр</button>
      {user.role === "dispatcher" && <button onClick={() => select("new")} disabled={!catalog}>Новая заявка</button>}
    </header>
    <p>{user.role === "transport" ? "Согласованные заявки и перевозки в работе." : user.role === "admin"
      ? "Заявки всех подразделений." : `Заявки подразделения «${user.department}».`}</p>
    <details><summary>{filter ? "Поиск и фильтры · применены" : "Поиск и фильтры"}</summary>
    <form className="filters" onReset={() => { setMessage(""); setFilter(""); }} onSubmit={(event) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const params = new URLSearchParams();
      for (const [from, to] of [["from", "to"], ["createdFrom", "createdTo"], ["deliveredFrom", "deliveredTo"]]) {
        if (values.get(from) && values.get(to) && String(values.get(from)) > String(values.get(to))) {
          setMessage("В фильтре дата «по» не может быть раньше даты «с»."); return;
        }
      }
      setMessage("");
      for (const [name, value] of values) if (value) params.set(name, String(value));
      setFilter(params.toString());
    }}>
      <label>Номер заявки, груз или контрагент<input name="q" type="search" maxLength={250} /></label>
      <label>Статус<select name="status"><option value="">Любой статус</option>{Object.entries(statuses)
        .filter(([id]) => user.role !== "transport" || ["approved", "assigned", "in_transit", "delivered", "closed"].includes(id))
        .map(([id, title]) => <option value={id} key={id}>{title}</option>)}</select></label>
      <label>Адрес подачи или доставки<select name="route"><option value="">Все адреса</option>
        {catalog?.entries.filter((item) => item.kind === "address").map((item) => <option key={item.name}>{item.name}</option>)}
      </select></label>
      <label>Тип транспорта<select name="vehicleType"><option value="">Все типы</option>{catalog?.vehicleTypes.map((name) =>
        <option key={name}>{name}</option>)}</select></label>
      <label>Подача с<input type="date" name="from" /></label><label>Подача по<input type="date" name="to" /></label>
      <label>Создана с<input type="date" name="createdFrom" /></label><label>Создана по<input type="date" name="createdTo" /></label>
      <label>Доставка с<input type="date" name="deliveredFrom" /></label><label>Доставка по<input type="date" name="deliveredTo" /></label>
      <label>Порядок<select name="sort"><option value="">По умолчанию</option><option value="pickup">Подача</option>
        <option value="created">Создание</option><option value="status">Статус</option></select></label>
      <button>Применить фильтры</button><button type="reset">Сбросить фильтры</button>
    </form></details>
    {listError ? <p role="alert">{listError} <button onClick={() => setRevision((value) => value + 1)}>Повторить</button></p> :
      items === null ? <p role="status">Загружаем реестр…</p> : items.length ? <table>
      <caption>Выберите номер, чтобы открыть карточку заявки</caption>
      <thead><tr><th scope="col">Номер</th><th scope="col">Подразделение</th><th scope="col">Статус</th></tr></thead>
      <tbody>{items.map((item) => <tr key={item.id}><th scope="row"><button className="link" onClick={() => select(item.id)}>{item.number}</button></th>
        <td>{item.department}</td><td>{statuses[item.status]}</td></tr>)}</tbody>
    </table> : <p>{filter ? "По выбранным условиям заявок нет. Измените или сбросьте фильтры." : "Доступных заявок пока нет."}</p>}
    <details><summary>Уведомления ({inbox.length})</summary>
      {inbox.length ? <ul>{inbox.map((item) => <li key={item.notification_id}>{showDate(item.created_at)} — {
        item.message.replace(/: (approved|rejected|rework)(?=:|$)/, (_, key: string) => `: ${statuses[key]}`)}</li>)}</ul>
        : <p>Уведомлений пока нет.</p>}
    </details>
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
    </section>
    {selected !== null && <button disabled={busy} onClick={() => select(null)}>К реестру заявок</button>}
    {detail && !editing && <button disabled={busy} onClick={() => {
      setDetail(null); setDetailError(""); setMessage(""); setRevision((value) => value + 1);
    }}>Обновить заявку</button>}
    {typeof selected === "number" && !detail && (detailError
      ? <p role="alert">{detailError} <button onClick={() => { setDetailError(""); setRevision((value) => value + 1); }}>Повторить</button></p>
      : <p role="status">Загружаем заявку…</p>)}
    {message && <p role="status">{message}</p>}
    {((selected === "new" && user.role === "dispatcher") || (editor && editing)) && catalog && <DraftForm key={selected} request={request} catalog={catalog} busy={busy}
      onSave={(payload) => run(async () => {
        const saved = await api<{ id: number }>(selected === "new" ? "/requests" : workflow, selected === "new" ? "POST" : "PUT", payload);
        if (selected === "new") select(saved.id);
      })} />}
    {editor && editing && <button disabled={busy} onClick={() => { setEditing(false); setMessage(""); }}>Отменить редактирование</button>}
    {request && detail && !(editor && editing) && <section>
      <h2>{request.registration_number} · {statuses[request.status]}</h2>
      <dl>
        <dt>Маршрут</dt><dd>{request.origin_address ?? "Не указан"} → {request.destination_address ?? "Не указан"}</dd>
        <dt>Груз</dt><dd>{request.cargo_name ?? "Не указан"}{request.cargo_type && ` · ${request.cargo_type}`}</dd>
        <dt>Масса и объём</dt><dd>{request.weight_kg ?? "—"} кг · {request.volume_m3 ?? "—"} м³</dd>
        <dt>Контрагент</dt><dd>{request.counterparty_name ?? "Не указан"}</dd>
        <dt>Транспорт</dt><dd>{request.required_vehicle_type ?? "Не указан"}{request.plate_number && ` · ${request.plate_number}`}</dd>
        {request.driver_name && <><dt>Водитель</dt><dd>{request.driver_name}</dd></>}
        <dt>Плановая подача и доставка</dt><dd>{showDate(request.planned_pickup_at)} — {showDate(request.planned_delivery_at)}</dd>
        {request.actual_pickup_at && <><dt>Фактическая подача</dt><dd>{showDate(request.actual_pickup_at)}</dd></>}
        {request.actual_delivery_at && <><dt>Фактическая доставка</dt><dd>{showDate(request.actual_delivery_at)}</dd></>}
        {request.special_conditions && <><dt>Особые условия</dt><dd>{request.special_conditions}</dd></>}
        <dt>Автор заявки</dt><dd>{request.creator_name} · {request.department}</dd>
      </dl>
      {["approved","assigned"].includes(request.status) && request.planned_pickup_at &&
        Date.now() > Date.parse(request.planned_pickup_at) + 30 * 60000 && <p role="alert">Просрочена подача транспорта.</p>}
      <a href={`/api/v1/reports/request?format=pdf&id=${request.request_id}`}>Печатная форма (PDF)</a>
      {editor && <>
        <h3>Подготовка заявки</h3>
        {hint && <p>{hint}</p>}
        <button disabled={busy || !catalog} onClick={() => { setEditing(true); setMessage(""); }}>Редактировать заявку</button>
        <button disabled={busy || !catalog || Boolean(hint)} onClick={() => {
          if (!catalog) return;
          const reason = submissionHint(request, catalog);
          if (reason) setMessage(reason);
          else void run(() => api(`${workflow}/submit`, "POST"));
        }}>Отправить на согласование</button>
      </>}
      {canApprove && <ApprovalForm busy={busy} onDecision={(decision, comment) =>
        run(() => api(`${workflow}/approval`, "POST", { decision, comment }))} />}
      {request.status === "submitted" && !canApprove && currentApproval && <p>Ожидает решения: {currentApproval.approver_name}.</p>}
      {user.role === "transport" && request.status === "approved" &&
        <Assignment key={request.request_id} url={workflow} busy={busy} run={run} onError={onError} />}
      {user.role === "transport" && ["assigned", "in_transit", "delivered"].includes(request.status) &&
        <form key={request.status} onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const status = request.status === "assigned" ? "in_transit" : request.status === "in_transit" ? "delivered" : "closed";
          void run(() => api(`${workflow}/execution`, "POST", { status, at: iso(form.get("at")) }));
        }}>
          {request.status !== "delivered" && <label>{request.status === "assigned" ? "Фактическая подача" : "Фактическая доставка"}
            <input type="datetime-local" name="at" step="1" defaultValue={localInput(new Date().toISOString(), true)}
              min={request.status === "in_transit" ? localInput(request.actual_pickup_at, true) : undefined} required /></label>}
          {request.status === "delivered" && !hasProof && <p>Чтобы закрыть заявку, загрузите подтверждение доставки в раздел «Документы».</p>}
          <button disabled={busy || (request.status === "delivered" && !hasProof)}>{request.status === "assigned" ? "Отметить подачу" : request.status === "in_transit" ? "Отметить доставку" : "Закрыть заявку"}</button>
        </form>}
      <h3>Документы</h3>
      {!detail.documents.length && <p>Документов пока нет.</p>}
      <ul>{detail.documents.map((doc) => <li key={doc.document_id}>
        <a href={`/api/v1${workflow}/documents/${doc.document_id}`}>{doc.file_name}</a> ({doc.kind === "delivery_proof" ? "доставка" : "приложение"})
      </li>)}</ul>
      {(editor || (user.role === "transport" && request.status === "delivered")) && <form onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const file = data.get("file");
        if (!(file instanceof File) || !file.size || file.size > 10 * 1024 * 1024) { setMessage(messages.invalid_attachment); return; }
        if (file.type && !(editor ? ["application/pdf", "image/jpeg", "image/png"] : ["application/pdf", "image/jpeg"]).includes(file.type)) {
          setMessage(messages.invalid_attachment_type); return;
        }
        void run(async () => { await api(`${workflow}/documents`, "POST", data); form.reset(); });
      }}>
        <label>{editor ? "Приложение (PDF, JPEG или PNG, до 10 МиБ)" : "Подтверждение доставки (PDF или JPEG, до 10 МиБ)"}<input name="file" type="file"
          accept={editor ? "application/pdf,image/jpeg,image/png" : "application/pdf,image/jpeg"} required /></label>
        <button disabled={busy}>Загрузить</button>
      </form>}
      <details><summary>Согласование и журнал изменений</summary>
        <ul>{detail.approval.map((step) => <li key={step.approval_id}>Цикл {step.cycle_no}, шаг {step.step_no}: {step.approver_name} — {decisions[step.decision]} {step.comment}</li>)}</ul>
        <ol>{detail.history.map((entry) => <li key={entry.history_id}>
          <details><summary>{showDate(entry.changed_at)} · {entry.changed_by_name} · {statuses[entry.new_values.status]}</summary>
            <p>{entry.new_values.cargo_name ?? "Без названия"} · {entry.new_values.origin_address ?? "—"} → {entry.new_values.destination_address ?? "—"}</p>
          </details>
        </li>)}</ol>
      </details>
    </section>}
  </>;
}

function ApprovalForm({ busy, onDecision }: { busy: boolean; onDecision: (decision: string, comment: string) => void }) {
  const [decision, setDecision] = useState("approved");
  const [comment, setComment] = useState("");
  const needsReason = decision !== "approved";
  return <form onSubmit={(event) => { event.preventDefault(); onDecision(decision, comment.trim()); }}>
    <h3>Ваше решение</h3>
    <label>Решение<select value={decision} onChange={(event) => setDecision(event.target.value)} disabled={busy}>
      <option value="approved">Согласовать</option><option value="rework">Вернуть на доработку</option><option value="rejected">Отклонить</option>
    </select></label>
    <label>{needsReason ? "Причина (от 10 символов)" : "Комментарий (необязательно)"}<textarea value={comment}
      onChange={(event) => setComment(event.target.value)} required={needsReason} maxLength={500} disabled={busy} /></label>
    <button disabled={busy || (needsReason && [...comment.trim()].length < 10)}>Подтвердить решение</button>
  </form>;
}

function DraftForm({ request, catalog, busy, onSave }: {
  request?: RequestRecord; catalog: Catalog; busy: boolean; onSave: (data: object) => void;
}) {
  const [error, setError] = useState("");
  const names = (kind: string) => catalog.entries.filter((item) => item.kind === kind && item.active).map((item) => item.name);
  const field = (label: string, name: string, value: string | null | undefined, options: string[]) =>
    <label>{label}<select name={name} defaultValue={value ?? ""}><option value="">Не выбрано</option>
      {value && !options.includes(value) && <option value={value}>{value} (в архиве)</option>}
      {options.map((item) => <option key={item}>{item}</option>)}</select></label>;
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (key: string) => String(form.get(key) ?? "").trim() || null;
    const origin = text("origin"), destination = text("destination");
    const pickup = iso(form.get("pickup")), delivery = iso(form.get("delivery"));
    if (origin && origin === destination) {
      setError("Выберите разные адреса подачи и доставки."); return;
    }
    if (pickup && delivery && Date.parse(pickup) >= Date.parse(delivery)) {
      setError("Плановая доставка должна быть позже подачи."); return;
    }
    setError("");
    onSave({ cargo: text("cargo"), cargoType: text("cargoType"), origin, destination,
      counterparty: text("counterparty"), vehicleType: text("vehicleType"), conditions: text("conditions"),
      weight: form.get("weight") ? Number(form.get("weight")) : null, volume: form.get("volume") ? Number(form.get("volume")) : null,
      pickup, delivery });
  }
  return <form onSubmit={save}>
    <h2>{request ? `Редактирование ${request.registration_number}` : "Новая заявка"}</h2>
    <p>Черновик можно сохранить незаполненным. Для согласования понадобятся все поля, кроме особых условий.</p>
    <fieldset className="filters" disabled={busy}><legend>Груз и маршрут</legend>
    <label>Наименование груза<input name="cargo" maxLength={250} defaultValue={request?.cargo_name ?? ""} /></label>
    {field("Вид груза", "cargoType", request?.cargo_type, names("cargo"))}
    {field("Адрес подачи", "origin", request?.origin_address, names("address"))}
    {field("Адрес доставки", "destination", request?.destination_address, names("address"))}
    {field("Контрагент", "counterparty", request?.counterparty_name, names("counterparty"))}
    {field("Тип транспорта", "vehicleType", request?.required_vehicle_type, catalog.vehicleTypes)}
    <label>Масса, кг<input name="weight" type="number" step=".001" min=".001" max="999999999.999" defaultValue={request?.weight_kg ?? ""} /></label>
    <label>Объём, м³<input name="volume" type="number" step=".001" min=".001" max="999999999.999" defaultValue={request?.volume_m3 ?? ""} /></label>
    <label>Плановая подача<input name="pickup" type="datetime-local" defaultValue={localInput(request?.planned_pickup_at)} /></label>
    <label>Плановая доставка<input name="delivery" type="datetime-local" defaultValue={localInput(request?.planned_delivery_at)} /></label>
    <label>Особые условия<input name="conditions" maxLength={500} defaultValue={request?.special_conditions ?? ""} /></label>
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <button disabled={busy}>{busy ? "Сохранение…" : "Сохранить черновик"}</button>
  </form>;
}

type Availability = { vehicles: { id: number; name: string; category: string }[];
  drivers: { id: number; name: string; categories: string[] | null }[] };

function Assignment({ url, busy, onError, run }: {
  url: string; busy: boolean; onError: (err: unknown) => void; run: (action: () => Promise<void>) => Promise<void>;
}) {
  const [choices, setChoices] = useState<Availability>();
  const [vehicle, setVehicle] = useState("");
  const [driver, setDriver] = useState("");
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setChoices(undefined);
    setError("");
    setVehicle("");
    setDriver("");
    api<Availability>(`${url}/availability`).then((values) => { if (active) setChoices(values); })
      .catch((err) => { if (active) { setError(explain(err)); if (err instanceof ApiError && err.status === 401) onError(err); } });
    return () => { active = false; };
  }, [url, revision]);
  const category = choices?.vehicles.find(({ id }) => String(id) === vehicle)?.category;
  const drivers = choices?.drivers.filter((driver) => category && driver.categories?.includes(category));
  return <form onSubmit={(event) => {
    event.preventDefault();
    if (drivers?.some((item) => String(item.id) === driver)) {
      void run(() => api(`${url}/assign`, "POST", { vehicleId: Number(vehicle), driverId: Number(driver) }));
    }
  }}>
    <h3>Назначить транспорт и водителя</h3>
    {error ? <p role="alert">{error}</p> : !choices ? <p role="status">Ищем свободные ресурсы…</p> :
      !choices.vehicles.length ? <p>Нет свободного транспорта нужного типа и вместимости.</p> :
      category && !drivers?.length && <p>Нет свободных водителей с категорией {category}. Выберите другой транспорт.</p>}
    <label>Транспорт<select value={vehicle} disabled={busy || !choices?.vehicles.length}
      onChange={(event) => { setVehicle(event.target.value); setDriver(""); }} required>
      <option value="">Выберите госномер</option>{choices?.vehicles.map((item) => <option value={item.id} key={item.id}>{item.name} · категория {item.category}</option>)}
    </select></label>
    <label>Водитель<select value={driver} onChange={(event) => setDriver(event.target.value)} disabled={busy || !drivers?.length} required>
      <option value="">Выберите водителя</option>{drivers?.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label>
    <button disabled={busy || !driver}>Назначить</button>
    <button type="button" disabled={busy || (!choices && !error)} onClick={() => setRevision((value) => value + 1)}>Обновить список</button>
  </form>;
}
