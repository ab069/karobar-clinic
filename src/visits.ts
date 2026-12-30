import type { FastifyInstance } from "fastify";
import type { Me } from "karobar-core/shared";
import { alreadySaved, AppError, audit, type Db, idParam, notFound, type Tx } from "karobar-core/server";
import { z } from "zod";
import { getPatient, latestFacts, logAccess, text } from "./common.ts";
import { loadTests } from "./lab.ts";
import { doctorOf, leftBehind, lockAppointment, place, takeOut, written } from "./queue.ts";
import { type Correction, type Note, type OpenVisit, patientNo, type Reading, readingRanges, type Sheet, type Used, type Visit, type VisitText, type Vitals } from "./shared.ts";

type Where = ReturnType<Db>;
/** Which column a note, a reading or a test hangs on. */
type Parent = "appointment_id" | "admission_id";

const group = <T extends { parentId: string }>(rows: readonly T[]) => {
  const by = new Map<string, Omit<T, "parentId">[]>();
  for (const { parentId, ...row } of rows) by.set(parentId, [...(by.get(parentId) ?? []), row]);
  return (id: string) => by.get(id) ?? [];
};

/** Everything written during these visits or admissions, looked up by their id. */
export async function loadWritten(sql: Db | Tx, parent: Parent, ids: string[]) {
  const [vitals, notes, tests, used] = await Promise.all([
    sql<(Vitals & { parentId: string })[]>`select v.${sql(parent)} as parent_id, v.id, v.at, v.staff_name, v.temperature, v.systolic, v.diastolic, v.pulse, v.weight, v.oxygen
      from vitals v where v.${sql(parent)} = any(${ids}::uuid[]) order by v.position desc`,
    sql<(Note & { parentId: string })[]>`select n.${sql(parent)} as parent_id, n.id, n.at, n.staff_name, n.text
      from notes n where n.${sql(parent)} = any(${ids}::uuid[]) order by n.position desc`,
    loadTests(sql, parent, ids),
    // What was given, whatever became of its price. Not what the desk added to the bill, and not the same thing billed again.
    sql<(Used & { parentId: string })[]>`select h.${sql(parent)} as parent_id, h.id, h.name, h.unit, h.qty, h.added_at as at, h.added_name as staff_name, h.cancelled_at is not null as off_bill from charges h
      where h.${sql(parent)} = any(${ids}::uuid[]) and h.given and h.replaces is null
        and not exists (select from tests t where t.charge_id = h.id) order by h.position`,
  ]);
  const by = { vitals: group(vitals), notes: group(notes), tests: group(tests), used: group(used) };
  return (id: string) => ({ vitals: by.vitals(id), notes: by.notes(id), tests: by.tests(id), used: by.used(id) });
}

/** Visits with everything in them, newest first. Call logAccess before sending them. */
export async function loadVisits(sql: Db | Tx, where: Where): Promise<Visit[]> {
  // shortcut: newest 100 visits, add paging when someone has been more often than that
  const visits = await sql<Omit<Visit, "vitals" | "notes" | "tests" | "used" | "corrections">[]>`
    select a.id, a.patient_id, a.day::text, a.token, a.state, a.follow_up, a.taken_from, f.id as doctor_id, coalesce(v.doctor_name, f.name) as doctor_name, coalesce(v.speciality, d.speciality, '') as speciality, b.name as branch_name,
      v.complaint, v.findings, v.diagnosis, v.advice, v.follow_up_on::text, v.prescription, v.version, w.name as saved_by, v.saved_at, v.finished_at
    from visits v join appointments a on a.id = v.appointment_id join staff f on f.id = ${doctorOf(sql)} left join doctors d on d.staff_id = f.id
      join branches b on b.id = a.branch_id left join staff w on w.id = v.saved_by
    where ${where} order by a.day desc, a.called_at desc nulls last limit 100`;
  const ids = visits.map((v) => v.id);
  const [during, corrections] = await Promise.all([loadWritten(sql, "appointment_id", ids),
    sql<(Correction & { parentId: string })[]>`select appointment_id as parent_id, id, at, staff_name, prescription, advice, follow_up_on::text
      from prescription_corrections where appointment_id = any(${ids}::uuid[]) order by position desc`.then(group)]);
  return visits.map((v) => ({ ...v, ...during(v.id), corrections: corrections(v.id) }));
}

const words = text(5000);
const sheet = z.object({
  advice: words, followUpOn: z.iso.date().nullable(),
  prescription: z.array(z.object({
    medicine: text(200).min(1), dose: text(100), often: text(100), days: z.int().min(1).max(365).nullable(), instructions: text(300),
  })).max(50),
});
const writing = sheet.extend({ complaint: words, findings: words, diagnosis: words });
const same = (a: VisitText, b: VisitText) => (["complaint", "findings", "diagnosis"] as const).every((k) => a[k] === b[k]) && sameSheet(a, b);
const sameSheet = (a: Sheet, b: Sheet) => a.advice === b.advice && a.followUpOn === b.followUpOn
  && a.prescription.length === b.prescription.length && a.prescription.every((m, i) => (["medicine", "dose", "often", "days", "instructions"] as const).every((k) => m[k] === b.prescription[i]![k]));

const reading = (k: keyof Reading) => z.int().min(readingRanges[k].min).max(readingRanges[k].max).nullable().default(null);
const parents = { appointmentId: z.uuid().nullable().default(null), admissionId: z.uuid().nullable().default(null) };
const oneParent = (b: { appointmentId: string | null; admissionId: string | null }) => (b.appointmentId === null) !== (b.admissionId === null);

export function visitRoutes(app: FastifyInstance, sql: Db): void {
  /** A visit of the doctor's own, held still, with what is saved so far. */
  const lockVisit = async (tx: Tx, me: Me, id: string) => {
    const a = await lockAppointment(tx, me, id);
    if (a.doctorId !== me.id) throw notFound("Visit");
    const [visit] = await tx<(VisitText & { version: number; finished: boolean })[]>`select complaint, findings, diagnosis, advice, follow_up_on::text, prescription,
      version, finished_at is not null as finished from visits where appointment_id = ${id}`;
    if (!visit) throw new AppError(409, "not_arrived", "This patient has not arrived yet");
    return { ...a, visit };
  };
  const finish = async (tx: Tx, me: Me, id: string) => {
    await tx`update visits set finished_at = now(), doctor_name = ${me.name}, speciality = (select speciality from doctors where staff_id = ${me.id}) where appointment_id = ${id}`;
    await tx`update appointments set state = 'done', closed_at = now() where id = ${id}`;
  };
  const changed = () => new AppError(409, "visit_changed", "This visit was changed on another screen");
  const finished = () => new AppError(409, "visit_finished", "This visit is finished. Add a note instead.");

  app.get("/api/visits/:id", { config: { permission: "medical.read" } }, async (req): Promise<OpenVisit> => {
    const { id } = idParam.parse(req.params);
    const [visit] = await loadVisits(sql, sql`a.id = ${id}`);
    if (!visit) throw notFound("Visit");
    await logAccess(sql, req.me, visit.patientId);
    const [patient, facts] = await Promise.all([getPatient(sql, visit.patientId), latestFacts(sql, visit.patientId)]);
    return { ...visit, patient, facts };
  });

  /** Calls a waiting patient in. Calling the same one twice does nothing, so a double press can't skip anybody. */
  app.post("/api/visits/:id/call", { config: { permission: "medical.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    return sql.begin(async (tx) => {
      const { state } = await lockVisit(tx, req.me, id);
      if (state === "with_doctor") return { id };
      if (state !== "waiting") throw new AppError(409, "queue_changed", "This has changed on another screen. Look at the queue again.");
      await tx`update appointments set state = 'with_doctor', called_at = now() where id = ${id}`;
      return { id };
    });
  });

  /** They were called but aren't there. They go behind everyone who is waiting now, and stay ahead of whoever comes later. */
  app.post("/api/visits/:id/put-back", { config: { permission: "medical.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    return sql.begin(async (tx) => {
      const { state, doctorId } = await lockVisit(tx, req.me, id);
      if (state === "waiting") return { id };
      if (state !== "with_doctor") throw new AppError(409, "queue_changed", "This has changed on another screen. Look at the queue again.");
      await tx`update appointments set state = 'waiting', put_back_at = clock_timestamp(), (behind_day, behind_token) = (
        select ${place(tx)} from appointments a where ${doctorOf(tx)} = ${doctorId} and a.branch_id = ${req.me.branchId} and (a.state = 'waiting' or a.id = ${id}) order by 1 desc, 2 desc limit 1) where id = ${id}`;
      return { id };
    });
  });

  /** They have gone. With nothing written nobody saw them, so the visit and its unpaid fee are taken off. Otherwise what is written is locked, and stays on the bill. */
  app.post("/api/visits/:id/left", { config: { permission: "medical.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { version } = z.object({ version: z.int().min(1) }).parse(req.body);
    return sql.begin(async (tx) => {
      const { visit, ...a } = await lockVisit(tx, req.me, id);
      if (visit.version !== version) throw visit.finished ? finished() : changed();
      if (a.state === "done" || a.state === "missed") return { state: a.state };
      if (a.state !== "waiting" && a.state !== "with_doctor") throw new AppError(409, "queue_changed", "This has changed on another screen. Look at the queue again.");
      const [something] = await tx`select 1 from appointments a where a.id = ${id} and ${written(tx)}`;
      if (something) await finish(tx, req.me, id);
      else await takeOut(tx, req.me, a, "missed");
      return { state: something ? "done" : "missed" };
    });
  });

  /** Carries on with a patient whose doctor has left the clinic, changed role or moved to another branch. */
  app.post("/api/visits/:id/take", { config: { permission: "medical.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { me } = req;
    return sql.begin(async (tx) => {
      const a = await lockAppointment(tx, me, id);
      if (a.doctorId === me.id) return { id };
      if (a.state !== "waiting" && a.state !== "with_doctor") throw new AppError(409, "queue_changed", "This has changed on another screen. Look at the queue again.");
      const [before] = await tx<{ name: string; gone: boolean }[]>`select f.name, ${leftBehind(tx)} as gone from appointments a join staff f on f.id = ${doctorOf(tx)} where a.id = ${id}`;
      if (!before!.gone) throw new AppError(409, "not_yours", "This patient's doctor still works here");
      await tx`update appointments set taken_by = ${me.id}, taken_from = concat_ws(', ', nullif(taken_from, ''), ${before!.name}::text) where id = ${id}`;
      await audit(tx, me.id, "visit.take", id, { patient: patientNo((await getPatient(tx, a.patientId)).number), name: before!.name });
      return { id };
    });
  });

  /** Saves what the doctor wrote, if nobody saved since `version`. */
  app.put("/api/visits/:id", { config: { permission: "medical.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { version, ...body } = writing.extend({ version: z.int().min(1) }).parse(req.body);
    return sql.begin(async (tx) => {
      const { visit, state } = await lockVisit(tx, req.me, id);
      // The first try was saved and its answer got lost.
      if (visit.version === version + 1 && same(visit, body)) return { version: visit.version };
      if (visit.finished) throw finished();
      if (visit.version !== version) throw changed();
      if (state !== "with_doctor") throw new AppError(409, "not_called", "Call this patient in first");
      if (same(visit, body)) return { version };
      await tx`update visits set ${tx({ ...body, prescription: tx.json(body.prescription) as never, version: version + 1, savedBy: req.me.id })}, saved_at = now() where appointment_id = ${id}`;
      return { version: version + 1 };
    });
  });

  /** Locks a visit for good. The version makes sure that what gets locked is what the doctor was looking at. */
  app.post("/api/visits/:id/finish", { config: { permission: "medical.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { version } = z.object({ version: z.int().min(1) }).parse(req.body);
    return sql.begin(async (tx) => {
      const { visit, state } = await lockVisit(tx, req.me, id);
      if (visit.version !== version) throw visit.finished ? finished() : changed();
      if (visit.finished) return { id };
      if (state !== "with_doctor") throw new AppError(409, "not_called", "Call this patient in first");
      await finish(tx, req.me, id);
      return { id };
    });
  });

  /** A mistake on the sheet the patient took home. The first one stays in the record beside this one. */
  app.post("/api/visits/:id/prescription", { config: { permission: "medical.write" } }, async (req, reply) => {
    const { id: appointmentId } = idParam.parse(req.params);
    const { since, id, ...body } = sheet.extend({ id: z.uuid(), /** The correction this one was written over. */ since: z.uuid().nullable() }).parse(req.body);
    const { me } = req;
    await sql.begin(async (tx) => {
      const { state } = await lockAppointment(tx, me, appointmentId);
      const [saved] = await tx<(Sheet & { appointmentId: string })[]>`select appointment_id, prescription, advice, follow_up_on::text from prescription_corrections where id = ${id}`;
      if (saved) {
        if (saved.appointmentId !== appointmentId || !sameSheet(saved, body)) throw alreadySaved();
        return;
      }
      if (state !== "done") throw new AppError(409, "visit_open", "This visit is still open. Write in it instead.");
      const [last] = await tx<{ id: string }[]>`select id from prescription_corrections where appointment_id = ${appointmentId} order by position desc limit 1`;
      if ((last?.id ?? null) !== since) throw new AppError(409, "sheet_changed", "Someone else just corrected this prescription. Look at the new version first.");
      await tx`insert into prescription_corrections ${tx({ id, appointmentId, ...body, prescription: tx.json(body.prescription) as never, staffId: me.id, staffName: me.name })}`;
    });
    return reply.code(201).send({ id });
  });

  app.post("/api/vitals", { config: { permission: "medical.notes" } }, async (req, reply) => {
    const body = z.object({
      id: z.uuid(), ...parents, temperature: reading("temperature"), systolic: reading("systolic"), diastolic: reading("diastolic"),
      pulse: reading("pulse"), weight: reading("weight"), oxygen: reading("oxygen"),
    }).refine(oneParent, "Choose a visit or an admission")
      .refine((b) => [b.temperature, b.systolic, b.diastolic, b.pulse, b.weight, b.oxygen].some((n) => n !== null), "Enter at least one reading")
      .refine((b) => (b.systolic === null) === (b.diastolic === null) && (b.systolic === null || b.systolic > b.diastolic!), "Blood pressure is two numbers, the higher one first")
      .parse(req.body);
    await sql.begin(async (tx) => {
      await stillOpen(tx, req.me, body);
      const added = await tx`insert into vitals ${tx({ ...body, staffId: req.me.id, staffName: req.me.name })} on conflict (id) do nothing returning id`;
      if (added.length > 0) return;
      const [saved] = await tx<typeof body[]>`select ${tx(Object.keys(body) as never)} from vitals where id = ${body.id}`;
      if ((Object.keys(body) as (keyof typeof body)[]).some((k) => saved![k] !== body[k])) throw alreadySaved();
    });
    return reply.code(201).send({ id: body.id });
  });

  /** A nursing note during an admission, or a dated correction once a visit or an admission is closed. */
  app.post("/api/notes", { config: { permission: "medical.notes" } }, async (req, reply) => {
    const body = z.object({ id: z.uuid(), ...parents, text: text(5000).min(1, "Write a note first") }).refine(oneParent, "Choose a visit or an admission").parse(req.body);
    const { me } = req;
    await sql.begin(async (tx) => {
      if (body.appointmentId) {
        if (!me.permissions.includes("medical.write")) throw new AppError(403, "forbidden", "Only a doctor can add to a visit");
        const a = await lockAppointment(tx, me, body.appointmentId);
        if (a.state !== "done") throw new AppError(409, "visit_open", "This visit is still open. Write in it instead.");
      } else {
        const [admission] = await tx`select 1 from admissions where id = ${body.admissionId} and branch_id = ${me.branchId} for share`;
        if (!admission) throw notFound("Admission");
      }
      const added = await tx`insert into notes ${tx({ ...body, staffId: me.id, staffName: me.name })} on conflict (id) do nothing returning id`;
      if (added.length > 0) return;
      const [saved] = await tx<typeof body[]>`select appointment_id, admission_id, text from notes where id = ${body.id}`;
      if (saved!.appointmentId !== body.appointmentId || saved!.admissionId !== body.admissionId || saved!.text !== body.text) throw alreadySaved();
    });
    return reply.code(201).send({ id: body.id });
  });
}

/** Holds a visit or an admission open while something is added to it, and says whose it is. */
export async function stillOpen(tx: Tx, me: Me, on: { appointmentId: string | null; admissionId: string | null }): Promise<{ patientId: string; doctorId: string }> {
  if (on.appointmentId) {
    const a = await lockAppointment(tx, me, on.appointmentId);
    if (a.state === "done") throw new AppError(409, "visit_finished", "This visit is finished. Add a note instead.");
    if (a.state !== "waiting" && a.state !== "with_doctor") throw new AppError(409, "not_arrived", "This patient has not arrived yet");
    return a;
  }
  const [admission] = await tx<{ patientId: string; doctorId: string; closed: boolean }[]>`select patient_id, doctor_id, discharged_at is not null as closed
    from admissions where id = ${on.admissionId} and branch_id = ${me.branchId} for update`;
  if (!admission) throw notFound("Admission");
  if (admission.closed) throw new AppError(409, "discharged", "This patient has been discharged. Add a note instead.");
  return admission;
}
