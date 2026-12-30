import type { FastifyInstance } from "fastify";
import { can, type Me, mulDiv, QTY } from "karobar-core/shared";
import { alreadySaved, AppError, audit, type Db, idParam, notFound, type Tx } from "karobar-core/server";
import { z } from "zod";
import { addCharge } from "./billing.ts";
import { clinicDay, dueBy, getPatient, takesMoney, todaySql, unpaid } from "./common.ts";
import { type DisplayRow, type Doctor, isFollowUp, patientNo, type QueueRow, type State } from "./shared.ts";

/** Where someone stands in line: by token, or behind the last person who was waiting when they were called and weren't there. */
export const place = (sql: Db | Tx) => sql`coalesce(a.behind_day, a.day), coalesce(a.behind_token, a.token)`;
const callOrder = (sql: Db | Tx) => sql`${place(sql)}, a.put_back_at nulls first, a.token`;
/** The doctor who has this patient now. */
export const doctorOf = (sql: Db | Tx) => sql`coalesce(a.taken_by, a.doctor_id)`;
/** True for a visit whose doctor no longer sees patients here. `f` is that doctor. */
export const leftBehind = (sql: Db | Tx) => sql`(f.role <> 'doctor' or not f.active or f.branch_id <> a.branch_id)`;
/** True once there is anything in a visit besides its fee. */
export const written = (sql: Db | Tx) => sql`(exists (select from visits v where v.appointment_id = a.id and v.version > 1) or exists (select from vitals v where v.appointment_id = a.id)
  or exists (select from tests t where t.appointment_id = a.id) or exists (select from charges g where g.appointment_id = a.id and g.kind = 'item' and (g.given or g.cancelled_at is null)))`;

interface Held { id: string; patientId: string; doctorId: string; day: string; state: State; followUp: boolean }
/** Holds an appointment still, so two people can't take its next step at the same moment. */
export async function lockAppointment(tx: Tx, me: Me, id: string): Promise<Held> {
  const [row] = await tx<Held[]>`select a.id, a.patient_id, ${doctorOf(tx)} as doctor_id, a.day::text, a.state, a.follow_up from appointments a
    where a.id = ${id} and a.branch_id = ${me.branchId} for update`;
  if (!row) throw notFound("Appointment");
  return row;
}

const fees = async (tx: Tx, me: Me, doctorId: string) => {
  const [doctor] = await tx<Doctor[]>`select d.staff_id as id, f.name, d.speciality, d.fee, d.follow_up_fee, d.follow_up_days
    from doctors d join staff f on f.id = d.staff_id where d.staff_id = ${doctorId} and f.role = 'doctor' and f.active and f.branch_id = ${me.branchId}`;
  if (!doctor) throw notFound("Doctor");
  return doctor;
};

/** The patient is here: opens the visit for the nurse and the doctor, and puts the right fee on the bill. */
async function arrive(tx: Tx, me: Me, a: Omit<Held, "state">): Promise<void> {
  const doctor = await fees(tx, me, a.doctorId);
  const standing = tx`h.kind = 'consultation' and h.cancelled_at is null and h.refunded_at is null`;
  // They paid, left before the doctor saw them, and are back.
  const [fee] = await tx`select 1 from charges h where h.appointment_id = ${a.id} and ${standing}`;
  const [last] = await tx<{ day: string | null }[]>`select max(a.day)::text as day from appointments a
    where a.patient_id = ${a.patientId} and ${doctorOf(tx)} = ${a.doctorId} and a.id <> ${a.id} and a.day <= ${a.day} and a.state in ('with_doctor', 'done') and not a.follow_up
      and exists (select from charges h where h.appointment_id = a.id and ${standing})`;
  const followUp = fee ? a.followUp : isFollowUp(last!.day, a.day, doctor.followUpDays);
  await tx`update appointments set state = 'waiting', arrived_at = now(), follow_up = ${followUp}, called_at = null, put_back_at = null, behind_day = null, behind_token = null where id = ${a.id}`;
  await tx`insert into visits (appointment_id) values (${a.id}) on conflict do nothing`;
  if (!fee) await addCharge(tx, me, {
    patientId: a.patientId, appointmentId: a.id, kind: "consultation", name: followUp ? "Follow-up visit" : "Consultation",
    unit: "", qty: QTY, price: followUp ? doctor.followUpFee : doctor.fee, taxRate: 0,
  });
}

/** They won't be seen. A fee that isn't paid yet comes off the bill, and the log says how much. */
export async function takeOut(tx: Tx, me: Me, a: Held, state: "cancelled" | "missed"): Promise<void> {
  const lines = await tx<{ price: number; qty: number }[]>`update charges h set cancelled_at = now() where h.appointment_id = ${a.id} and h.kind = 'consultation' and ${unpaid(tx)} returning h.price, h.qty`;
  await tx`update appointments set state = ${state}, closed_at = ${state === "cancelled" ? tx`now()` : null} where id = ${a.id}`;
  const due = lines.reduce((n, l) => n + mulDiv(l.price, l.qty, QTY), 0);
  const { number } = await getPatient(tx, a.patientId);
  await audit(tx, me.id, `appointment.${state}`, a.id, { patient: patientNo(number), ...(due > 0 ? { amount: due } : {}) });
}

const inLine = (sql: Db | Tx) => sql`a.state in ('waiting', 'with_doctor')`;
/** Refuses a second place in line with one doctor, also when the first one is left from an earlier day. */
async function onlyOnce(tx: Tx, a: { id: string; patientId: string; doctorId: string; day: string }, here: boolean): Promise<void> {
  const [live] = await tx<{ day: string }[]>`select a.day::text from appointments a where a.patient_id = ${a.patientId} and ${doctorOf(tx)} = ${a.doctorId} and a.id <> ${a.id}
    and ((a.day = ${a.day} and (a.state = 'booked' or ${inLine(tx)})) ${here ? tx`or (a.day < ${a.day} and ${inLine(tx)})` : tx``}) limit 1`;
  if (live && live.day < a.day) throw new AppError(409, "still_waiting", "This patient is still in the queue from an earlier day. Use that token, or take it out first.");
  if (live) throw new AppError(409, "already_booked", "This patient already has a token from this doctor for that day");
}

export function queueRoutes(app: FastifyInstance, sql: Db): void {
  /** One day's appointments. Today's also has whoever is still in line from an earlier day, such as after midnight.
   * A doctor gets only their own, and patients whose doctor has left the clinic. */
  app.get("/api/queue", { config: { permission: "queue.read" } }, async (req) => {
    const { day } = z.object({ day: z.iso.date().optional() }).parse(req.query);
    const { me } = req;
    const today = await clinicDay(sql);
    const doctor = can(me, "medical.write");
    const rows = await sql<QueueRow[]>`select a.id, a.token, a.state, a.day::text, to_char(a.starts, 'HH24:MI') as starts, a.follow_up, a.arrived_at, a.put_back_at,
        a.patient_id, c.name as patient_name, p.number as patient_number, f.id as doctor_id, f.name as doctor_name
        ${takesMoney(me) ? sql`, c.phone,
          exists (select from charges h where h.appointment_id = a.id and h.kind = 'consultation' and h.sale_line_id is not null and h.refunded_at is null) as paid` : sql``}
        ${can(me, "queue.write") ? sql`, (a.called_at is not null or ${written(sql)}) as started` : sql``}
        ${doctor ? sql`, ${leftBehind(sql)} as left_behind` : sql``}
        ${can(me, "medical.read") ? sql`, exists (select from vitals v where v.appointment_id = a.id) as has_vitals` : sql``}
      from appointments a join patients p on p.id = a.patient_id join customers c on c.id = p.id join staff f on f.id = ${doctorOf(sql)}
      where a.branch_id = ${me.branchId} and (a.day = ${day ?? today} ${(day ?? today) === today ? sql`or (a.day < ${today} and ${inLine(sql)})` : sql``})
        ${doctor ? sql`and (f.id = ${me.id} or (${leftBehind(sql)} and ${inLine(sql)}))` : sql``}
      order by f.name, f.id, ${callOrder(sql)}`;
    if (!takesMoney(me)) return rows;
    const due = await dueBy(sql, "appointment_id", rows.map((r) => r.id));
    return rows.map((r) => ({ ...r, due: due(r.id) }));
  });

  /** For the waiting room. Tokens and doctors only: anyone can read this screen. */
  app.get("/api/display", { config: { permission: "display.read" } }, async (req) => {
    // Twelve hours keeps a late clinic on the screen after midnight, and a visit nobody closed off it the next morning.
    const theirs = sql`${doctorOf(sql)} = f.id and a.branch_id = f.branch_id and (a.day = ${todaySql(sql)} or (${inLine(sql)} and coalesce(a.called_at, a.arrived_at) > now() - interval '12 hours'))`;
    return sql<DisplayRow[]>`
      select f.name as doctor_name, d.speciality,
        (select a.token from appointments a where ${theirs} and a.state = 'with_doctor' order by a.called_at desc limit 1) as now,
        array(select a.token from appointments a where ${theirs} and a.state = 'waiting' order by ${callOrder(sql)} limit 4) as next
      from doctors d join staff f on f.id = d.staff_id
      where f.role = 'doctor' and f.active and f.branch_id = ${req.me.branchId}
        and exists (select from appointments a where ${theirs} and a.state in ('booked', 'waiting', 'with_doctor', 'done')) order by f.name, f.id`;
  });

  /** Books a day and time, or adds a walk-in who is waiting now. Either way they get the doctor's next token for that day. */
  app.post("/api/appointments", { config: { permission: "queue.write" } }, async (req, reply) => {
    const body = z.object({
      id: z.uuid(), patientId: z.uuid(), doctorId: z.uuid(), /** Both empty for a walk-in. */
      day: z.iso.date().nullable().default(null), starts: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 17:30").nullable().default(null),
    }).refine((b) => (b.day === null) === (b.starts === null), "A booking needs a day and a time").parse(req.body);
    const { me } = req;
    const saved = await sql.begin(async (tx) => {
      await fees(tx, me, body.doctorId);
      await getPatient(tx, body.patientId);
      const today = await clinicDay(tx);
      const day = body.day ?? today;
      if (day < today) throw new AppError(422, "past_day", "Choose today or a later day");
      if (Date.parse(day) - Date.parse(today) > 366 * 86_400_000) throw new AppError(422, "far_day", "Choose a day within a year");
      // Everyone who wants a token from this doctor waits here for their turn.
      await tx`insert into token_counters (doctor_id, day) values (${body.doctorId}, ${day}) on conflict do nothing`;
      await tx`select 1 from token_counters where doctor_id = ${body.doctorId} and day = ${day} for update`;
      const find = async () => (await tx<{ id: string; token: number; state: State; patientId: string; doctorId: string; day: string; starts: string | null }[]>`
        select id, token, state, patient_id, doctor_id, day::text, to_char(starts, 'HH24:MI') as starts from appointments where id = ${body.id}`)[0];
      const earlier = await find();
      if (earlier) {
        if (earlier.patientId !== body.patientId || earlier.doctorId !== body.doctorId || earlier.starts !== body.starts || (body.day && earlier.day !== body.day)) throw alreadySaved();
        return earlier;
      }
      await onlyOnce(tx, { ...body, day }, body.day === null);
      const [next] = await tx<{ last: number }[]>`update token_counters set last = last + 1 where doctor_id = ${body.doctorId} and day = ${day} returning last`;
      const appointment = { id: body.id, patientId: body.patientId, doctorId: body.doctorId, day };
      await tx`insert into appointments ${tx({ ...appointment, branchId: me.branchId, starts: body.starts, token: next!.last, state: "booked", createdBy: me.id })}`;
      if (body.day === null) await arrive(tx, me, { ...appointment, followUp: false });
      return find();
    });
    return reply.code(201).send(saved);
  });

  app.post("/api/appointments/:id/arrive", { config: { permission: "queue.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    return sql.begin(async (tx) => {
      const a = await lockAppointment(tx, req.me, id);
      if (a.state === "waiting") return { state: a.state };
      if (a.state !== "booked" && a.state !== "missed") throw new AppError(409, "queue_changed", "This has changed on another screen. Look at the queue again.");
      if (a.day !== await clinicDay(tx)) throw new AppError(409, "other_day", "This booking is for another day. Add them as a walk-in instead.");
      await onlyOnce(tx, a, true);
      await arrive(tx, req.me, a);
      return { state: "waiting" };
    });
  });

  /** The patient cancelled, or never came. Not once the visit has started, or a visit and its bill could be made to vanish. Not while a fee is paid either. */
  app.post("/api/appointments/:id/leave", { config: { permission: "queue.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { state } = z.object({ state: z.enum(["cancelled", "missed"]) }).parse(req.body);
    return sql.begin(async (tx) => {
      const a = await lockAppointment(tx, req.me, id);
      if (a.state === state) return { state };
      if (a.state !== "booked" && a.state !== "waiting" && !(a.state === "missed" && state === "cancelled")) {
        throw new AppError(409, "queue_changed", "This has changed on another screen. Look at the queue again.");
      }
      const [started] = await tx`select 1 from appointments a where a.id = ${id} and a.state = 'waiting' and (a.called_at is not null or ${written(tx)})`;
      if (started) throw new AppError(409, "started", "This visit has already started, so only a doctor can close it");
      const [paid] = await tx`select 1 from charges where appointment_id = ${id} and sale_line_id is not null and refunded_at is null limit 1`;
      if (paid) throw new AppError(409, "paid", "The fee is already paid. Once a manager has refunded it, you can cancel this.");
      await takeOut(tx, req.me, a, state);
      return { state };
    });
  });
}
