import type { FastifyInstance } from "fastify";
import { alreadySaved, AppError, audit, type Db, dayRange, getSettings, idParam, inDays, notFound, type Tx } from "karobar-core/server";
import { z } from "zod";
import { loadCharts } from "./admissions.ts";
import { changes, clinicDay, getPatient, identity, latestFacts, logAccess, patientJoin, text } from "./common.ts";
import { written } from "./queue.ts";
import { ACCESS_PAGE, type AccessRow, bloodGroups, type FoundPatient, type MedicalRecord, type PatientDetails, patientNo, type PinChange, sexes, similarName } from "./shared.ts";
import { loadVisits } from "./visits.ts";

const fields = {
  name: text(120).min(1), phone: text(40), address: text(200), sex: z.enum(sexes), birthDate: z.iso.date(), age: z.int().min(0).max(130),
  emergencyName: text(120), emergencyPhone: text(40),
};
const person = z.object({
  ...fields, phone: fields.phone.default(""), address: fields.address.default(""), birthDate: fields.birthDate.nullable().default(null), age: fields.age.nullable().default(null),
  emergencyName: fields.emergencyName.default(""), emergencyPhone: fields.emergencyPhone.default(""),
});
const oneBirth = (b: { birthDate: string | null; age: number | null }) => (b.birthDate === null) !== (b.age === null);
const needsBirth = "Give a birth date, or an age if it isn't known";

/** Turns an approximate age into a birth year, which stays right as the years pass. */
async function birth(tx: Tx, { birthDate, age }: { birthDate: string | null; age: number | null }) {
  const today = await clinicDay(tx);
  if (birthDate && (birthDate > today || birthDate < "1880")) throw new AppError(422, "bad_birth", "Check the birth date");
  return { birthDate, birthYear: birthDate ? Number(birthDate.slice(0, 4)) : Number(today.slice(0, 4)) - age! };
}

const details = (sql: Db | Tx) => sql`${identity(sql)}, c.address, p.emergency_name, p.emergency_phone`;
async function getDetails(sql: Db | Tx, id: string): Promise<PatientDetails> {
  const [patient] = await sql<PatientDetails[]>`select ${details(sql)} from ${patientJoin(sql)} where p.id = ${id}`;
  if (!patient) throw notFound("Patient");
  return patient;
}

const found = (sql: Db | Tx) => sql`${identity(sql)}, c.address`;
/** People with the same phone number and a name that sounds the same. */
async function lookalikes(sql: Db | Tx, who: { name: string; phone: string }): Promise<FoundPatient[]> {
  // shortcut: reads every patient's phone number, add an index on phone_key(phone) past about 100,000 patients
  const same = await sql<FoundPatient[]>`select ${found(sql)} from ${patientJoin(sql)}
    where length(phone_key(${who.phone})) >= 7 and phone_key(c.phone) = phone_key(${who.phone}) order by p.number limit 50`;
  return same.filter((p) => similarName(p.name, who.name));
}

export function patientRoutes(app: FastifyInstance, sql: Db): void {
  app.get("/api/patients", { config: { permission: "patients.read" } }, async (req) => {
    const { q } = z.object({ q: text(80).default("") }).parse(req.query);
    const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const number = Number(/^(?:p-?)?(\d{1,9})$/i.exec(q)?.[1] ?? 0);
    const phone = /^[\d\s+()-]+$/.test(q) ? q : "";
    return sql<FoundPatient[]>`select ${found(sql)} from ${patientJoin(sql)}
      where (p.number = ${number} or c.name ilike ${like}
        or (phone_key(${phone}) <> '' and phone_key(c.phone) like '%' || phone_key(${phone}) || '%'))
      order by (p.number = ${number}) desc, ${q ? sql`c.name` : sql`p.number desc`} limit 50`;
  });

  app.get("/api/patients/similar", { config: { permission: "patients.write" } }, async (req) =>
    lookalikes(sql, z.object({ name: text(120).min(1), phone: text(40) }).parse(req.query)));

  app.post("/api/patients", { config: { permission: "patients.write" } }, async (req, reply) => {
    const { id, someoneElse, ...body } = person.extend({
      id: z.uuid(), /** The person at the desk has looked at the similar patients. */ someoneElse: z.boolean().default(false),
    }).refine(oneBirth, needsBirth).parse(req.body);
    const patient = await sql.begin(async (tx) => {
      const { birthDate, birthYear } = await birth(tx, body);
      const { name, phone, address, sex, emergencyName, emergencyPhone } = body;
      const added = await tx`insert into customers ${tx({ id, name, phone, address })} on conflict (id) do nothing returning id`;
      if (added.length === 0) {
        const saved = await getDetails(tx, id);
        const sent = { name, phone, address, sex, birthDate, birthYear, emergencyName, emergencyPhone };
        if (Object.entries(sent).some(([k, v]) => saved[k as keyof PatientDetails] !== v)) throw alreadySaved();
        return saved;
      }
      if (!someoneElse && (await lookalikes(tx, body)).length > 0) {
        throw new AppError(409, "maybe_duplicate", "A patient with this phone number and a similar name is already here");
      }
      await tx`insert into patients ${tx({ id, sex, birthDate, birthYear, emergencyName, emergencyPhone, createdBy: req.me.id })}`;
      const created = await getDetails(tx, id);
      await audit(tx, req.me.id, "patient.create", id, { name, patient: patientNo(created.number) });
      return created;
    });
    return reply.code(201).send(patient);
  });

  app.get("/api/patients/:id", { config: { permission: "patients.read" } }, async (req) => getDetails(sql, idParam.parse(req.params).id));

  /** Only what is sent changes, so a form that was open a while can't undo a colleague's correction. */
  app.patch("/api/patients/:id", { config: { permission: "patients.write" } }, async (req) => {
    const { id } = idParam.parse(req.params);
    const { birthDate, age, ...body } = z.object(fields).partial().refine((b) => b.birthDate === undefined || b.age === undefined, needsBirth).parse(req.body);
    return sql.begin(async (tx) => {
      await tx`select 1 from customers where id = ${id} for no key update`;
      const before = await getDetails(tx, id);
      const { name, phone, address, sex, emergencyName, emergencyPhone } = { ...before, ...body };
      const born = birthDate === undefined && age === undefined ? {} : await birth(tx, { birthDate: birthDate ?? null, age: age ?? null });
      await tx`update customers set ${tx({ name, phone, address })} where id = ${id}`;
      await tx`update patients set ${tx({ sex, emergencyName, emergencyPhone, ...born })} where id = ${id}`;
      const after = await getDetails(tx, id);
      const changed = changes(before, after);
      if (Object.keys(changed).length > 0) await audit(tx, req.me.id, "patient.update", id, { patient: patientNo(after.number), ...changed });
      return after;
    });
  });

  // ---- The medical record

  app.get("/api/patients/:id/record", { config: { permission: "medical.read" } }, async (req): Promise<MedicalRecord> => {
    const { id } = idParam.parse(req.params);
    const patient = await getDetails(sql, id);
    await logAccess(sql, req.me, id);
    const [facts, visits, admissions] = await Promise.all([
      latestFacts(sql, id),
      loadVisits(sql, sql`a.patient_id = ${id} and (a.state in ('with_doctor', 'done') or ${written(sql)})`),
      loadCharts(sql, sql`d.patient_id = ${id}`),
    ]);
    return { patient, facts, visits, admissions };
  });

  /** Blood group, allergies and long-term conditions. Every change is kept, with who made it. */
  app.post("/api/patients/:id/facts", { config: { permission: "medical.notes" } }, async (req, reply) => {
    const { id: patientId } = idParam.parse(req.params);
    const { since, ...body } = z.object({
      id: z.uuid(), /** The entry this one was written over. */ since: z.uuid().nullable(),
      bloodGroup: z.enum(["", ...bloodGroups]), allergies: text(1000), conditions: text(2000),
    }).parse(req.body);
    const facts = await sql.begin(async (tx) => {
      await tx`select 1 from patients where id = ${patientId} for no key update`;
      await getPatient(tx, patientId);
      const now = await latestFacts(tx, patientId);
      if (now?.id === body.id) {
        if (now.bloodGroup !== body.bloodGroup || now.allergies !== body.allergies || now.conditions !== body.conditions) throw alreadySaved();
        return now;
      }
      if ((now?.id ?? null) !== since) throw new AppError(409, "facts_changed", "Someone else just changed this. Close it, look at the new version, and try again.");
      await tx`insert into medical_facts ${tx({ ...body, patientId, staffId: req.me.id, staffName: req.me.name })}`;
      return latestFacts(tx, patientId);
    });
    return reply.code(201).send(facts);
  });

  // ---- Who opened whose record

  app.get("/api/access", { config: { permission: "access.read" } }, async (req) => {
    const query = dayRange.extend({ before: z.coerce.number().int().min(1).optional() }).parse(req.query);
    const { timezone } = await getSettings(sql);
    return sql<AccessRow[]>`select l.id, l.at, l.staff_name, l.role, c.name as patient_name, p.number as patient_number
      from (select * from access_log where ${inDays(sql, query, timezone)} ${query.before ? sql`and id < ${query.before}` : sql``}
        order by id desc limit ${ACCESS_PAGE}) l
      left join patients p on p.id = l.patient_id left join customers c on c.id = p.id order by l.id desc`;
  });

  /** PINs that somebody else changed. Whoever did it could have signed in as that person and read records under their name. */
  app.get("/api/access/pins", { config: { permission: "access.read" } }, async (req) => {
    const query = dayRange.parse(req.query);
    const { timezone } = await getSettings(sql);
    return sql<PinChange[]>`select l.id, l.at, f.name as staff_name, b.name as changed_by from audit_log l join staff f on f.id::text = l.entity_id join staff b on b.id = l.staff_id
      where ${inDays(sql, query, timezone, "l.at")} and l.action = 'staff.update' and l.detail ? 'secret' and l.staff_id::text <> l.entity_id order by l.id desc limit 100`;
  });
}
