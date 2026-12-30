import { can, type Me } from "karobar-core/shared";
import { api, ApiError, Dialog, Form, Loaded, Money, newId, Select, TextArea, useLang, useLoad, useToast, useWhen } from "karobar-core/ui";
import { useRef, useState } from "react";
import { useDraft } from "./drafts.ts";
import type { Admission, Bed, Chart, Doctor, Patient } from "../shared.ts";
import { BillDialog } from "./bill.tsx";
import { type About, AboutLine, aboutText, AddService, Day, hasNote, KnowFirst, NoteForm, Notes, PatientNo, PatientPicker, Readings, REFRESH, Tests, UsedList, VitalsForm, Who } from "./parts.tsx";
import { PatientScreen } from "./patients.tsx";

const aboutStay = (a: Admission): About => ({ name: a.patientName, number: a.patientNumber });
const bedNow = (a: Admission) => a.stays.at(-1)!;

/** Every ward with its beds: who is where, and which are free. */
export function AdmissionsScreen({ me }: { me: Me }) {
  const { t } = useLang();
  const beds = useLoad<Bed[]>("/beds", REFRESH * 6);
  const admissions = useLoad<Admission[]>("/admissions", REFRESH);
  const [admitting, setAdmitting] = useState<Bed>();
  const [chart, setChart] = useState<string>();
  const [stay, setStay] = useState<Admission>();
  const [person, setPerson] = useState<string>();
  const reload = async () => { await Promise.all([beds.reload(), admissions.reload()]); };
  const closed = () => { setAdmitting(undefined); setStay(undefined); setChart(undefined); setPerson(undefined); void reload(); };
  const admits = can(me, "admissions.write");
  if (chart) return <ChartScreen id={chart} me={me} onBack={closed} />;
  if (person) return <PatientScreen id={person} me={me} onBack={closed} />;
  return (
    <section className="wide">
      <h1>{t("Admissions")}</h1>
      <Loaded from={admissions}>{(all) => {
        const inBed = new Map(all.filter((a) => !a.dischargedAt).map((a) => [bedNow(a).bedId, a]));
        const left = all.filter((a) => a.dischargedAt);
        return (
          <>
            {left.length > 0 && <div className="part"><h2>{t("Discharged, still to pay")}</h2><ul className="ledger facts plain-list">{left.map((a) => (
              <li key={a.id}><span><bdi>{a.patientName}</bdi> <small><PatientNo n={a.patientNumber} /></small></span>
                <button type="button" className="pay" onClick={() => setStay(a)}>{t("Take")} <Money value={a.due!} /></button></li>
            ))}</ul></div>}
            <Loaded from={beds}>{(list) => {
              const open = list.filter((b) => b.active);
              if (open.length === 0) return <p className="quiet">{t(can(me, "settings.write") ? "No beds yet. Add your wards and beds on the Settings page." : "No beds yet. Ask the owner to add them in Settings.")}</p>;
              return [...new Set(open.map((b) => b.ward))].map((ward) => {
                const own = open.filter((b) => b.ward === ward);
                return (
                  <div key={ward} className="part">
                    <h2><bdi>{ward}</bdi> <small className="quiet">{t("{n} free", { n: own.filter((b) => !inBed.has(b.id)).length })}</small></h2>
                    <ul className="beds">{own.map((b) => {
                      const a = inBed.get(b.id);
                      return (
                        <li key={b.id}><button type="button" className={a ? "busy" : ""} disabled={!a && !admits} onClick={() => (!a ? setAdmitting(b) : can(me, "medical.read") ? setChart(a.id) : setStay(a))}>
                          <strong><bdi>{b.name}</bdi></strong>
                          {a ? <><span><bdi>{a.patientName}</bdi></span><small>{t("since")} <Day>{a.stays[0]!.fromDay}</Day></small></>
                            : <><span>{t("Free")}</span><small><Money value={b.rate} /> {t("a day")}</small></>}
                        </button></li>
                      );
                    })}</ul>
                  </div>
                );
              });
            }}</Loaded>
          </>
        );
      }}</Loaded>
      {admitting && <Admit bed={admitting} me={me} onClose={closed} />}
      {stay && <StayDialog admission={stay} me={me} onPatient={() => { setStay(undefined); setPerson(stay.patientId); }} onClose={closed} />}
    </section>
  );
}

function Admit({ bed, me, onClose }: { bed: Bed; me: Me; onClose: () => void }) {
  const { t } = useLang();
  const doctors = useLoad<Doctor[]>("/doctors");
  const id = useRef(newId());
  const [patient, setPatient] = useState<Patient>();
  return (
    <Dialog title={t("Admit to {bed}", { bed: `${bed.ward}, ${bed.name}` })} onClose={onClose}>
      <Loaded from={doctors}>{(all) => all.length === 0 ? <p>{t("No doctors yet. Ask the owner to add them on the Staff page.")}</p> : (
        <Form submit={t("Admit")} onSubmit={async (data) => {
          if (!patient) throw new Error("Choose the patient first");
          try {
            await api("POST", "/admissions", { id: id.current, patientId: patient.id, bedId: bed.id, doctorId: data.get("doctorId"), reason: data.get("reason") ?? "" });
          } catch (e) {
            if (e instanceof ApiError && e.code === "already_saved") id.current = newId();
            throw e;
          }
          onClose();
        }}>
          <PatientPicker value={patient} onChange={setPatient} />
          <Select label={t("Doctor in charge")} name="doctorId" required defaultValue={all.some((d) => d.id === me.id) ? me.id : undefined} options={all.map((d) => [d.id, d.name])} />
          {can(me, "medical.notes") && <TextArea label={t("Why they are admitted")} name="reason" maxLength={2000} />}
          <p className="hint"><Money value={bed.rate} /> {t("a day. Each midnight in the bed is one day, and a stay without a midnight counts as one.")}</p>
        </Form>
      )}</Loaded>
    </Dialog>
  );
}

/** For people who don't read charts: where the patient is, the bill, and a move. */
function StayDialog({ admission, me, onPatient, onClose }: { admission: Admission; me: Me; onPatient: () => void; onClose: () => void }) {
  const { t } = useLang();
  const when = useWhen();
  const [open, setOpen] = useState<"bill" | "move" | undefined>(admission.dischargedAt ? "bill" : undefined);
  if (open === "bill") return <BillDialog me={me} patientId={admission.patientId} about={aboutStay(admission)} onClose={onClose} />;
  if (open === "move") return <Move admission={admission} onClose={onClose} />;
  return (
    <Dialog title={admission.patientName} onClose={onClose}>
      <AboutLine of={aboutStay(admission)} />
      <dl className="ledger facts">
        <div><dt>{t("Bed")}</dt><dd><bdi>{bedNow(admission).ward}, {bedNow(admission).bed}</bdi></dd></div>
        <div><dt>{t("Doctor in charge")}</dt><dd><bdi>{admission.doctorName}</bdi></dd></div>
        <div><dt>{t("Admitted")}</dt><dd>{when.full(admission.admittedAt)}</dd></div>
      </dl>
      <div className="actions">
        <button type="button" className="primary" onClick={() => setOpen("bill")}>{t("Open the bill")}</button>
        {can(me, "admissions.write") && <button type="button" onClick={() => setOpen("move")}>{t("Move to another bed")}</button>}
        <button type="button" onClick={onPatient}>{t("Advance and account")}</button>
      </div>
    </Dialog>
  );
}

function Move({ admission, onClose }: { admission: Admission; onClose: () => void }) {
  const { t } = useLang();
  const beds = useLoad<Bed[]>("/beds");
  const admissions = useLoad<Admission[]>("/admissions");
  return (
    <Dialog title={t("Move {name}", { name: admission.patientName })} onClose={onClose}>
      <AboutLine of={aboutStay(admission)} />
      <Loaded from={beds}>{(list) => <Loaded from={admissions}>{(all) => {
        const taken = new Set(all.filter((a) => !a.dischargedAt).map((a) => bedNow(a).bedId));
        const free = list.filter((b) => b.active && !taken.has(b.id));
        return free.length === 0 ? <p>{t("Every bed is taken.")}</p> : (
          <Form submit={t("Move")} onSubmit={async (data) => {
            try {
              await api("POST", `/admissions/${admission.id}/move`, { bedId: data.get("bedId") });
            } catch (e) { await admissions.reload(); throw e; }
            onClose();
          }}>
            <Select label={t("To")} name="bedId" required autoFocus options={free.map((b) => [b.id, `${b.ward}, ${b.name}`])} />
          </Form>
        );
      }}</Loaded>}</Loaded>
    </Dialog>
  );
}

// ---- The chart, for doctors and nurses

function ChartScreen({ id, me, onBack }: { id: string; me: Me; onBack: () => void }) {
  const { t } = useLang();
  const when = useWhen();
  const chart = useLoad<Chart>(`/admissions/${id}`, REFRESH * 2);
  const [open, setOpen] = useState<"vitals" | "service" | "move" | "discharge" | "person">();
  const close = () => { setOpen(undefined); void chart.reload(); };
  const c = chart.data;
  const on = { admissionId: id };
  if (open === "person" && c) return <PatientScreen id={c.patientId} me={me} onBack={close} />;
  return (
    <section className="wide">
      <div className="title">
        <div><h1>{c ? <bdi>{c.patientName}</bdi> : t("Admission")}</h1>{c && <Who patient={c.patient} />}</div>
        <div className="actions"><button type="button" onClick={onBack}>{t("Back to the wards")}</button>
          {c && <button type="button" onClick={() => setOpen("person")}>{t("Whole record")}</button>}
          {c && !c.dischargedAt && <><button type="button" onClick={() => setOpen("move")}>{t("Move to another bed")}</button>
            <button type="button" className="primary" onClick={() => setOpen("discharge")}>{t("Discharge")}</button></>}</div>
      </div>
      {!c ? <Loaded from={chart}>{() => null}</Loaded> : (
        <>
          <KnowFirst me={me} patientId={c.patientId} about={aboutStay(c)} facts={c.facts} from={chart} onChange={chart.reload} />
          {c.dischargedAt ? <div className="ledger past"><ChartView chart={c} me={me} reload={chart.reload} /></div> : (
            <div className="desk">
              <div className="part">
                <dl className="ledger facts">
                  <div><dt>{t("Bed")}</dt><dd><bdi>{bedNow(c).ward}, {bedNow(c).bed}</bdi></dd></div>
                  <div><dt>{t("Doctor in charge")}</dt><dd><bdi>{c.doctorName}</bdi></dd></div>
                  <div><dt>{t("Admitted")}</dt><dd>{when.full(c.admittedAt)}</dd></div>
                  <div><dt>{t("Why they are admitted")}</dt><dd><bdi>{c.reason || "–"}</bdi></dd></div>
                </dl>
                <h2>{t("Notes")}</h2>
                <NoteForm me={me} on={on} about={aboutStay(c)} label={t("New note")} submit={t("Add this note")} onSaved={chart.reload} />
                <Notes notes={c.notes} />
              </div>
              <div className="beside">
                <div className="part">
                  <div className="title"><h2>{t("Vitals")}</h2><button type="button" onClick={() => setOpen("vitals")}>{t("Add vitals")}</button></div>
                  {c.vitals.length === 0 ? <p className="quiet">{t("Not taken yet.")}</p> : <Readings vitals={c.vitals} />}
                </div>
                <Tests me={me} tests={c.tests} about={aboutStay(c)} on={on} reload={chart.reload} />
                <div className="part">
                  <div className="title"><h2>{t("Services and medicines given")}</h2><button type="button" onClick={() => setOpen("service")}>{t("Add to the bill")}</button></div>
                  {c.used.length > 0 && <UsedList used={c.used} />}
                </div>
              </div>
            </div>
          )}
        </>
      )}
      {open === "vitals" && c && <VitalsForm on={on} about={aboutStay(c)} onClose={close} />}
      {open === "service" && c && <AddService me={me} patientId={c.patientId} about={aboutStay(c)} onClose={close} />}
      {open === "move" && c && <Move admission={c} onClose={close} />}
      {open === "discharge" && c && <Discharge me={me} chart={c} onClose={close} />}
    </section>
  );
}

function Discharge({ me, chart, onClose }: { me: Me; chart: Chart; onClose: () => void }) {
  const { t } = useLang();
  const about = aboutStay(chart);
  const { value, set, done } = useDraft(me, `summary:${chart.id}`, { what: "Discharge summary", about: aboutText(about) }, () => ({ summary: "" }), (v) => v.summary.trim());
  const toast = useToast();
  return (
    <Dialog title={t("Discharge {name}", { name: chart.patientName })} onClose={onClose}>
      <AboutLine of={about} />
      <Form submit={t("Discharge and free the bed")} onSubmit={async () => {
        await api("POST", `/admissions/${chart.id}/discharge`, value);
        done();
        toast(t("Discharged. The bill is ready at reception."));
        onClose();
      }}>
        <TextArea label={t("Summary")} value={value.summary} onChange={(e) => set({ summary: e.target.value })} required maxLength={10_000} rows={8} autoFocus
          hint={t("What was done, how the patient is now, and what happens next. It can't be changed afterwards, only added to with a note.")} />
      </Form>
    </Dialog>
  );
}

/** An admission as it was, for the patient's record. */
export function ChartView({ chart: c, me, reload }: { chart: Chart; me: Me; reload: () => Promise<unknown> }) {
  const { t } = useLang();
  const when = useWhen();
  const part = (label: string, content: React.ReactNode) => <div className="written"><h3>{label}</h3>{content}</div>;
  return (
    <div className="visit">
      {c.reason && part(t("Why they were admitted"), <p><bdi>{c.reason}</bdi></p>)}
      {part(t("Beds"), <ul className="used">{c.stays.map((s) => <li key={s.id}><bdi>{s.ward}, {s.bed}</bdi> <Day>{s.fromDay}</Day> {s.toDay ? <>– <Day>{s.toDay}</Day></> : t("until now")}</li>)}</ul>)}
      {c.summary && part(t("Summary"), <p><bdi>{c.summary}</bdi></p>)}
      {c.dischargedAt && <p className="hint">{t("Discharged by {name}, {time}", { name: c.dischargedBy ?? "", time: when.full(c.dischargedAt) })}</p>}
      {c.vitals.length > 0 && part(t("Vitals"), <Readings vitals={c.vitals} />)}
      {c.tests.length > 0 && <Tests me={me} tests={c.tests} about={aboutStay(c)} reload={reload} />}
      {c.used.length > 0 && part(t("Services and medicines given"), <UsedList used={c.used} />)}
      {c.notes.length > 0 && part(t("Notes"), <Notes notes={c.notes} />)}
      {c.dischargedAt && <details open={hasNote(me, { admissionId: c.id })}><summary>{t("Add a note")}</summary>
        <NoteForm me={me} on={{ admissionId: c.id }} about={aboutStay(c)} label={t("Note")} submit={t("Add this note")} onSaved={async () => { await reload(); }} /></details>}
    </div>
  );
}
