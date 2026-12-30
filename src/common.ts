import type { FastifyInstance } from "fastify";
import { can, type Me } from "karobar-core/shared";
import { AppError, type Db, getSettings, notFound, type Tx } from "karobar-core/server";
import { z } from "zod";
import { type Billable, dueFor, type Facts, type Patient } from "./shared.ts";

/** Permissions that show or change medical records. Only doctors, nurses and the lab have any of them. */
const medical = ["medical.read", "medical.notes", "medical.write", "lab.read", "lab.write"];

/**
 * The core lets the owner do everything any role may. Running a clinic is no reason to read its patients' records,
 * so this takes the medical permissions away again: from every route, and from what the screens are told.
 */
export function keepOwnerOut(app: FastifyInstance): void {
  app.addHook("onRequest", async (req) => {
    if (req.me?.role !== "owner") return;
    req.me = { ...req.me, permissions: req.me.permissions.filter((p) => !medical.includes(p)) };
    const needed = req.routeOptions.config.permission;
    if (needed && medical.includes(needed)) throw new AppError(403, "forbidden", "Your role does not allow this");
  });
}

export const text = (max: number) => z.string().trim().max(max);
/** Today by the clinic's clock, not the server's. */
export const todaySql = (sql: Db | Tx) => sql`(now() at time zone (select timezone from settings))::date`;
export async function clinicDay(sql: Db | Tx): Promise<string> {
  const [row] = await sql<{ day: string }[]>`select ${todaySql(sql)}::text as day`;
  return row!.day;
}

/** Notes that this person opened this patient's medical record. Await it before sending anything medical. */
export async function logAccess(sql: Db | Tx, me: Me, patientId: string): Promise<void> {
  await sql`insert into access_log ${sql({ staffId: me.id, staffName: me.name, role: me.role, patientId })} on conflict do nothing`;
}
/** The lab's list names many patients at once. One line a day says that this person looked at it. */
export async function logList(sql: Db, me: Me): Promise<void> {
  await sql`insert into access_log (staff_id, staff_name, role, hour) values (${me.id}, ${me.name}, ${me.role}, ${todaySql(sql)}::timestamp) on conflict do nothing`;
}

/** Who a patient is, from `patients p join customers c`. */
export const identity = (sql: Db | Tx) => sql`p.id, p.number, c.name, c.phone, p.sex, p.birth_year, p.birth_date::text`;
export const patientJoin = (sql: Db | Tx) => sql`patients p join customers c on c.id = p.id`;
export async function getPatient(sql: Db | Tx, id: string): Promise<Patient> {
  const [patient] = await sql<Patient[]>`select ${identity(sql)} from ${patientJoin(sql)} where p.id = ${id}`;
  if (!patient) throw notFound("Patient");
  return patient;
}
export async function latestFacts(sql: Db | Tx, patientId: string): Promise<Facts | null> {
  const [facts] = await sql<Facts[]>`select m.id, m.blood_group, m.allergies, m.conditions, m.staff_name, m.at
    from medical_facts m where m.patient_id = ${patientId} order by m.position desc limit 1`;
  return facts ?? null;
}

/** Charges nobody has paid or cancelled. */
export const unpaid = (sql: Db | Tx) => sql`h.sale_line_id is null and h.cancelled_at is null`;
/** What is still to pay for each of these visits or admissions. */
export async function dueBy(sql: Db | Tx, parent: "appointment_id" | "admission_id", ids: string[]): Promise<(id: string) => number> {
  const open = await sql<(Billable & { parentId: string })[]>`select h.${sql(parent)} as parent_id, h.item_id, h.name, h.unit, h.qty, h.price, h.tax_rate
    from charges h where h.${sql(parent)} = any(${ids}::uuid[]) and ${unpaid(sql)}`;
  const { pricesIncludeTax } = await getSettings(sql);
  const by = Map.groupBy(open, (line) => line.parentId);
  return (id) => dueFor(by.get(id) ?? [], pricesIncludeTax);
}
export const takesMoney = (me: Me) => can(me, "patients.bill");

/** What changed, for the activity log: { phone: "0300 → 0301" }. */
export function changes(before: object, after: object): Record<string, string> {
  const was = new Map(Object.entries(before));
  const show = (v: unknown) => (v === null || v === undefined || v === "" ? "–" : String(v));
  return Object.fromEntries(Object.entries(after).filter(([k, v]) => was.get(k) !== v).map(([k, v]) => [k, `${show(was.get(k))} → ${show(v)}`]));
}
