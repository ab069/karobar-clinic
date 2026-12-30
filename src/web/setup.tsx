import { can, formatDecimal, type Item, type Me } from "karobar-core/shared";
import {
  ActivityScreen, api, DayRange, Dialog, edited, Field, Form, ItemsScreen, Loaded, Money, readMoney, Select, SettingsScreen, StaffScreen, useDayRange, useLang, useLoad, useToast, useWhen,
} from "karobar-core/ui";
import { useState } from "react";
import { ACCESS_PAGE, type AccessRow, type Bed, type Doctor, type ItemKind, itemKinds, type PinChange, type Service } from "../shared.ts";
import { PatientNo } from "./parts.tsx";

export function ServicesScreen({ me }: { me: Me }) {
  const { t } = useLang();
  const services = useLoad<Service[]>("/services");
  const [sorting, setSorting] = useState(false);
  const unsorted = services.data?.filter((s) => s.kind === "unsorted") ?? [];
  return (
    <>
      {unsorted.length > 0 && (
        <div className="problem unsaved">
          <p>{t("Nobody has said yet what these are: {n}. Until then doctors can't order or prescribe them.", { n: unsorted.length })}</p>
          <button type="button" onClick={() => setSorting(true)}>{t("Sort them")}</button>
        </div>
      )}
      {sorting && <SortDialog ids={unsorted.map((s) => s.id)} onSorted={services.reload} onClose={() => { setSorting(false); void services.reload(); }} />}
      <ItemsScreen me={me} title={t("Services")} extras={{
        fields: (item) => {
          const now = item ? services.data?.find((s) => s.id === item.id)?.kind ?? "unsorted" : "service";
          return (
            <Select key={services.data ? "loaded" : "waiting"} label={t("What it is")} name="kind" required disabled={!services.data} defaultValue={now === "unsorted" ? "" : now}
              options={[...(now === "unsorted" ? [["", t("Choose")] as const] : []), ...itemKinds.map((k) => [k, t(k)] as const)]}
              hint={t("Doctors order tests from the lab, and pick medicines in a prescription.")} />
          );
        },
        save: async (data, body, item) => {
          const kind = data.get("kind");
          // Never guessed: a lab test saved as a medicine is one the lab never hears about.
          if (!kind) throw new Error("Still loading what each service is. Try again in a moment.");
          const was = services.data?.find((s) => s.id === item?.id)?.kind;
          await (item ? api("PATCH", `/services/${item.id}`, { ...body, ...(kind === was ? {} : { kind }) }) : api("POST", "/services", { ...body, kind }));
          await services.reload();
        },
      }} />
    </>
  );
}

/** For a list that was imported: tick many at once and say what they are. */
function SortDialog({ ids, onSorted, onClose }: { ids: string[]; onSorted: () => Promise<void>; onClose: () => void }) {
  const { t } = useLang();
  const toast = useToast();
  const items = useLoad<Item[]>("/items?all=1");
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<Error>();
  const [busy, setBusy] = useState(false);
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const left = ids.filter((id) => picked.has(id));
  const toggle = (rows: Item[], on: boolean) => { const next = new Set(picked); for (const i of rows) if (on) next.add(i.id); else next.delete(i.id); setPicked(next); };
  const sort = async (kind: ItemKind) => {
    setBusy(true);
    setError(undefined);
    try {
      const { sorted } = await api<{ sorted: number }>("POST", "/services/sort", { itemIds: left, kind });
      toast(t("Sorted {n}", { n: sorted }));
      setPicked(new Set());
      setSearch("");
      await onSorted();
    } catch (e) { setError(e as Error); } finally { setBusy(false); }
  };
  return (
    <Dialog title={t("What these are")} onClose={onClose}>
      {ids.length === 0 ? <p>{t("All sorted.")}</p> : <>
        <p>{t("Find the lab tests and the medicines first. Tick the rest together and mark them as services.")}</p>
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label={t("Find a service")} placeholder={t("Find a service")} />
        <Loaded from={items}>{(all) => {
          const shown = all.filter((i) => ids.includes(i.id) && words.every((w) => `${i.name} ${i.alias} ${i.category}`.toLowerCase().includes(w)));
          const allShown = shown.length > 0 && shown.every((i) => picked.has(i.id));
          return <>
            <label className="check"><input type="checkbox" checked={allShown} disabled={shown.length === 0} onChange={() => toggle(shown, !allShown)} />{t("All {n} shown", { n: shown.length })}</label>
            <ul className="sorting">{shown.map((i) => (
              <li key={i.id}><label className="check"><input type="checkbox" checked={picked.has(i.id)} onChange={() => toggle([i], !picked.has(i.id))} /><span><bdi>{i.name}</bdi> <small className="quiet"><bdi>{i.alias}</bdi></small></span></label></li>
            ))}</ul>
          </>;
        }}</Loaded>
        {error && <p className="short" role="alert">{t(error.message)}</p>}
        <fieldset className="form" disabled={busy || left.length === 0}><legend>{t("Mark {n} ticked as", { n: left.length })}</legend>
          <div className="actions">{itemKinds.map((k) => <button key={k} type="button" onClick={() => void sort(k)}>{t(k)}</button>)}</div>
        </fieldset>
      </>}
    </Dialog>
  );
}

export function StaffPage() { return <><StaffScreen /><Doctors /></>; }

function Doctors() {
  const { t } = useLang();
  const doctors = useLoad<Doctor[]>("/doctors?all=1");
  const [row, setRow] = useState<Doctor>();
  return (
    <section>
      <div className="title"><h2>{t("Doctors and fees")}</h2><button type="button" onClick={doctors.reload}>{t("Refresh")}</button></div>
      <Loaded from={doctors}>{(all) => all.length === 0 ? <p className="quiet">{t("Add staff with the role Doctor, then set their fees here.")}</p> : (
        <div className="scroll"><table className="ledger rows">
          <thead><tr><th>{t("Doctor")}</th><th>{t("Speciality")}</th><th className="end">{t("Fee")}</th><th className="end">{t("Follow-up fee")}</th><th>{t("Follow-up within")}</th></tr></thead>
          <tbody>{all.map((d) => (
            <tr key={d.id}><td><button type="button" className="link" aria-label={t("Fees of {name}", { name: d.name })} onClick={() => setRow(d)}><bdi>{d.name}</bdi></button></td><td><bdi>{d.speciality || "–"}</bdi></td>
              <td className="end"><Money value={d.fee} /></td><td className="end">{d.followUpDays ? <Money value={d.followUpFee} /> : "–"}</td><td>{d.followUpDays ? t("{n} days", { n: d.followUpDays }) : "–"}</td></tr>
          ))}</tbody>
        </table></div>
      )}</Loaded>
      {row && (
        <Dialog title={row.name} onClose={() => { setRow(undefined); void doctors.reload(); }}>
          <Form submit={t("Save")} onSubmit={async (data) => {
            const now = { speciality: String(data.get("speciality")), fee: readMoney(data, "fee"), followUpFee: readMoney(data, "followUpFee"), followUpDays: Number(data.get("followUpDays")) };
            await api("PATCH", `/doctors/${row.id}`, edited(row, now));
            setRow(undefined);
            await doctors.reload();
          }}>
            <Field label={t("Speciality")} name="speciality" defaultValue={row.speciality} maxLength={80} autoFocus />
            <Field label={t("Consultation fee")} name="fee" defaultValue={formatDecimal(row.fee, 2)} inputMode="decimal" dir="ltr" required />
            <Field label={t("Follow-up fee")} name="followUpFee" defaultValue={formatDecimal(row.followUpFee, 2)} inputMode="decimal" dir="ltr" required />
            <Field label={t("Follow-up counts for, in days")} name="followUpDays" type="number" min={0} max={365} defaultValue={row.followUpDays} dir="ltr" required
              hint={t("Counted from the last visit at the full fee. Use 0 to always charge the full fee.")} />
          </Form>
        </Dialog>
      )}
    </section>
  );
}

export function SettingsPage() { return <><SettingsScreen /><Beds /></>; }

function Beds() {
  const { t } = useLang();
  const beds = useLoad<Bed[]>("/beds");
  const [editing, setEditing] = useState<Bed | "new">();
  const row = editing === "new" ? undefined : editing;
  return (
    <section className="narrow">
      <div className="title"><h2>{t("Wards and beds")}</h2><button type="button" onClick={() => setEditing("new")}>{t("Add a bed")}</button></div>
      <Loaded from={beds}>{(all) => all.length === 0 ? <p className="quiet">{t("Add your beds to admit patients. A clinic without beds can skip this.")}</p> : (
        <dl className="ledger facts">{all.map((b) => (
          <div key={b.id}><dt><bdi>{b.ward}, {b.name}</bdi> {!b.active && <span className="tag">{t("Not in use")}</span>}<small><Money value={b.rate} /> {t("a day")}</small></dt>
            <dd><button type="button" className="link" aria-label={`${t("Edit")} ${b.ward}, ${b.name}`} onClick={() => setEditing(b)}>{t("Edit")}</button></dd></div>
        ))}</dl>
      )}</Loaded>
      {editing && (
        <Dialog title={t(row ? "Edit bed" : "Add a bed")} onClose={() => { setEditing(undefined); void beds.reload(); }}>
          <Form submit={t("Save")} onSubmit={async (data) => {
            const body = { ward: String(data.get("ward")), name: String(data.get("name")), rate: readMoney(data, "rate") };
            await (row ? api("PATCH", `/beds/${row.id}`, edited(row, { ...body, active: data.has("active") })) : api("POST", "/beds", body));
            setEditing(undefined);
            await beds.reload();
          }}>
            <Field label={t("Ward")} name="ward" defaultValue={row?.ward ?? beds.data?.at(-1)?.ward} required maxLength={60} autoFocus hint={t("Such as General, Private or ICU")} />
            <Field label={t("Bed name or number")} name="name" defaultValue={row?.name} required maxLength={40} />
            <Field label={t("Price for a day")} name="rate" defaultValue={row && formatDecimal(row.rate, 2)} inputMode="decimal" dir="ltr" required
              hint={t("A patient keeps the price from when they got the bed.")} />
            {row && <label className="check"><input type="checkbox" name="active" defaultChecked={row.active} />{t("In use")}</label>}
          </Form>
        </Dialog>
      )}
    </section>
  );
}

/** The activity log, and for the owner, who opened whose medical record. */
export function ActivityPage({ me }: { me: Me }) {
  const { t } = useLang();
  const [records, setRecords] = useState(false);
  return (
    <>
      {can(me, "access.read") && <div className="chips above">
        <button type="button" aria-pressed={!records} onClick={() => setRecords(false)}>{t("Everything done")}</button>
        <button type="button" aria-pressed={records} onClick={() => setRecords(true)}>{t("Medical records opened")}</button>
      </div>}
      {records ? <AccessLog /> : <ActivityScreen />}
    </>
  );
}

function AccessLog() {
  const { t } = useLang();
  const when = useWhen();
  const [range, setRange] = useDayRange();
  const [before, setBefore] = useState<number>();
  const pins = useLoad<PinChange[]>(`/access/pins?from=${range.from}&to=${range.to}`);
  const log = useLoad<AccessRow[]>(`/access?from=${range.from}&to=${range.to}${before ? `&before=${before}` : ""}`);
  return (
    <section>
      <div className="title"><h1>{t("Medical records opened")}</h1><DayRange range={range} onChange={(next) => { setRange(next); setBefore(undefined); }} /></div>
      <p className="hint">{t("One line for each person, patient and hour, and one a day for the lab's list. It says who looked, never what they saw.")}</p>
      {pins.data && pins.data.length > 0 && (
        <div className="ledger pins">
          <h2>{t("PINs changed by someone else")}</h2>
          <p className="hint">{t("Whoever sets a PIN can sign in with it. Ask the person whether they know about it.")}</p>
          <ul className="notes">{pins.data.map((p) => <li key={p.id}>{t("{by} changed the PIN of {name}", { by: p.changedBy, name: p.staffName })} <small>{when.full(p.at)}</small></li>)}</ul>
        </div>
      )}
      <Loaded from={log}>{(rows) => rows.length === 0 ? <p className="quiet">{t("No records were opened on these days.")}</p> : (
        <div className="scroll"><table className="ledger rows">
          <thead><tr><th>{t("Time")}</th><th>{t("Staff")}</th><th>{t("Role")}</th><th>{t("Patient")}</th></tr></thead>
          <tbody>{rows.map((a) => <tr key={a.id}><td>{when.full(a.at)}</td><td><bdi>{a.staffName}</bdi></td><td>{t(a.role)}</td><td>{a.patientNumber === null ? t("The lab's list, many patients") : <><bdi>{a.patientName}</bdi> <PatientNo n={a.patientNumber} /></>}</td></tr>)}</tbody>
        </table></div>
      )}</Loaded>
      <div className="actions">
        {before && <button type="button" onClick={() => setBefore(undefined)}>{t("Back to newest")}</button>}
        {log.data?.length === ACCESS_PAGE && <button type="button" onClick={() => setBefore(log.data!.at(-1)!.id)}>{t("Show older")}</button>}
      </div>
    </section>
  );
}
