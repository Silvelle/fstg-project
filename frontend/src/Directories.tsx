import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { api, ApiError } from "./api";
import { explain } from "./Workflow";
import type { Catalog } from "./Workflow";

type Directory = "address" | "cargo" | "counterparty" | "vehicles" | "drivers";
const headings: Record<Directory, string> = {
  address: "Адреса", cargo: "Виды грузов", counterparty: "Контрагенты", vehicles: "Транспорт", drivers: "Водители",
};

export function Directories({ onError }: { onError: (err: unknown) => void }) {
  const [values, setValues] = useState<Catalog>();
  const [kind, setKind] = useState<Directory>("address");
  const [selected, setSelected] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => { api<Catalog>("/catalog").then(setValues).catch(onError); }, []);
  const vehicle = values?.vehicles.find((item) => item.plate_number === selected);
  const driver = values?.drivers.find((item) => item.license_number === selected);
  const entry = values?.entries.find((item) => item.kind === kind && item.name === selected);
  const items = kind === "vehicles" ? values?.vehicles.map((item) => item.plate_number)
    : kind === "drivers" ? values?.drivers.map((item) => item.license_number)
    : values?.entries.filter((item) => item.kind === kind).map((item) => item.name);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name) ?? "").trim();
    const key = encodeURIComponent(field("key"));
    const active = form.has("active");
    setBusy(true);
    setMessage("");
    try {
      if (kind === "vehicles") {
        await api(`/admin/fleet/${kind}/${key}`, "PUT", { vehicleType: field("type"), category: field("category"),
          weight: Number(field("weight")), volume: Number(field("volume")), active });
      } else if (kind === "drivers") {
        await api(`/admin/fleet/${kind}/${key}`, "PUT", { name: field("name"), phone: field("phone"),
          categories: field("categories").split(",").map((item) => item.trim()).filter(Boolean), active });
      } else {
        await api(`/admin/catalog/${kind}/${key}`, "PUT", { active });
      }
      setValues(await api<Catalog>("/catalog"));
      setSelected(field("key"));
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
    <label>Справочник<select value={kind} disabled={busy} onChange={(event) => {
      setKind(event.target.value as Directory); setSelected(""); setMessage("");
    }}>{Object.entries(headings).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label>
    <label>Запись<select value={selected} disabled={busy} onChange={(event) => {
      setSelected(event.target.value); setMessage("");
    }}><option value="">Добавить запись</option>{items?.map((name) => <option key={name}>{name}</option>)}</select></label>
    <form key={`${kind}-${selected}`} onSubmit={save} className="filters">
      <label>{kind === "vehicles" ? "Госномер" : kind === "drivers" ? "Номер удостоверения" : "Наименование"}
        <input name="key" required defaultValue={selected} readOnly={Boolean(selected)} /></label>
      {kind === "vehicles" && <>
        <label>Тип ТС<input name="type" defaultValue={vehicle?.vehicle_type} required /></label>
        <label>Категория прав<input name="category" defaultValue={vehicle?.required_category} maxLength={3} required /></label>
        <label>Масса, кг<input name="weight" type="number" step=".001" min=".001" defaultValue={vehicle?.capacity_kg} required /></label>
        <label>Объём, м³<input name="volume" type="number" step=".001" min=".001" defaultValue={vehicle?.capacity_m3} required /></label>
      </>}
      {kind === "drivers" && <>
        <label>ФИО<input name="name" defaultValue={driver?.full_name} required /></label>
        <label>Телефон<input name="phone" defaultValue={driver?.phone ?? ""} /></label>
        <label>Категории через запятую<input name="categories" defaultValue={driver?.categories.join(", ")} required /></label>
      </>}
      <label className="checkbox"><input type="checkbox" name="active" defaultChecked={entry?.active ?? vehicle?.is_active ?? driver?.is_active ?? true} /> Активна</label>
      <button disabled={busy}>Сохранить запись</button>
      {message && <span role="status">{message}</span>}
    </form>
  </section>;
}
