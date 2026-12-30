import type { FastifyInstance } from "fastify";
import { can, formatDecimal, type Me, mulDiv, QTY } from "karobar-core/shared";
import { alreadySaved, AppError, audit, type Db, getSettings, idParam, notFound, type Tx } from "karobar-core/server";
import { z } from "zod";
import { addCharge } from "./billing.ts";
import { clinicDay, dueBy, getPatient, latestFacts, logAccess, takesMoney, text, unpaid } from "./common.ts";
import { type Admission, bedLines, type Chart, patientNo, type Stay } from "./shared.ts";
import { loadWritten } from "./visits.ts";

type Where = ReturnType<Db>;
const base = (sql: Db | Tx) => sql`d.id, d.patient_id, c.name as patient_name, p.number as patient_number, d.doctor_id, coalesce(d.doctor_name, f.name) as doctor_name, d.admitted_at, d.discharged_at`;
const joined = (sql: Db | Tx) => sql`admissions d join patients p on p.id = d.patient_id join customers c on c.id = p.id join staff f on f.id = d.doctor_id`;

/** Every bed each admission had, first one first, with days by the clinic's clock. */
async function loadStays(sql: Db | Tx, ids: string[]) {
  const { timezone } = await getSettings(sql);
  const stays = await sql<(Stay & { admissionId: string })[]>`select y.admission_id, y.id, y.bed_id, coalesce(y.ward, e.ward) as ward, coalesce(y.bed, e.name) as bed, y.rate,
      (y.from_at at time zone ${timezone})::date::text as from_day, (y.to_at at time zone ${timezone})::date::text as to_day
    from bed_stays y join beds e on e.id = y.bed_id where y.admission_id = any(${ids}::uuid[]) order by y.from_at, y.id`;
  return (id: string): Stay[] => stays.filter((s) => s.admissionId === id).map((s) => { const { admissionId: _, ...stay } = s; return stay; });
}

/** Who is in which bed. Nothing medical, and what is owed only for people who take money. */
export async function loadAdmissions(sql: Db | Tx, me: Me, where: Where): Promise<Admission[]> {
  const rows = await sql<Omit<Admission, "stays">[]>`select ${base(sql)} from ${joined(sql)} where ${where} and d.branch_id = ${me.branchId} order by d.admitted_at desc limit 500`;
  const ids = rows.map((r) => r.id);
  const stays = await loadStays(sql, ids);
  const due = takesMoney(me) ? await dueBy(sql, "admission_id", ids) : undefined;
  return rows.map((r) => ({ ...r, stays: stays(r.id), ...(due ? { due: due(r.id) } : {}) }));
}

/** The whole chart. Call logAccess before sending it. */
export async function loadCharts(sql: Db | Tx, where: Where): Promise<Chart[]> {
  const rows = await sql<Omit<Chart, "stays" | "patient" | "facts" | "vitals" | "notes" | "tests" | "used">[]>`
    select ${base(sql)}, d.reason, d.summary, b.name as branch_name, d.discharged_name as discharged_by
    from ${joined(sql)} join branches b on b.id = d.branch_id where ${where} order by d.admitted_at desc limit 50`;
  const ids = rows.map((r) => r.id);
  const [stays, written] = await Promise.all([loadStays(sql, ids), loadWritten(sql, "admission_id", ids)]);
  return Promise.all(rows.map(async (r) => ({
    ...r, stays: stays(r.id), ...written(r.id), patient: await getPatient(sql, r.patientId), facts: await latestFacts(sql, r.patientId),
  })));
}

/** Closes the stay a patient is in now, with the bed's name as it is today. */
const leaveBed = (tx: Tx, admissionId: string) => tx`update bed_stays y set to_at = greatest(clock_timestamp(), y.from_at), ward = e.ward, bed = e.name
  from beds e where e.id = y.bed_id and y.admission_id = ${admissionId} and y.to_at is null`;

/** Holds a bed for a patient, or says who should choose again. */
async function takeBed(tx: Tx, me: Me, bedId: string, admissionId: string): Promise<number> {
  const [bed] = await tx<{ rate: number }[]>`select rate from beds where id = ${bedId} and branch_id = ${me.branchId} and active for update`;
  if (!bed) throw notFound("Bed");
  const [busy] = await tx`select 1 from bed_stays where bed_id = ${bedId} and to_at is null`;
  if (busy) throw new AppError(409, "bed_taken", "Someone else is in this bed now. Choose another.");
  await tx`insert into bed_stays ${tx({ admissionId, bedId, rate: bed.rate })}`;
  return bed.rate;
}

export function admissionRoutes(app: FastifyInstance, sql: Db): void {
  /** Everyone in a bed, and for people who take money, those who left with something still to pay. */
  app.get("/api/admissions", { config: { permission: "beds.read" } }, async (req) => loadAdmissions(sql, req.me, sql`(d.discharged_at is null
    ${takesMoney(req.me) ? sql`or exists (select from charges h where h.admission_id = d.id and h.price > 0 and ${unpaid(sql)})` : sql``})`));

  app.get("/api/admissions/:id", { config: { permission: "medical.read" } }, async (req): Promise<Chart> => {
    const { id } = idParam.parse(req.params);
    const [chart] = await loadCharts(sql, sql`d.id = ${id}`);
    if (!chart) throw notFound("Admission");
    await logAccess(sql, req.me, chart.patientId);
    return chart;
  });

  app.post("/api/admissions", { config: { permission: "admissions.write" } }, async (req, reply) => {
    const body = z.object({ id: z.uuid(), patientId: z.uuid(), bedId: z.uuid(), doctorId: z.uuid(), reason: text(2000).default("") }).parse(req.body);
    const { me } = req;
    if (body.reason && !can(me, "medical.notes")) throw new AppError(403, "forbidden", "Only a doctor or a nurse can write why a patient is admitted");
    await sql.begin(async (tx) => {
      await tx`select 1 from patients where id = ${body.patientId} for no key update`;
      const { number } = await getPatient(tx, body.patientId);
      const [saved] = await tx<(typeof body)[]>`select patient_id, doctor_id, reason,
        (select bed_id from bed_stays where admission_id = admissions.id order by from_at, id limit 1) as bed_id from admissions where id = ${body.id}`;
      if (saved) {
        if ((["patientId", "bedId", "doctorId", "reason"] as const).some((k) => saved[k] !== body[k])) throw alreadySaved();
        return;
      }
      const [doctor] = await tx`select 1 from doctors d join staff f on f.id = d.staff_id
        where d.staff_id = ${body.doctorId} and f.role = 'doctor' and f.active and f.branch_id = ${me.branchId}`;
      if (!doctor) throw notFound("Doctor");
      const [live] = await tx`select 1 from admissions where patient_id = ${body.patientId} and discharged_at is null`;
      if (live) throw new AppError(409, "already_admitted", "This patient is already admitted");
      const { bedId, ...admission } = body;
      await tx`insert into admissions ${tx({ ...admission, branchId: me.branchId, admittedBy: me.id })}`;
      const rate = await takeBed(tx, me, bedId, body.id);
      await audit(tx, me.id, "admission.create", body.id, { patient: patientNo(number), dailyRate: formatDecimal(rate, 2) });
    });
    return reply.code(201).send({ id: body.id });
  });

  /** An admission that is still going on, held so nobody can move or discharge the patient meanwhile. */
  const lockAdmission = async (tx: Tx, me: Me, id: string) => {
    const [row] = await tx<{ patientId: string; summary: string; closed: boolean }[]>`select patient_id, summary, discharged_at is not null as closed
      from admissions where id = ${id} and branch_id = ${me.branchId} for update`;
    if (!row) throw notFound("Admission");
    return row;
  };

  app.post("/api/admissions/:id/move", { config: { permission: "admissions.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { bedId } = z.object({ bedId: z.uuid() }).parse(req.body);
    await sql.begin(async (tx) => {
      const { closed, patientId } = await lockAdmission(tx, req.me, id);
      if (closed) throw new AppError(409, "discharged", "This patient has been discharged");
      const [now] = await tx<{ bedId: string; rate: number }[]>`select bed_id, rate from bed_stays where admission_id = ${id} and to_at is null`;
      if (now!.bedId === bedId) return;
      await leaveBed(tx, id);
      const rate = await takeBed(tx, req.me, bedId, id);
      await audit(tx, req.me.id, "admission.move", id, {
        patient: patientNo((await getPatient(tx, patientId)).number), dailyRate: `${formatDecimal(now!.rate, 2)} → ${formatDecimal(rate, 2)}` });
    });
    return { id };
  });

  /** Frees the bed and puts the bed days on the bill. */
  app.post("/api/admissions/:id/discharge", { config: { permission: "medical.notes" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { summary } = z.object({ summary: text(10_000).min(1, "Write a summary first") }).parse(req.body);
    const { me } = req;
    await sql.begin(async (tx) => {
      const { closed, patientId, summary: saved } = await lockAdmission(tx, me, id);
      if (closed) {
        if (saved !== summary) throw new AppError(409, "discharged", "This patient has already been discharged. Add a note instead.");
        return;
      }
      await leaveBed(tx, id);
      const stays = (await loadStays(tx, [id]))(id);
      const lines = bedLines(stays, await clinicDay(tx));
      for (const line of lines) await addCharge(tx, me, { ...line, patientId, admissionId: id, kind: "bed" });
      await tx`update admissions set summary = ${summary}, discharged_by = ${me.id}, discharged_name = ${me.name}, discharged_at = now(),
        doctor_name = (select name from staff where id = doctor_id) where id = ${id}`;
      await audit(tx, me.id, "admission.discharge", id, {
        patient: patientNo((await getPatient(tx, patientId)).number), amount: lines.reduce((n, l) => n + mulDiv(l.price, l.qty, QTY), 0) });
    });
    return { id };
  });
}
