import { can, type Me, mulDiv, QTY } from "karobar-core/shared";
import { api, CustomerDialog, Loaded, Money, useLang, useLoad, useSettings, useSettled, useWhen } from "karobar-core/ui";
import { useState } from "react";
import { type Account, type Charge, dueFor, type FoundPatient, type MedicalRecord, type PatientDetails } from "../shared.ts";
import { ChartView } from "./admissions.tsx";
import { BillDialog, isOpen } from "./bill.tsx";
import { type About, Day, KnowFirst, Num, PatientForm, PatientNo, REFRESH, useAge, usePress, Who } from "./parts.tsx";
import { VisitView } from "./visit.tsx";

export function PatientsScreen({ me }: { me: Me }) {
  const { t } = useLang();
  const age = useAge();
  const [typed, setTyped] = useState("");
  const [open, setOpen] = useState<string>();
  const [adding, setAdding] = useState(false);
  const q = useSettled(typed.trim());
  const list = useLoad<FoundPatient[]>(`/patients?q=${encodeURIComponent(q)}`);
  if (open) return <PatientScreen key={open} id={open} me={me} onBack={() => { setOpen(undefined); void list.reload(); }} />;
  return (
    <section>
      <div className="title"><h1>{t("Patients")}</h1><button type="button" className="primary" onClick={() => setAdding(true)}>{t("Add a new patient")}</button></div>
      <div className="filters"><input type="search" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={t("Name, phone or patient number")} placeholder={t("Name, phone or patient number")} /></div>
      <Loaded from={list}>{(rows) => rows.length === 0 ? <p className="quiet">{t(q ? "Nobody matches." : "No patients yet. Add the first one.")}</p> : (
        <div className="scroll"><table className="ledger rows">
          <thead><tr><th>{t("Number")}</th><th>{t("Name")}</th><th>{t("Age")}</th><th>{t("Phone")}</th></tr></thead>
          <tbody>{rows.map((p) => (
            <tr key={p.id}><td><PatientNo n={p.number} /></td>
              <td><button type="button" className="link" onClick={() => setOpen(p.id)}><bdi>{p.name}</bdi></button><small className="under"><bdi>{p.address}</bdi></small></td>
              <td>{age(p)}, {t(p.sex)}</td><td><Num>{p.phone}</Num></td></tr>
          ))}</tbody>
        </table>
          {/* The server sends 50 at most. */}
          {rows.length === 50 && <p className="hint">{t(q ? "More people match. Type more of the name, or use the phone or the patient number." : "These are the newest 50. Search to find anyone else.")}</p>}
        </div>
      )}</Loaded>
      {adding && <PatientForm typed={q} onClose={() => setAdding(false)} onSaved={(p) => { setAdding(false); setOpen(p.id); }} />}
    </section>
  );
}

/** One patient: who they are, then the account for people who take money, or the medical record for people who treat them. */
export function PatientScreen({ id, me, onBack }: { id: string; me: Me; onBack: () => void }) {
  const { t } = useLang();
  const patient = useLoad<PatientDetails>(`/patients/${id}`);
  const [editing, setEditing] = useState(false);
  const p = patient.data;
  return (
    <section>
      <div className="title">
        <div><h1><bdi>{p?.name ?? t("Patient")}</bdi></h1>{p && <Who patient={p} />}</div>
        <div className="actions"><button type="button" onClick={onBack}>{t("Back")}</button>{p && <button type="button" onClick={() => setEditing(true)}>{t("Edit details")}</button>}</div>
      </div>
      <Loaded from={patient}>{(d) => (
        <dl className="ledger facts contact">
          <div><dt>{t("Phone")}</dt><dd><Num>{d.phone || "–"}</Num></dd></div>
          <div><dt>{t("Address")}</dt><dd><bdi>{d.address || "–"}</bdi></dd></div>
          <div><dt>{t("Emergency contact")}</dt><dd><bdi>{d.emergencyName || "–"}</bdi> <Num>{d.emergencyPhone}</Num></dd></div>
        </dl>
      )}</Loaded>
      {can(me, "patients.bill") && p && <AccountView id={id} me={me} about={{ name: p.name, number: p.number }} />}
      {can(me, "medical.read") && <RecordView id={id} me={me} />}
      {editing && p && <PatientForm patient={p} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); void patient.reload(); }} />}
    </section>
  );
}

function AccountView({ id, me, about }: { id: string; me: Me; about: About }) {
  const { t } = useLang();
  const when = useWhen();
  const { settings } = useSettings();
  const account = useLoad<Account>(`/patients/${id}/account`);
  const { busy, press } = usePress(account.reload);
  const [open, setOpen] = useState<"bill" | "money">();
  const close = () => { setOpen(undefined); void account.reload(); };
  const state = (c: Charge) => c.cancelledAt ? <span className="tag">{t("Removed")}</span> : c.refunded ? <><span className="tag">{t(c.billedAgain ? "Billed again" : "Refunded")}</span>
      {!c.billedAgain && can(me, "charges.cancel") && <button type="button" className="link" disabled={busy} aria-label={t("Bill {name} again", { name: t(c.name) })} onClick={() => press(() => api("POST", `/charges/${c.id}/again`))}>{t("Bill again")}</button>}</>
    : c.undone ? <><span className="tag">{t("Not done, give the money back")}</span> <Num>#{c.saleNumber}</Num></>
    : c.saleId ? <><span className="tag paid">{t("Paid")}</span> <Num>#{c.saleNumber}</Num></> : <span className="tag wait">{t("To pay")}</span>;
  return (
    <Loaded from={account}>{({ customer, charges, appointments, admission }) => {
      const due = dueFor(charges.filter(isOpen), settings.pricesIncludeTax);
      return (
        <>
          <dl className="ledger facts">
            <div className="grand"><dt>{t("To pay")}</dt><dd><Money value={due} /></dd></div>
            {customer.balance !== 0 && <div><dt>{t(customer.balance < 0 ? "Paid ahead" : "Already owes")}</dt><dd><Money value={Math.abs(customer.balance)} /></dd></div>}
            {admission && <div><dt>{t("Admitted")}<small>{when.full(admission.admittedAt)}</small></dt><dd><bdi>{admission.stays.at(-1)!.ward}, {admission.stays.at(-1)!.bed}</bdi></dd></div>}
          </dl>
          <div className="actions">
            <button type="button" className="primary" onClick={() => setOpen("bill")}>{t("Open the bill")}</button>
            <button type="button" onClick={() => setOpen("money")}>{t("Advance and account")}</button>
          </div>
          {appointments.length > 0 && <><h2>{t("Appointments")}</h2><div className="scroll"><table className="ledger rows">
            <thead><tr><th>{t("Day")}</th><th>{t("Doctor")}</th><th>{t("Token")}</th><th>{t("Progress")}</th></tr></thead>
            <tbody>{appointments.map((a) => <tr key={a.id}><td><Day>{a.day}</Day> <Num>{a.starts}</Num></td><td><bdi>{a.doctorName}</bdi></td><td><Num>{a.token}</Num></td><td>{t(a.state)}</td></tr>)}</tbody>
          </table></div></>}
          {charges.length > 0 && <><h2>{t("Services and fees")}</h2><div className="scroll"><table className="ledger rows">
            <thead><tr><th>{t("Date")}</th><th>{t("Item")}</th><th className="end">{t("Amount")}</th><th>{t("Payment")}</th></tr></thead>
            <tbody>{charges.map((c) => <tr key={c.id}><td>{when.full(c.addedAt)}</td><td><bdi>{t(c.name)}</bdi></td><td className="end"><Money value={mulDiv(c.price, c.qty, QTY)} /></td><td>{state(c)}</td></tr>)}</tbody>
          </table></div></>}
          {open === "bill" && <BillDialog me={me} patientId={id} about={about} onClose={close} />}
          {open === "money" && <CustomerDialog id={id} me={me} onClose={close} />}
        </>
      );
    }}</Loaded>
  );
}

/** The whole medical record: what to know first, then visits and admissions, newest first. */
export function RecordView({ id, me, without }: { id: string; me: Me; without?: string }) {
  const { t } = useLang();
  const record = useLoad<MedicalRecord>(`/patients/${id}/record`, without ? undefined : REFRESH * 6);
  return (
    <Loaded from={record}>{({ facts, visits, admissions, patient }) => {
      const before = visits.filter((v) => v.id !== without);
      return (
        <>
          {!without && <KnowFirst me={me} patientId={id} about={{ name: patient.name, number: patient.number }} facts={facts} from={record} onChange={record.reload} />}
          <h2>{t(without ? "Earlier visits" : "Visits")}</h2>
          {before.length === 0 && <p className="quiet">{t("No visits before this.")}</p>}
          {before.map((v, i) => (
            <details key={v.id} className="ledger past" open={!without && i === 0}>
              <summary><Day>{v.day}</Day> <bdi>{v.doctorName}</bdi> <strong><bdi>{v.diagnosis.split("\n")[0]!.slice(0, 80)}</bdi></strong></summary>
              <VisitView visit={v} patient={patient} me={me} reload={record.reload} />
            </details>
          ))}
          {admissions.length > 0 && <h2>{t("Admissions")}</h2>}
          {admissions.map((a) => (
            <details key={a.id} className="ledger past">
              <summary><Day>{a.stays[0]!.fromDay}</Day> <bdi>{a.doctorName}</bdi> <strong><bdi>{a.reason.split("\n")[0]!.slice(0, 80)}</bdi></strong></summary>
              <ChartView chart={a} me={me} reload={record.reload} />
            </details>
          ))}
        </>
      );
    }}</Loaded>
  );
}
