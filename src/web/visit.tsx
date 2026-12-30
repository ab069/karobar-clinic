import { can, type Me } from "karobar-core/shared";
import { api, ApiError, Dialog, Field, Form, Loaded, newId, TextArea, useLang, useLoad, useSettings, useWhen } from "karobar-core/ui";
import { type ReactNode, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ageOf, type Correction, type Medicine, type OpenVisit, type Patient, type Service, type Sheet, type Visit, type VisitText } from "../shared.ts";
import { showing, useDraft } from "./drafts.ts";
import { RecordView } from "./patients.tsx";
import { type About, AboutLine, aboutText, AddService, Day, hasNote, KnowFirst, Newer, NoteForm, Notes, Num, PatientNo, Readings, REFRESH, Tests, UsedList, usePress, VitalsForm, Who } from "./parts.tsx";
import { labels, urdu } from "./urdu.ts";
import { checkLines, dropDraft, leftOver, same, type Saving, sheetWords, tidySheet, useWriting, visitKey } from "./writing.ts";

// ---- Reading a visit

function Written({ label, children }: { label: string; children: string }) {
  return children ? <div className="written"><h3>{label}</h3><p><bdi>{children}</bdi></p></div> : null;
}

const Lines = ({ lines, t }: { lines: Medicine[]; t: Say }) => <ol>{lines.map((m, i) => <li key={i}><MedicineLine m={m} t={t} /></li>)}</ol>;

/** What the patient takes home: the medicines, the advice and the next date. */
function SheetText({ sheet }: { sheet: Sheet }) {
  const { t } = useLang();
  return (
    <>
      {sheet.prescription.length > 0 && <div className="written"><h3>{t("Prescription")}</h3><Lines lines={sheet.prescription} t={t} /></div>}
      <Written label={t("Advice")}>{sheet.advice}</Written>
      {sheet.followUpOn && <div className="written"><h3>{t("Come back on")}</h3><p><Day>{sheet.followUpOn}</Day></p></div>}
    </>
  );
}

function Text({ text, corrections = [] }: { text: VisitText; corrections?: Correction[] }) {
  const { t } = useLang();
  const when = useWhen();
  const [now, ...before] = corrections;
  return (
    <>
      <Written label={t("Complaint")}>{text.complaint}</Written>
      <Written label={t("Findings")}>{text.findings}</Written>
      <Written label={t("Diagnosis")}>{text.diagnosis}</Written>
      {now && <p><span className="tag wait">{t("Corrected")}</span> <small>{when.full(now.at)}, <bdi>{now.staffName}</bdi></small></p>}
      <SheetText sheet={now ?? text} />
      {now && <details><summary>{t("Before it was corrected")}</summary>
        {before.map((c) => <div key={c.id} className="visit"><small>{when.full(c.at)}, <bdi>{c.staffName}</bdi></small><SheetText sheet={c} /></div>)}
        <SheetText sheet={text} />
      </details>}
    </>
  );
}

/** The name stands alone, so "5 mg" and "1 tablet" can't be read as one number. */
type Say = (text: string, values?: Record<string, number>) => string;
const MedicineLine = ({ m, t }: { m: Medicine; t: Say }) => (
  <><strong><bdi>{m.medicine}</bdi></strong>
    <span className="how">{[m.dose, m.often && t(m.often), m.days && t(m.days === 1 ? "for 1 day" : "for {n} days", { n: m.days }), m.instructions && t(m.instructions)].filter(Boolean).map((x, i) => <span key={i}><bdi>{x}</bdi></span>)}</span></>
);

/** A visit as it was written. A finished one can be printed, and a doctor can add a note to it. */
export function VisitView({ visit, patient, me, reload }: { visit: Visit; patient: Patient; me: Me; reload: () => Promise<unknown> }) {
  const { t } = useLang();
  const when = useWhen();
  const [correcting, setCorrecting] = useState(false);
  const about = { name: patient.name, number: patient.number, token: visit.token };
  const on = { appointmentId: visit.id };
  const doctor = can(me, "medical.write");
  return (
    <div className="visit">
      {visit.takenFrom && <p className="hint">{t("Taken over from {name}", { name: visit.takenFrom })}</p>}
      <Text text={visit} corrections={visit.corrections} />
      {visit.vitals.length > 0 && <div className="written"><h3>{t("Vitals")}</h3><Readings vitals={visit.vitals} /></div>}
      {visit.tests.length > 0 && <Tests me={me} tests={visit.tests} about={about} reload={reload} />}
      {visit.used.length > 0 && <div className="written"><h3>{t("Services and medicines given")}</h3><UsedList used={visit.used} /></div>}
      {visit.notes.length > 0 && <div className="written"><h3>{t("Added later")}</h3><Notes notes={visit.notes} /></div>}
      {visit.finishedAt ? (
        <>
          <p className="hint">{t("Finished {time}. It can't be changed any more.", { time: when.full(visit.finishedAt) })}</p>
          <PrintPrescription visit={visit} patient={patient}>
            {doctor && <button type="button" onClick={() => setCorrecting(true)}>{t("Correct the prescription")}</button>}
          </PrintPrescription>
          {correcting && <CorrectSheet visit={visit} me={me} about={about} reload={reload} onClose={() => setCorrecting(false)} />}
          {doctor && <details open={hasNote(me, on)}><summary>{t("Add a note")}</summary>
            <NoteForm me={me} on={on} about={about} label={t("Note")} submit={t("Add this note")} onSaved={async () => { await reload(); }} /></details>}
        </>
      ) : <p className="tag wait">{t("Not finished yet")}</p>}
    </div>
  );
}

/** A new version of the sheet the patient took home. The first one stays in the record. */
function CorrectSheet({ visit, me, about, reload, onClose }: { visit: Visit; me: Me; about: About; reload: () => Promise<unknown>; onClose: () => void }) {
  const { t } = useLang();
  const when = useWhen();
  const latest = visit.corrections[0];
  const { value, set, done } = useDraft(me, `sheet:${visit.id}`, { what: "Corrected prescription", about: aboutText(about) },
    () => { const { prescription, advice, followUpOn } = latest ?? visit; return { id: newId(), since: latest?.id ?? null, prescription, advice, followUpOn }; }, sheetWords);
  return (
    <Dialog title={t("Correct the prescription")} onClose={onClose}>
      <AboutLine of={about} />
      <p className="hint">{t("Change what is wrong. The printed sheet will say that it is corrected, and when. The first version stays in the record. Ask the patient to throw the old sheet away.")}</p>
      {latest && latest.id !== value.since && latest.id !== value.id && (
        <Newer text={t("{name} changed this at {time}, after you started. This is what they saved. Put everything that is right into your version, then save.", { name: latest.staffName, time: when.full(latest.at) })} onRead={() => set({ since: latest.id })}>
          <SheetText sheet={latest} />
        </Newer>)}
      <Form submit={t("Save the corrected version")} onSubmit={async () => {
        const sheet = tidySheet(value);
        checkLines(sheet);
        if (sheetWords(sheet) === sheetWords(latest ?? visit)) throw new Error("Nothing is different yet");
        try {
          await api("POST", `/visits/${visit.id}/prescription`, { id: value.id, since: value.since, ...sheet });
        } catch (e) {
          if (e instanceof ApiError && e.code === "already_saved") set({ id: newId() });
          await reload();
          throw e;
        }
        done();
        onClose();
        await reload();
      }}>
        <PrescriptionLines lines={value.prescription} onChange={(prescription) => set({ prescription })} />
        <TextArea label={t("Advice")} value={value.advice} maxLength={5000} onChange={(e) => set({ advice: e.target.value })} />
        <Field label={t("Come back on")} type="date" min={visit.day} value={value.followUpOn ?? ""} onChange={(e) => set({ followUpOn: e.target.value || null })} />
      </Form>
    </Dialog>
  );
}

// ---- The printed prescription

type PaperLang = "en" | "ur";
function PrintPrescription({ visit, patient, children }: { visit: Visit; patient: Patient; children: ReactNode }) {
  const { t } = useLang();
  const [paper, setPaper] = useState<PaperLang>();
  useEffect(() => {
    if (!paper) return;
    let gone = false;
    const done = () => setPaper(undefined);
    window.addEventListener("afterprint", done);
    // A font that nothing on screen uses yet would print as blank boxes.
    void (paper === "ur" ? document.fonts.load('1em "Noto Nastaliq Urdu"', "ا") : Promise.resolve()).catch(() => {}).then(() => { if (!gone) window.print(); });
    return () => { gone = true; window.removeEventListener("afterprint", done); };
  }, [paper]);
  return (
    <div className="actions">
      <button type="button" onClick={() => setPaper("en")}>{t("Print in English")}</button>
      <button type="button" onClick={() => setPaper("ur")}>{t("Print in Urdu")}</button>
      {children}
      {paper && createPortal(<Paper visit={visit} patient={patient} lang={paper} />, document.body)}
    </div>
  );
}

/** What the patient takes home. No diagnosis, findings or conditions: other people will see this sheet. */
function Paper({ visit, patient, lang }: { visit: Visit; patient: Patient; lang: PaperLang }) {
  const { settings } = useSettings();
  const when = useWhen();
  const corrected = visit.corrections[0];
  const sheet: Sheet = corrected ?? visit;
  // Its own language, whatever the screen is in.
  const t = (text: string, values: Record<string, string | number> = {}) =>
    ((lang === "ur" ? urdu : labels)[text] ?? text).replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ""));
  const age = ageOf(patient, visit.day);
  const fact = (label: string, value: ReactNode) => <div><dt>{label}</dt><dd>{value}</dd></div>;
  return (
    <div className="print-only rx" aria-hidden="true" lang={lang} dir={lang === "ur" ? "rtl" : "ltr"}>
      <header>
        <div><h1><bdi>{settings.shopName}</bdi></h1><p><bdi>{settings.address}</bdi></p><p><Num>{settings.phone}</Num></p></div>
        <div><h2><bdi>{visit.doctorName}</bdi></h2><p><bdi>{visit.speciality}</bdi></p></div>
      </header>
      <dl>
        {fact(t("Patient"), <bdi>{patient.name}</bdi>)}
        {fact(t("Number"), <PatientNo n={patient.number} />)}
        {fact(t("Age"), <>{t(age.unit === "years" ? "{n} years" : age.unit === "months" ? "{n} months" : "{n} days", { n: age.n })} · {t(patient.sex)}</>)}
        {fact(t("Date"), <Day>{visit.day}</Day>)}
      </dl>
      {corrected && <p className="corrected"><strong>{t("Corrected")}</strong> <Num>{when.full(corrected.at)}</Num>, <bdi>{corrected.staffName}</bdi>. {t("Use this sheet and throw the earlier one away.")}</p>}
      <p className="rx-mark">Rx</p>
      <Lines lines={sheet.prescription} t={t} />
      {sheet.advice && <section><h3>{t("Advice")}</h3><p><bdi>{sheet.advice}</bdi></p></section>}
      {sheet.followUpOn && <p><strong>{t("Come back on")}</strong> <Day>{sheet.followUpOn}</Day></p>}
      <footer>{t("Doctor's signature")}</footer>
    </div>
  );
}

// ---- Writing a visit

const blankLine: Medicine = { medicine: "", dose: "", often: "", days: null, instructions: "" };
function SavingLine({ state }: { state: Saving }) {
  const { t } = useLang();
  const bad = state.kind === "offline" || state.kind === "problem" || state.kind === "conflict";
  return (
    <p className={bad ? "saving short" : "saving quiet"} role="status">
      {state.kind === "saved" ? t("Everything is saved") : state.kind === "saving" || state.kind === "unsaved" || state.kind === "finished" ? t("Saving")
        : state.kind === "offline" ? t("Not saved: the server can't be reached. Keep writing. It is kept in this tab and will be saved by itself, also when you open another page.")
          : state.kind === "problem" ? <>{t("Not saved.")} {t(state.message)}</> : t("Not saved. Choose which version to keep.")}
    </p>
  );
}

function PrescriptionLines({ lines, onChange }: { lines: Medicine[]; onChange: (lines: Medicine[]) => void }) {
  const { t } = useLang();
  const services = useLoad<Service[]>("/services");
  const [added, setAdded] = useState(-1);
  const set = (i: number, part: Partial<Medicine>) => onChange(lines.map((m, n) => (n === i ? { ...m, ...part } : m)));
  const often = ["Once a day", "Twice a day", "Three times a day", "Four times a day", "At night", "When needed"];
  const how = ["Before food", "After food", "With food"];
  return (
    <div className="part">
      <h2>{t("Prescription")}</h2>
      <datalist id="medicines">{services.data?.filter((s) => s.active && s.kind === "medicine").map((s) => <option key={s.id} value={s.name} />)}</datalist>
      {/* English is what gets saved, so the printed sheet can say it in either language. */}
      <datalist id="often">{often.map((x) => <option key={x} value={x}>{t(x)}</option>)}</datalist>
      <datalist id="how">{how.map((x) => <option key={x} value={x}>{t(x)}</option>)}</datalist>
      {lines.map((m, i) => (
        <div key={i} className="medicine ledger" role="group" aria-label={t("Medicine {n}", { n: i + 1 })}>
          <Field label={t("Medicine")} value={m.medicine} list="medicines" maxLength={200} autoFocus={added === i} onChange={(e) => set(i, { medicine: e.target.value })} />
          <Field label={t("Dose")} value={m.dose} maxLength={100} onChange={(e) => set(i, { dose: e.target.value })} />
          <Field label={t("How often")} value={m.often} list="often" maxLength={100} onChange={(e) => set(i, { often: e.target.value })} />
          <Field label={t("Days")} value={m.days ?? ""} inputMode="numeric" dir="ltr" onChange={(e) => {
            if (/^\d{0,3}$/.test(e.target.value) && Number(e.target.value) <= 365) set(i, { days: Number(e.target.value) || null });
          }} />
          <Field label={t("Instructions")} value={m.instructions} list="how" maxLength={300} onChange={(e) => set(i, { instructions: e.target.value })} />
          <button type="button" className="link" aria-label={t("Remove medicine {n}", { n: i + 1 })} onClick={() => onChange(lines.filter((_, n) => n !== i))}>{t("Remove")}</button>
        </div>
      ))}
      <button type="button" disabled={lines.length >= 50} onClick={() => { setAdded(lines.length); onChange([...lines, blankLine]); }}>{t("Add a medicine")}</button>
    </div>
  );
}

function WriteVisit({ visit, me, reload, onBack }: { visit: OpenVisit; me: Me; reload: () => Promise<void>; onBack: () => void }) {
  const { t } = useLang();
  const { text, change, save, state, settle } = useWriting(visit, me, reload);
  const { busy, press } = usePress(reload);
  const [open, setOpen] = useState<"finish" | "gone" | "vitals" | "service">();
  const about = { name: visit.patient.name, number: visit.patient.number, token: visit.token };
  const close = () => { setOpen(undefined); void reload(); };
  const area = (key: "complaint" | "findings" | "diagnosis" | "advice", label: string) => (
    <TextArea label={label} value={text[key]} maxLength={5000} onChange={(e) => change({ [key]: e.target.value })} />
  );
  return (
    <>
      {state.kind === "conflict" && (
        <div className="problem conflict" role="alert">
          <p>{t("This visit was also changed on another screen. Nothing is lost yet. Look at both, then choose one.")}</p>
          <div className="ledger"><h2>{t("Saved on the other screen")}</h2><Text text={state.theirs} /></div>
          <div className="actions">
            <button type="button" onClick={() => settle(state.theirs, true)}>{t("Keep what is on this screen")}</button>
            <button type="button" onClick={() => settle(state.theirs, false)}>{t("Use the other one")}</button>
          </div>
        </div>
      )}
      <div className="desk">
        <div className="form">
          {area("complaint", t("Complaint"))}
          {area("findings", t("Findings"))}
          {area("diagnosis", t("Diagnosis"))}
          <PrescriptionLines lines={text.prescription} onChange={(prescription) => change({ prescription })} />
          {area("advice", t("Advice"))}
          <Field label={t("Come back on")} type="date" min={visit.day} value={text.followUpOn ?? ""} onChange={(e) => change({ followUpOn: e.target.value || null })} />
          <div className="finish">
            <SavingLine state={state} />
            <div className="actions">
              <button type="button" className="primary" disabled={state.kind === "conflict"} onClick={() => setOpen("finish")}>{t("Finish visit")}</button>
              <button type="button" disabled={busy || state.kind === "conflict"} onClick={() => setOpen("gone")}>{t("Patient isn't here")}</button>
            </div>
          </div>
        </div>
        <div className="beside">
          <div className="part">
            <div className="title"><h2>{t("Vitals")}</h2><button type="button" onClick={() => setOpen("vitals")}>{t("Add vitals")}</button></div>
            {visit.vitals.length === 0 ? <p className="quiet">{t("Not taken yet.")}</p> : <Readings vitals={visit.vitals} />}
          </div>
          <Tests me={me} tests={visit.tests} about={about} on={{ appointmentId: visit.id }} reload={reload} />
          <div className="part">
            <div className="title"><h2>{t("Services and medicines given")}</h2><button type="button" onClick={() => setOpen("service")}>{t("Add to the bill")}</button></div>
            {visit.used.length > 0 && <UsedList used={visit.used} />}
          </div>
          <div className="part"><RecordView id={visit.patientId} me={me} without={visit.id} /></div>
        </div>
      </div>
      {open === "vitals" && <VitalsForm on={{ appointmentId: visit.id }} about={about} onClose={close} />}
      {open === "service" && <AddService me={me} patientId={visit.patientId} about={about} appointmentId={visit.id} onClose={close} />}
      {open === "gone" && (
        <Dialog title={t("Patient isn't here")} onClose={() => setOpen(undefined)}>
          <AboutLine of={about} />
          <p>{t("Send them back to wait behind the others, or close the visit if they have left. If anything is written it is locked and stays on the bill. If nothing is written, the fee comes off the bill unless it is already paid.")}</p>
          <div className="actions">
            <button type="button" className="primary" disabled={busy} onClick={() => press(async () => { await save(); await api("POST", `/visits/${visit.id}/put-back`); onBack(); })}>{t("Back to the waiting line")}</button>
            <button type="button" disabled={busy} onClick={() => press(async () => { await api("POST", `/visits/${visit.id}/left`, { version: await save() }); onBack(); })}>{t("They have left, close the visit")}</button>
          </div>
        </Dialog>
      )}
      {open === "finish" && (
        <Dialog title={t("Finish visit")} onClose={() => setOpen(undefined)}>
          <AboutLine of={about} />
          <p>{t("After this nobody can change the visit. You can still add notes to it, and print the prescription.")}</p>
          <Form submit={t("Finish and lock")} onSubmit={async () => {
            await api("POST", `/visits/${visit.id}/finish`, { version: await save() });
            await reload();
          }}>{null}</Form>
        </Dialog>
      )}
    </>
  );
}

/** Writing that was still in this tab when the visit got finished somewhere else. */
function LeftOver({ visit, me }: { visit: OpenVisit; me: Me }) {
  const { t } = useLang();
  const key = visitKey(me, visit.id);
  const [draft, setDraft] = useState(() => leftOver(me, visit.id));
  useEffect(() => showing(key), [key]);
  if (!draft || same(draft.text, visit)) return null;
  return (
    <div className="problem conflict" role="alert">
      <p>{t("This visit was finished on another screen. What you wrote here is not in it. Add what matters as a note.")}</p>
      <div className="ledger"><h2>{t("Written on this screen")}</h2><Text text={draft.text} /></div>
      <button type="button" onClick={() => { dropDraft(key); setDraft(null); }}>{t("Throw this away")}</button>
    </div>
  );
}

export function VisitScreen({ id, me, onBack }: { id: string; me: Me; onBack: () => void }) {
  const { t } = useLang();
  // Often enough to see a result or a reading arrive. It never touches what the doctor is writing.
  const visit = useLoad<OpenVisit>(`/visits/${id}`, REFRESH * 2);
  const v = visit.data;
  const writing = v && v.state === "with_doctor" && v.doctorId === me.id;
  return (
    <section className="wide">
      <div className="title">
        <div><h1>{v ? <bdi>{v.patient.name}</bdi> : t("Visit")}</h1>{v && <Who patient={v.patient}> <span>{t("Token")} <Num>{v.token}</Num></span> {v.followUp && <span>{t("Follow-up")}</span>}</Who>}</div>
        <button type="button" onClick={onBack}>{t("Back to the queue")}</button>
      </div>
      {v ? (
        <>
          <KnowFirst me={me} patientId={v.patientId} about={{ name: v.patient.name, number: v.patient.number, token: v.token }} facts={v.facts} from={visit} onChange={visit.reload} />
          {writing ? <WriteVisit key={v.id} visit={v} me={me} reload={visit.reload} onBack={onBack} />
            : <><LeftOver visit={v} me={me} /><div className="ledger past"><VisitView visit={v} patient={v.patient} me={me} reload={visit.reload} /></div></>}
        </>
      ) : <Loaded from={visit}>{() => null}</Loaded>}
    </section>
  );
}
