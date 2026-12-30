import { can, type Me } from "karobar-core/shared";
import { api, ApiError, Dialog, Field, Form, Loaded, Money, newId, Select, useLang, useLoad, useToast, useWhen } from "karobar-core/ui";
import { useEffect, useRef, useState } from "react";
import { addDays, type Doctor, type Patient, type QueueRow } from "../shared.ts";
import { BillDialog } from "./bill.tsx";
import { type About, AboutLine, Day, Num, PatientNo, PatientPicker, REFRESH, usePress, VitalsForm } from "./parts.tsx";
import { PatientScreen } from "./patients.tsx";
import { VisitScreen } from "./visit.tsx";

export function QueueScreen({ me }: { me: Me }) {
  return can(me, "medical.write") ? <DoctorQueue me={me} /> : <DeskQueue me={me} />;
}

const StateTag = ({ row }: { row: QueueRow }) => {
  const { t } = useLang();
  return <span className={row.state === "with_doctor" || row.state === "done" ? "tag paid" : row.state === "waiting" || row.state === "booked" ? "tag wait" : "tag"}>{t(row.state)}</span>;
};

const aboutRow = (r: QueueRow): About => ({ name: r.patientName, number: r.patientNumber, token: r.token });
function Line({ row, onName, children }: { row: QueueRow; onName?: () => void; children?: React.ReactNode }) {
  const { t } = useLang();
  const today = useWhen().today();
  return (
    <li>
      <span className="token"><Num>{row.token}</Num></span>
      <div>
        {onName ? <button type="button" className="link" onClick={onName}><bdi>{row.patientName}</bdi></button> : <strong><bdi>{row.patientName}</bdi></strong>}
        <small><PatientNo n={row.patientNumber} /> {row.day < today && <Day>{row.day}</Day>} {row.starts && <Num>{row.starts}</Num>} {row.followUp && <span>{t("Follow-up")}</span>}</small>
      </div>
      <StateTag row={row} />
      <div className="steps">{children}</div>
    </li>
  );
}

// ---- Reception and nurses: every doctor's queue

const isOver = (r: QueueRow) => r.state === "cancelled" || r.state === "missed" || (r.state === "done" && !r.due);

function DeskQueue({ me }: { me: Me }) {
  const { t } = useLang();
  const today = useWhen().today();
  const [day, setDay] = useState<string>();
  const queue = useLoad<QueueRow[]>(`/queue${day ? `?day=${day}` : ""}`, REFRESH);
  const doctors = useLoad<Doctor[]>("/doctors");
  const [adding, setAdding] = useState<{ doctorId?: string }>();
  const [billing, setBilling] = useState<QueueRow>();
  const [leaving, setLeaving] = useState<QueueRow>();
  const [measuring, setMeasuring] = useState<QueueRow>();
  const [person, setPerson] = useState<string>();
  const { busy, press } = usePress(queue.reload);
  const desk = can(me, "queue.write");
  if (person) return <PatientScreen id={person} me={me} onBack={() => { setPerson(undefined); void queue.reload(); }} />;
  const closed = () => { setAdding(undefined); setBilling(undefined); setLeaving(undefined); setMeasuring(undefined); void queue.reload(); };

  const row = (r: QueueRow) => (
    <Line key={r.id} row={r} onName={() => setPerson(r.patientId)}>
      {desk && (r.state === "booked" || r.state === "missed") && r.day === today && <button type="button" className="primary" disabled={busy} onClick={() => press(() => api("POST", `/appointments/${r.id}/arrive`))}>{t("Arrived")}</button>}
      {!!r.due && <button type="button" className="pay" onClick={() => setBilling(r)}>{t("Take")} <Money value={r.due} /></button>}
      {r.paid && !r.due && <span className="tag paid">{t("Paid")}</span>}
      {r.hasVitals !== undefined && (r.state === "waiting" || r.state === "with_doctor") && (
        <button type="button" className={r.hasVitals ? "" : "primary"} onClick={() => setMeasuring(r)}>{t(r.hasVitals ? "Vitals again" : "Take vitals")}</button>)}
      {desk && !r.started && (r.state === "booked" || r.state === "waiting") && <button type="button" className="link" aria-label={t("Cancel {name}", { name: r.patientName })} onClick={() => setLeaving(r)}>{t("Cancel")}</button>}
    </Line>
  );
  return (
    <section className="wide">
      <div className="title"><h1>{t("Queue")}</h1>
        <div className="range">
          <Field label={t("Day")} type="date" value={day ?? today} onChange={(e) => setDay(e.target.value === today ? undefined : e.target.value || undefined)} />
          {desk && <button type="button" className="primary" onClick={() => setAdding({})}>{t("Add a patient to the queue")}</button>}
        </div>
      </div>
      <Loaded from={doctors}>{(all) => all.length === 0 ? <p className="quiet">{t(can(me, "staff.write") ? "No doctors yet. Add them on the Staff page: give them the role Doctor, then set their fees." : "No doctors yet. Ask the owner to add them on the Staff page.")}</p> : (
        <Loaded from={queue}>{(rows) => {
          // A doctor who has left the clinic since can still have people on this day's list.
          const names = [...all, ...rows.filter((r) => !all.some((d) => d.id === r.doctorId)).map((r) => ({ id: r.doctorId, name: r.doctorName, speciality: "" }))]
            .filter((d, i, list) => list.findIndex((x) => x.id === d.id) === i);
          return <div className="report queues">{names.map((d) => {
            const own = rows.filter((r) => r.doctorId === d.id);
            const over = own.filter(isOver);
            const now = own.filter((r) => !isOver(r)).toSorted((a, b) => Number(b.state === "with_doctor") - Number(a.state === "with_doctor"));
            return (
              <div key={d.id}>
                <div className="title"><div><h2><bdi>{d.name}</bdi></h2><small className="quiet"><bdi>{d.speciality}</bdi></small></div>
                  <span className="quiet">{t("{n} waiting", { n: own.filter((r) => r.state === "waiting").length })}</span></div>
                {now.length === 0 ? <p className="ledger empty quiet">{t(desk ? "Nobody in line. Add a patient when one arrives." : "Nobody in line.")}</p> : <ul className="ledger queue">{now.map(row)}</ul>}
                {over.length > 0 && <details><summary>{t("Finished ({n})", { n: over.length })}</summary><ul className="ledger queue">{over.map(row)}</ul></details>}
              </div>
            );
          })}</div>;
        }}</Loaded>
      )}</Loaded>
      {adding && <Appointment doctors={doctors.data ?? []} day={day && day > today ? day : undefined} onClose={closed} />}
      {billing && <BillDialog me={me} patientId={billing.patientId} about={aboutRow(billing)} appointmentId={billing.id} onClose={closed} />}
      {measuring && <VitalsForm on={{ appointmentId: measuring.id }} about={aboutRow(measuring)} onClose={closed} />}
      {leaving && (
        <Dialog title={t("Take {name} out of the queue", { name: leaving.patientName })} onClose={closed}>
          <AboutLine of={aboutRow(leaving)} />
          <Form submit={t("Take out")} onSubmit={async (data) => { await api("POST", `/appointments/${leaving.id}/leave`, { state: data.get("state") }); closed(); }}>
            <fieldset className="choices"><legend>{t("What happened?")}</legend>
              <label><input type="radio" name="state" value="cancelled" defaultChecked />{t("They cancelled")}</label>
              <label><input type="radio" name="state" value="missed" />{t("They did not come")}</label>
            </fieldset>
            <p className="hint">{t("A fee that isn't paid yet is taken off the bill.")}</p>
          </Form>
        </Dialog>
      )}
    </section>
  );
}

function Appointment({ doctors, day, onClose }: { doctors: Doctor[]; day: string | undefined; onClose: () => void }) {
  const { t } = useLang();
  const toast = useToast();
  const today = useWhen().today();
  const id = useRef(newId());
  const [patient, setPatient] = useState<Patient>();
  const [later, setLater] = useState(day !== undefined);
  return (
    <Dialog title={t("Add a patient to the queue")} onClose={onClose}>
      <Form submit={t(later ? "Book" : "Give a token")} onSubmit={async (data) => {
        if (!patient) throw new Error("Choose the patient first");
        const doctorId = String(data.get("doctorId"));
        try {
          const saved = await api<{ token: number; day: string }>("POST", "/appointments", {
            id: id.current, patientId: patient.id, doctorId, day: later ? data.get("day") : null, starts: later ? data.get("starts") : null });
          toast(t("Token {n} for {name}", { n: saved.token, name: doctors.find((d) => d.id === doctorId)!.name }));
        } catch (e) {
          if (e instanceof ApiError && e.code === "already_saved") id.current = newId();
          throw e;
        }
        onClose();
      }}>
        <PatientPicker value={patient} onChange={setPatient} />
        <Select label={t("Doctor")} name="doctorId" required options={doctors.map((d) => [d.id, d.speciality ? `${d.name}, ${d.speciality}` : d.name])} />
        <fieldset className="choices"><legend>{t("When")}</legend>
          <label><input type="radio" name="when" checked={!later} onChange={() => setLater(false)} />{t("Here now")}</label>
          <label><input type="radio" name="when" checked={later} onChange={() => setLater(true)} />{t("Book for later")}</label>
        </fieldset>
        {later && <div className="pair">
          <Field label={t("Day")} name="day" type="date" min={today} max={addDays(today, 366)} defaultValue={day ?? today} required />
          <Field label={t("Time")} name="starts" type="time" required />
        </div>}
      </Form>
    </Dialog>
  );
}

// ---- The doctor's own queue

function DoctorQueue({ me }: { me: Me }) {
  const { t } = useLang();
  const queue = useLoad<QueueRow[]>("/queue", REFRESH);
  // Remembered in this tab, so a reload in the middle of a visit comes back to it.
  const key = `karobar:open:${me.id}`;
  const [open, setOpen] = useState(() => sessionStorage.getItem(key) ?? undefined);
  useEffect(() => { if (open) sessionStorage.setItem(key, open); else sessionStorage.removeItem(key); }, [key, open]);
  const { busy, press } = usePress(queue.reload);
  if (open) return <VisitScreen key={open} id={open} me={me} onBack={() => { setOpen(undefined); void queue.reload(); }} />;
  const call = (r: QueueRow) => press(async () => { await api("POST", `/visits/${r.id}/call`); setOpen(r.id); });
  return (
    <section>
      <h1>{t("Your queue")}</h1>
      <Loaded from={queue}>{(rows) => {
        const own = rows.filter((r) => !r.leftBehind);
        const left = rows.filter((r) => r.leftBehind);
        const inside = own.filter((r) => r.state === "with_doctor");
        const waiting = own.filter((r) => r.state === "waiting");
        const booked = own.filter((r) => r.state === "booked");
        const done = own.filter((r) => r.state === "done");
        const next = waiting[0];
        return (
          <>
            {inside.length > 0 && <><h2>{t("With you now")}</h2><ul className="ledger queue">{inside.map((r) => (
              <Line key={r.id} row={r}><button type="button" className="primary" onClick={() => setOpen(r.id)}>{t("Open")}</button></Line>
            ))}</ul></>}
            {next ? <button type="button" className="call pay" disabled={busy} onClick={() => call(next)}>{t("Call next")}: <Num>{next.token}</Num> <bdi>{next.patientName}</bdi></button>
              : <p className="quiet">{t("Nobody is waiting. This page refreshes by itself.")}</p>}
            {waiting.length > 0 && <><h2>{t("Waiting")}</h2><ul className="ledger queue">{waiting.map((r) => (
              <Line key={r.id} row={r}>{r.hasVitals && <span className="tag paid">{t("Vitals taken")}</span>}
                <button type="button" disabled={busy} aria-label={t("Call {name}", { name: r.patientName })} onClick={() => call(r)}>{t("Call")}</button></Line>
            ))}</ul></>}
            {left.length > 0 && <><h2>{t("Their doctor no longer works here")}</h2><ul className="ledger queue">{left.map((r) => (
              <Line key={r.id} row={r}><small className="who-line"><bdi>{r.doctorName}</bdi></small>
                <button type="button" disabled={busy} aria-label={t("Take over {name}", { name: r.patientName })} onClick={() => press(() => api("POST", `/visits/${r.id}/take`))}>{t("Take over")}</button></Line>
            ))}</ul></>}
            {booked.length > 0 && <><h2>{t("Booked, not here yet")}</h2><ul className="ledger queue">{booked.map((r) => <Line key={r.id} row={r} />)}</ul></>}
            {done.length > 0 && <><h2>{t("Finished today")}</h2><ul className="ledger queue">{done.map((r) => (
              <Line key={r.id} row={r}><button type="button" aria-label={t("Open {name}", { name: r.patientName })} onClick={() => setOpen(r.id)}>{t("Open")}</button></Line>
            ))}</ul></>}
          </>
        );
      }}</Loaded>
    </section>
  );
}
