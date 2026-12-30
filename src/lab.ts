import type { FastifyInstance } from "fastify";
import { can, mulDiv, QTY } from "karobar-core/shared";
import { alreadySaved, AppError, audit, type Db, idParam, notFound, type Tx } from "karobar-core/server";
import { z } from "zod";
import { addCharge, itemForCharge } from "./billing.ts";
import { logAccess, logList, text, unpaid } from "./common.ts";
import { LAB_PAGE, type LabRow, type LabTest, type Note, type Patient, patientNo, type Test } from "./shared.ts";
import { stillOpen } from "./visits.ts";

/** Results newest first, each kept: a correction is added, never written over. */
const resultsOf = async (sql: Db | Tx, ids: string[]) => {
  const rows = await sql<(Note & { testId: string })[]>`select r.test_id, r.id, r.at, r.staff_name, r.text
    from test_results r where r.test_id = any(${ids}::uuid[]) order by r.position desc`;
  return (id: string): Note[] => rows.filter((r) => r.testId === id).map((r) => { const { testId: _, ...result } = r; return result; });
};

export async function loadTests(sql: Db | Tx, parent: "appointment_id" | "admission_id", ids: string[]): Promise<(Test & { parentId: string })[]> {
  const tests = await sql<(Omit<Test, "results"> & { parentId: string })[]>`select t.${sql(parent)} as parent_id, t.id, t.name, t.note, t.ordered_at, t.ordered_name as ordered_by, t.cancelled_at, t.cancelled_name as cancelled_by, t.cancel_reason
    from tests t where t.${sql(parent)} = any(${ids}::uuid[]) order by t.position`;
  const results = await resultsOf(sql, tests.map((t) => t.id));
  return tests.map((t) => ({ ...t, results: results(t.id) }));
}

type Row = Omit<LabRow, "patient"> & { position: number } & Omit<Patient, "id" | "name"> & { patientId: string; patientName: string };
const rowOf = (row: Row): LabRow => {
  const { position: _, patientId, patientName, number, phone, sex, birthYear, birthDate, ...rest } = row;
  return { ...rest, patient: { id: patientId, name: patientName, number, phone, sex, birthYear, birthDate } };
};
const rows = (sql: Db | Tx) => sql`t.id, t.name, t.note, t.position, t.ordered_at, t.ordered_name as ordered_by, h.sale_line_id is not null and h.refunded_at is null as paid, h.refunded_at is not null as refunded,
    (select max(at) from test_results where test_id = t.id) as answered_at,
    coalesce((select coalesce(y.ward, e.ward) || ', ' || coalesce(y.bed, e.name) from bed_stays y join beds e on e.id = y.bed_id where y.admission_id = t.admission_id order by y.from_at desc limit 1), '') as place,
    p.id as patient_id, c.name as patient_name, p.number, c.phone, p.sex, p.birth_year, p.birth_date::text
  from tests t join charges h on h.id = t.charge_id join patients p on p.id = t.patient_id join customers c on c.id = p.id`;

export function labRoutes(app: FastifyInstance, sql: Db): void {
  /** One page of tests waiting for a result, newest first, or of the last week's answers. Newest first, so an old test nobody closed can't push
   * a new one off the page. A doctor sees the ones they ordered. Never the results. */
  app.get("/api/lab", { config: { permission: "lab.read" } }, async (req) => {
    const { answered, skip } = z.object({ answered: z.literal("1").optional(), skip: z.coerce.number().int().min(0).max(1_000_000).default(0) }).parse(req.query);
    await logList(sql, req.me);
    return (await sql<Row[]>`select * from (select ${rows(sql)} where t.branch_id = ${req.me.branchId} and t.cancelled_at is null
        ${can(req.me, "lab.write") ? sql`` : sql`and t.ordered_by = ${req.me.id}`}) t
      where ${answered ? sql`answered_at > now() - interval '7 days' order by answered_at desc, position desc` : sql`answered_at is null order by position desc`}
      limit ${LAB_PAGE} offset ${skip}`).map(rowOf);
  });

  const getTest = async (db: Db | Tx, branchId: string, id: string): Promise<LabTest> => {
    const [row] = await db<Row[]>`select ${rows(db)} where t.id = ${id} and t.branch_id = ${branchId} and t.cancelled_at is null`;
    if (!row) throw notFound("Test");
    return { ...rowOf(row), results: (await resultsOf(db, [id]))(id) };
  };

  app.get("/api/lab/:id", { config: { permission: "lab.read" } }, async (req) => {
    const test = await getTest(sql, req.me.branchId, idParam.parse(req.params).id);
    await logAccess(sql, req.me, test.patient.id);
    return test;
  });

  /** A doctor orders a test. It goes to the lab and on the patient's bill together. */
  app.post("/api/lab", { config: { permission: "medical.write" } }, async (req, reply) => {
    const body = z.object({
      id: z.uuid(), itemId: z.uuid(), note: text(500).default(""), appointmentId: z.uuid().nullable().default(null), admissionId: z.uuid().nullable().default(null),
    }).refine((b) => (b.appointmentId === null) !== (b.admissionId === null), "Choose a visit or an admission").parse(req.body);
    const { me } = req;
    await sql.begin(async (tx) => {
      const { patientId, doctorId } = await stillOpen(tx, me, body);
      if (body.appointmentId && doctorId !== me.id) throw notFound("Visit");
      const [saved] = await tx<(typeof body)[]>`select item_id, note, appointment_id, admission_id from tests where id = ${body.id}`;
      if (saved) {
        if ((["itemId", "note", "appointmentId", "admissionId"] as const).some((k) => saved[k] !== body[k])) throw alreadySaved();
        return;
      }
      const item = await itemForCharge(tx, body.itemId, "test");
      const { appointmentId, admissionId, itemId } = body;
      const chargeId = await addCharge(tx, me, { patientId, appointmentId, admissionId, itemId, kind: "item", qty: QTY, ...item });
      await tx`insert into tests ${tx({ ...body, branchId: me.branchId, patientId, chargeId, name: item.name, orderedBy: me.id, orderedName: me.name })}`;
    });
    return reply.code(201).send({ id: body.id });
  });

  /** Closes a test that won't be done: ordered by mistake, or the patient never came. Any doctor or the lab may, also after the visit is finished.
   * It comes off the bill unless it is already paid. Then the desk sees that a refund is due. */
  app.post("/api/lab/:id/cancel", { config: { permission: "lab.read" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { reason } = z.object({ reason: text(300).min(1, "Give a reason") }).parse(req.body);
    await sql.begin(async (tx) => {
      // Waits for a result that is being saved, and only then looks.
      await tx`select 1 from tests where id = ${id} for update`;
      const [test] = await tx<{ chargeId: string; cancelled: boolean; answered: boolean; number: number }[]>`
        select charge_id, (select number from patients where id = tests.patient_id) as number, cancelled_at is not null as cancelled, exists (select from test_results where test_id = tests.id) as answered
        from tests where id = ${id} and branch_id = ${req.me.branchId}`;
      if (!test) throw notFound("Test");
      if (test.cancelled) return;
      if (test.answered) throw new AppError(409, "answered", "The lab has already answered this test");
      const [off] = await tx<{ price: number; qty: number }[]>`update charges h set cancelled_at = now() where h.id = ${test.chargeId} and ${unpaid(tx)} returning h.price, h.qty`;
      await tx`update tests set cancelled_at = now(), cancelled_name = ${req.me.name}, cancel_reason = ${reason} where id = ${id}`;
      await audit(tx, req.me.id, "test.cancel", id, { patient: patientNo(test.number), ...(off ? { amount: mulDiv(off.price, off.qty, QTY) } : {}) });
    });
    return { ok: true };
  });

  app.post("/api/lab/:id/result", { config: { permission: "lab.write" } }, async (req, reply) => {
    const { id: testId } = idParam.parse(req.params);
    const { since, ...body } = z.object({ id: z.uuid(), text: text(10_000).min(1, "Write the result first"), /** The newest result this person has seen. */ since: z.uuid().nullable() }).parse(req.body);
    const test = await sql.begin(async (tx) => {
      // Waits for a doctor who is cancelling this test, so a result can't land on a cancelled one.
      await tx`select 1 from tests where id = ${testId} and branch_id = ${req.me.branchId} for update`;
      await getTest(tx, req.me.branchId, testId);
      const [saved] = await tx<{ testId: string; text: string }[]>`select test_id, text from test_results where id = ${body.id}`;
      if (saved) {
        if (saved.testId !== testId || saved.text !== body.text) throw alreadySaved();
      } else {
        const [last] = await tx<{ id: string }[]>`select id from test_results where test_id = ${testId} order by position desc limit 1`;
        // Without this the second of two people would silently correct the first.
        if ((last?.id ?? null) !== since) throw new AppError(409, "result_changed", "Someone else just answered this test. Read their result first. If yours is still needed, send it as a correction.");
        await tx`insert into test_results ${tx({ ...body, testId, staffId: req.me.id, staffName: req.me.name })}`;
      }
      return getTest(tx, req.me.branchId, testId);
    });
    await logAccess(sql, req.me, test.patient.id);
    return reply.code(201).send(test);
  });
}
