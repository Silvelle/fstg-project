import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError } from "./api";
import { explain } from "./Workflow";
import type { Catalog } from "./Workflow";

type Directory = "address" | "cargo" | "counterparty" | "vehicles" | "drivers";
const headings: Record<Directory, string> = {
  address: "Адреса", cargo: "Виды грузов", counterparty: "Контрагенты", vehicles: "Транспорт", drivers: "Водители",
};
const licenseCategories = ["A", "A1", "B", "B1", "BE", "C", "C1", "CE", "C1E", "D", "D1", "DE", "D1E", "M", "Tm", "Tb"];

function VehicleTypePicker({ types, initial }: { types: string[]; initial?: string }) {
  const [type, setType] = useState(initial ?? types[0] ?? "");
  return <>
    <label>Тип транспорта<select name={type ? "type" : undefined} value={type} onChange={(event) => setType(event.target.value)}>
      {types.map((item) => <option key={item}>{item}</option>)}
      <option value="">Добавить новый тип…</option>
    </select></label>
    {!type && <label>Название нового типа<input name="type" maxLength={120} required /></label>}
  </>;
}

export function Directories({ onError }: { onError: (err: unknown) => void }) {
  const [values, setValues] = useState<Catalog>();
  const [kind, setKind] = useState<Directory>("address");
  const [selected, setSelected] = useState("");
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setLoadError("");
    api<Catalog>("/catalog").then((catalog) => { if (active) setValues(catalog); })
      .catch((err) => {
        if (!active) return;
        if (err instanceof ApiError && (err.status === 401 || err.code === "password_change_required")) onError(err);
        else setLoadError(explain(err));
      });
    return () => { active = false; };
  }, [revision]);
  const vehicle = kind === "vehicles" ? values?.vehicles.find((item) => item.plate_number === selected) : undefined;
  const driver = kind === "drivers" ? values?.drivers.find((item) => item.license_number === selected) : undefined;
  const entry = values?.entries.find((item) => item.kind === kind && item.name === selected);
  const items = (kind === "vehicles" ? values?.vehicles.map((item) => ({
    key: item.plate_number, title: `${item.vehicle_type} · ${item.plate_number}`, active: item.is_active,
  })) : kind === "drivers" ? values?.drivers.map((item) => ({
    key: item.license_number, title: `${item.full_name} · ${item.license_number}`, active: item.is_active,
  })) : values?.entries.filter((item) => item.kind === kind).map((item) => ({
    key: item.name, title: item.name, active: item.active,
  }))) ?? [];
  const categories = kind === "drivers" || kind === "vehicles"
    ? [...new Set([...licenseCategories, ...(values?.vehicles.map((item) => item.required_category) ?? []),
      ...(values?.drivers.flatMap((item) => item.categories) ?? [])])] : [];
  const types = kind === "vehicles" ? [...new Set(values?.vehicles.map((item) => item.vehicle_type))].sort((a, b) => a.localeCompare(b, "ru")) : [];

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name) ?? "").trim();
    const name = field("key");
    if (!name || name === "." || name === "..") {
      setMessage("Укажите название или номер записи."); return;
    }
    if (adding && items.some((item) => item.key === name)) {
      setMessage("Такая запись уже есть. Выберите её в списке, чтобы изменить."); return;
    }
    if (kind === "drivers" && (!field("name") || !form.has("category"))) {
      setMessage("Укажите ФИО и отметьте хотя бы одну категорию прав."); return;
    }
    if (kind === "drivers" && form.getAll("category").length > 20) {
      setMessage("Можно отметить не более 20 категорий прав."); return;
    }
    if (kind === "vehicles" && !field("type")) {
      setMessage("Выберите или укажите тип транспорта."); return;
    }
    const key = encodeURIComponent(name);
    const active = form.has("active");
    setBusy(true);
    setMessage("");
    try {
      if (kind === "vehicles") {
        await api(`/admin/fleet/${kind}/${key}`, "PUT", { vehicleType: field("type"), category: field("category"),
          weight: Number(field("weight")), volume: Number(field("volume")), active });
      } else if (kind === "drivers") {
        await api(`/admin/fleet/${kind}/${key}`, "PUT", { name: field("name"), phone: field("phone"),
          categories: form.getAll("category"), active });
      } else {
        await api(`/admin/catalog/${kind}/${key}`, "PUT", { active });
      }
      setValues(await api<Catalog>("/catalog"));
      setSelected(name);
      setAdding(false);
      setMessage("Запись сохранена.");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onError(err);
      else setMessage(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return <section>
    <h2>Справочники</h2>
    <p>Выберите существующую запись для изменения или добавьте новую. Архивные записи недоступны для новых заявок.</p>
    {loadError && <p role="alert">{loadError} <button type="button" onClick={() => setRevision((value) => value + 1)}>Повторить</button></p>}
    <div className="filters">
      <label>Справочник<select value={kind} disabled={busy} onChange={(event) => {
        setKind(event.target.value as Directory); setSelected(""); setAdding(false); setMessage("");
      }}>{Object.entries(headings).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label>
      <label>Запись<select value={selected} disabled={busy || !items.length} onChange={(event) => {
        setSelected(event.target.value); setAdding(false); setMessage("");
      }}><option value="">{loadError ? "Список недоступен" : !values ? "Загрузка…" : items.length ? "Выберите запись" : "Нет записей"}</option>
        {items.map((item) => <option key={item.key} value={item.key}>{item.title}{item.active ? "" : " (в архиве)"}</option>)}</select></label>
      <button type="button" disabled={busy || !values || adding} onClick={() => {
        setSelected(""); setAdding(true); setMessage("");
      }}>Добавить запись</button>
    </div>
    {(adding || selected) && <form key={`${kind}-${selected}`} onSubmit={save}>
      <h3>{adding ? "Новая запись" : "Редактирование записи"}</h3>
      <fieldset disabled={busy} className="filters"><legend>{headings[kind]}</legend>
        <label>{kind === "vehicles" ? "Госномер" : kind === "drivers" ? "Номер водительского удостоверения" : "Наименование"}
          <input name="key" required maxLength={kind === "vehicles" ? 20 : kind === "drivers" ? 30 : kind === "cargo" ? 120 : 250}
            defaultValue={selected} readOnly={!adding} /></label>
        {kind === "vehicles" && <>
          <VehicleTypePicker types={types} initial={vehicle?.vehicle_type} />
          <label>Требуемая категория прав<select name="category" defaultValue={vehicle?.required_category ?? ""} required>
            <option value="">Выберите категорию</option>{categories.map((category) => <option key={category}>{category}</option>)}
          </select></label>
          <label>Грузоподъёмность, кг<input name="weight" type="number" step=".001" min=".001" max="999999999.999" defaultValue={vehicle?.capacity_kg} required /></label>
          <label>Вместимость, м³<input name="volume" type="number" step=".001" min=".001" max="999999999.999" defaultValue={vehicle?.capacity_m3} required /></label>
        </>}
        {kind === "drivers" && <>
          <label>ФИО водителя<input name="name" maxLength={250} defaultValue={driver?.full_name} required /></label>
          <label>Телефон<input name="phone" type="tel" maxLength={30} defaultValue={driver?.phone ?? ""} /></label>
          <fieldset><legend>Категории прав</legend>
            {categories.map((category) => <label key={category} className="checkbox"><input type="checkbox" name="category"
              value={category} defaultChecked={driver?.categories.includes(category)} /> {category}</label>)}
          </fieldset>
        </>}
        <label className="checkbox"><input type="checkbox" name="active" defaultChecked={entry?.active ?? vehicle?.is_active ?? driver?.is_active ?? true} /> Доступна для выбора</label>
      </fieldset>
      <button disabled={busy}>{busy ? "Сохранение…" : "Сохранить запись"}</button>
      <button type="button" disabled={busy} onClick={() => { setSelected(""); setAdding(false); setMessage(""); }}>Отмена</button>
    </form>}
    {message && <p role="status">{message}</p>}
  </section>;
}
