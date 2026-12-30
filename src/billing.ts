import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { can, type Customer, MAX_QTY, type Me, mulDiv, QTY } from "karobar-core/shared";
import { alreadySaved, AppError, audit, billInput, charge, type Db, idParam, notFound, type OnSale, type Tx } from "karobar-core/server";
import { z } from "zod";
import { loadAdmissions } from "./admissions.ts";
import { getPatient, text, unpaid } from "./common.ts";
import { doctorOf } from "./queue.ts";
import { type Account, billLines, type Charge, patientNo } from "./shared.ts";

const columns = (sql: Db | Tx) => sql`h.id, h.item_id, h.name, h.unit, h.qty, h.price, h.tax_rate,
  h.added_at, h.added_name as added_by, h.cancelled_at, l.sale_id, s.number as sale_number, h.refunded_at is not null as refunded,
  h.sale_line_id is not null and h.refunded_at is null and exists (select from tests t where t.charge_id = h.id and t.cancelled_at is not null) as undone,
  exists (select from charges n where n.replaces = h.id) as billed_again`;
const from = (sql: Db | Tx) => sql`charges h left join sale_lines l on l.id = h.sale_line_id left join sales s on s.id = l.sale_id`;

interface NewCharge {
  id?: string; patientId: string; appointmentId?: string | null; admissionId?: string | null; stayId?: string;
  replaces?: string;
  kind: "consultation" | "item" | "bed"; itemId?: string | null; name: string; unit: string; qty: number; price: number; taxRate: number;
}
/** Puts something on the patient's bill. Everything the clinic charges for goes through here, and is paid in one place. */
export async function addCharge(tx: Tx, me: Me, { id = randomUUID(), ...line }: NewCharge): Promise<string> {
  await tx`insert into charges ${tx({ id, branchId: me.branchId, addedBy: me.id, addedName: me.name, given: line.kind === "item" && can(me, "medical.notes"), ...line })}`;
  return id;
}

/** Marks what a refund gave back in full, so it stops showing as paid and can be billed again. */
export const onSale: OnSale = async (tx, sale) => {
  if (!sale.refundOf) return;
  await tx`update charges h set refunded_at = now() from sale_lines l where l.sale_id = ${sale.refundOf} and l.id = h.sale_line_id and h.refunded_at is null
    and (select -sum(r.qty) from sale_lines r where r.refund_of_line = l.id) >= l.qty`;
};

/** An item from the list at today's price. */
export async function itemForCharge(tx: Tx, itemId: string, kind?: "test") {
  const [item] = await tx<{ name: string; unit: string; price: number; taxRate: number }[]>`
    select i.name, i.unit, i.price, i.tax_rate from items i left join item_kinds k on k.item_id = i.id
    where i.id = ${itemId} and i.active ${kind ? tx`and k.kind = ${kind}` : tx``}`;
  if (!item) throw notFound(kind ? "Test" : "Item");
  return item;
}

/** The admission a patient is in now, in this branch. */
export async function liveAdmission(tx: Tx, me: Me, patientId: string): Promise<string | null> {
  const [row] = await tx<{ id: string }[]>`select id from admissions
    where patient_id = ${patientId} and branch_id = ${me.branchId} and discharged_at is null for share`;
  return row?.id ?? null;
}

/** Holds a line and its test still. The test first, as the lab does, so the two can't wait for each other.
 * On its own, because a query that waited for a lock still sees everything else as it was before. */
const holdCharge = async (tx: Tx, id: string) => {
  await tx`select 1 from tests where charge_id = ${id} for update`;
  await tx`select 1 from charges where id = ${id} for update`;
};

export function billingRoutes(app: FastifyInstance, sql: Db): void {
  /** Everything reception needs about one patient: what to pay, what was paid, appointments, and the bed they are in. */
  app.get("/api/patients/:id/account", { config: { permission: "patients.bill" } }, async (req): Promise<Account> => {
    const { id } = idParam.parse(req.params);
    await getPatient(sql, id);
    const [[customer], charges, appointments, admissions] = await Promise.all([
      sql<Customer[]>`select id, name, phone, address, note, credit_limit, active, customer_balance(id) as balance from customers where id = ${id}`,
      // shortcut: everything still to pay and the newest 200 that are settled, add paging when a patient's history gets longer than that
      sql<Charge[]>`select ${columns(sql)} from ${from(sql)} where h.patient_id = ${id} and h.branch_id = ${req.me.branchId} and ((${unpaid(sql)}) or h.id in (
        select x.id from charges x where x.patient_id = ${id} and x.branch_id = ${req.me.branchId} and (x.sale_line_id is not null or x.cancelled_at is not null) order by x.position desc limit 200))
        order by h.position desc`,
      sql<Account["appointments"]>`
        select a.id, a.day::text, to_char(a.starts, 'HH24:MI') as starts, a.token, a.state, d.name as doctor_name
        from appointments a join staff d on d.id = ${doctorOf(sql)}
        where a.patient_id = ${id} and a.branch_id = ${req.me.branchId} order by a.day desc, a.token desc limit 50`,
      loadAdmissions(sql, req.me, sql`d.patient_id = ${id} and d.discharged_at is null`),
    ]);
    return { customer: customer!, charges: [...charges], appointments: [...appointments], admission: admissions[0] ?? null };
  });

  /** Adds a service or a medicine that was given. During an admission it goes on the bill for the stay. */
  app.post("/api/patients/:id/charges", { config: { permission: "charges.add" } }, async (req, reply) => {
    const { id: patientId } = idParam.parse(req.params);
    const body = z.object({ id: z.uuid(), itemId: z.uuid(), qty: z.int().min(1).max(MAX_QTY), appointmentId: z.uuid().nullable().default(null) }).parse(req.body);
    await sql.begin(async (tx) => {
      // Held until the end, so two tries with one id take turns.
      await tx`select 1 from patients where id = ${patientId} for no key update`;
      await getPatient(tx, patientId);
      const [saved] = await tx<(typeof body & { patientId: string })[]>`select patient_id, item_id, qty, appointment_id from charges where id = ${body.id}`;
      if (saved) {
        if (saved.patientId !== patientId || saved.itemId !== body.itemId || saved.qty !== body.qty || saved.appointmentId !== body.appointmentId) throw alreadySaved();
        return;
      }
      if (body.appointmentId) {
        const [visit] = await tx`select 1 from appointments where id = ${body.appointmentId} and patient_id = ${patientId} and branch_id = ${req.me.branchId}
          and state in ('waiting', 'with_doctor', 'done')`;
        if (!visit) throw notFound("Visit");
      }
      const admissionId = body.appointmentId ? null : await liveAdmission(tx, req.me, patientId);
      await addCharge(tx, req.me, { ...body, ...(await itemForCharge(tx, body.itemId)), patientId, admissionId, kind: "item" });
    });
    return reply.code(201).send({ id: body.id });
  });

  /** Takes something off the bill before it is paid. Only a manager may, so a fee can't be pocketed and wiped. */
  app.post("/api/charges/:id/cancel", { config: { permission: "charges.cancel" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { reason } = z.object({ reason: text(200).min(1, "Give a reason") }).parse(req.body);
    await sql.begin(async (tx) => {
      await holdCharge(tx, id);
      const [line] = await tx<{ price: number; qty: number; paid: boolean; cancelled: boolean; number: number }[]>`
        select h.price, h.qty, h.sale_line_id is not null as paid, h.cancelled_at is not null as cancelled,
          (select number from patients where id = h.patient_id) as number
        from charges h where h.id = ${id} and h.branch_id = ${req.me.branchId}`;
      if (!line) throw notFound("Charge");
      if (line.paid) throw new AppError(409, "paid", "This is already paid. Refund it on the Sales page instead.");
      if (line.cancelled) return;
      await tx`update charges set cancelled_at = now() where id = ${id}`;
      // A test nobody will pay for shouldn't be done either. The record says why it wasn't.
      await tx`update tests set cancelled_at = now(), cancelled_name = ${req.me.name}, cancel_reason = 'Taken off the bill'
        where charge_id = ${id} and cancelled_at is null and not exists (select from test_results r where r.test_id = tests.id)`;
      // Not which test or treatment it was: managers read this log, and it is kept for good.
      await audit(tx, req.me.id, "charge.cancel", id, { patient: patientNo(line.number), amount: mulDiv(line.price, line.qty, QTY), reason });
    });
    return { ok: true };
  });

  /** Puts a refunded line back on the bill, once, when the refund was a mistake or it has to be paid another way. */
  app.post("/api/charges/:id/again", { config: { permission: "charges.cancel" } }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { me } = req;
    const newId = await sql.begin(async (tx) => {
      type Line = Omit<NewCharge, "id" | "replaces"> & { refunded: boolean; again: string | null; off: boolean; number: number };
      await holdCharge(tx, id);
      const [line] = await tx<Line[]>`select h.patient_id, h.appointment_id, h.admission_id, h.stay_id, h.kind, h.item_id, h.name, h.unit, h.qty, h.price, h.tax_rate,
          h.refunded_at is not null as refunded, (select n.id from charges n where n.replaces = h.id) as again, (select number from patients where id = h.patient_id) as number,
          (h.kind = 'consultation' and (select state in ('cancelled', 'missed') from appointments where id = h.appointment_id)) or exists (select from tests t where t.charge_id = h.id and t.cancelled_at is not null) as off
        from charges h where h.id = ${id} and h.branch_id = ${me.branchId}`;
      if (!line) throw notFound("Charge");
      const { refunded, again, off, number, ...fresh } = line;
      if (again) return again;
      if (!refunded) throw new AppError(409, "not_refunded", "Only something that was refunded can be billed again");
      if (off) throw new AppError(409, "not_done", "This was cancelled, so it can't be billed again");
      const made = await addCharge(tx, me, { ...fresh, replaces: id });
      await tx`update tests set charge_id = ${made} where charge_id = ${id}`;
      await audit(tx, me.id, "charge.again", id, { patient: patientNo(number), amount: mulDiv(line.price, line.qty, QTY) });
      return made;
    });
    return reply.code(201).send({ id: newId });
  });

  app.post("/api/patients/:id/pay", { config: { permission: "patients.bill" } }, async (req, reply) => {
    const { id: patientId } = idParam.parse(req.params);
    const { chargeIds, ...bill } = z.object({ ...billInput, chargeIds: z.array(z.uuid()).min(1).max(2000) }).parse(req.body);
    const sale = await sql.begin(async (tx) => {
      const patient = await getPatient(tx, patientId);
      await tx`select 1 from charges where id = any(${chargeIds}::uuid[]) and patient_id = ${patientId} and branch_id = ${req.me.branchId} order by id for update`;
      const lines = await tx<Charge[]>`select ${columns(tx)} from ${from(tx)}
        where h.id = any(${chargeIds}::uuid[]) and h.patient_id = ${patientId} and h.branch_id = ${req.me.branchId} order by h.position`;
      // A line already on this very bill means the first try worked and its answer got lost.
      const open = lines.filter((l) => !l.cancelledAt && (l.saleId === null || l.saleId === bill.id));
      if (open.length !== new Set(chargeIds).size) throw new AppError(409, "bill_changed", "This bill has changed. Check it and try again.");
      const { sale: made, isNew } = await charge(tx, req.me, { ...bill, customerId: patientId, lines: billLines(open), settles: { patient: patientId, charges: open.map((l) => l.id) }, note: patientNo(patient.number) });
      if (isNew) for (const [i, l] of open.entries()) await tx`update charges set sale_line_id = ${made.lines[i]!.id} where id = ${l.id}`;
      return made;
    });
    return reply.code(201).send(sale);
  });
}
