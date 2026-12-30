import { randomUUID } from "node:crypto";
import { type Call, openShop, type Shop } from "karobar-core/testing";
import { product } from "../src/product.ts";
import { addDays, type Patient } from "../src/shared.ts";

export type Role = "owner" | "manager" | "cashier" | "cashier2" | "doctor" | "nurse" | "lab" | "display";
const roles: Role[] = ["owner", "manager", "cashier", "cashier2", "doctor", "nurse", "lab", "display"];

/** A clinic with one doctor (Rs 1,500, follow-up Rs 500 for 7 days), a second doctor, some services and everyone signed in. */
export async function openClinic() {
  const shop: Shop = await openShop(product);
  const who = Object.fromEntries(await Promise.all(roles.map(async (r) => [r, await shop.as(r)] as const))) as Record<Role, Call>;
  const { owner, manager, cashier } = who;
  const ok = async (res: ReturnType<Call>) => {
    const { status, body } = await res;
    if (status >= 300) throw new Error(`${status} ${JSON.stringify(body)}`);
    return body;
  };
  for (const c of [cashier, manager]) await ok(c("POST", "/api/shift/open", { openingFloat: 0 }));
  const branchId = (await ok(owner("GET", "/api/me"))).branchId as string;
  const staff = (await ok(owner("GET", "/api/staff"))) as { id: string; code: string }[];
  const idOf = (code: string) => staff.find((s) => s.code === code)!.id;
  const doctorId = idOf("doctor");
  const details = { speciality: "Child specialist", fee: 150_000, followUpFee: 50_000, followUpDays: 7 };
  await ok(owner("PATCH", `/api/doctors/${doctorId}`, details));
  const other = (await ok(owner("POST", "/api/staff", { code: "doctor2", name: "doctor2", role: "doctor", secret: "246810" }))).id as string;
  await ok(owner("PATCH", `/api/doctors/${other}`, { ...details, speciality: "Physician", fee: 200_000 }));
  const service = async (name: string, price: number, kind: string, over: object = {}) => (await ok(manager("POST", "/api/services", {
    name, price, kind, barcode: null, unit: "pc", cost: 0, taxRate: 0, reorderLevel: 0, trackStock: false, ...over }))) as { id: string };
  const [dressing, ecg, bloodCount, drip] = await Promise.all([service("Dressing", 40_000, "service"), service("ECG", 80_000, "test"), service("Blood count", 90_000, "test"),
    service("Drip 1 litre", 25_000, "medicine", { trackStock: true, stock: 50_000 })]);

  const patient = async (over: object = {}): Promise<Patient> => ok(cashier("POST", "/api/patients", {
    id: randomUUID(), name: `Patient ${randomUUID().slice(0, 6)}`, sex: "female", age: 30, ...over }));
  const walkIn = async (p: { id: string }, doctor = doctorId) => ok(cashier("POST", "/api/appointments", { id: randomUUID(), patientId: p.id, doctorId: doctor })) as Promise<{ id: string; token: number; day: string }>;
  /** A walk-in who is already with the doctor. */
  const visit = async (p?: { id: string }) => {
    const who_ = p ?? await patient();
    const a = await walkIn(who_);
    await ok(who.doctor("POST", `/api/visits/${a.id}/call`));
    return { ...a, patientId: who_.id };
  };
  const bed = async (rate = 200_000, ward = "General ward") => (await ok(owner("POST", "/api/beds", { ward, name: randomUUID().slice(0, 6), rate }))).id as string;
  const admit = async (over: object = {}) => {
    const body = { id: randomUUID(), patientId: "", bedId: "", doctorId, reason: "", ...over };
    body.patientId ||= (await patient()).id;
    body.bedId ||= await bed();
    await ok(who.nurse("POST", "/api/admissions", body));
    return body;
  };
  const account = async (patientId: string) => ok(cashier("GET", `/api/patients/${patientId}/account`));
  /** Pays for these charges in cash, or for everything open. */
  const bill = (total: number, chargeIds: string[], over: object = {}) => ({ id: randomUUID(), expectedTotal: total, chargeIds, payments: [{ method: "cash", tendered: total }], ...over });
  const open = async (patientId: string) => ((await account(patientId)).charges as { id: string; saleId: string | null; cancelledAt: string | null }[]).filter((c) => !c.saleId && !c.cancelledAt).map((c) => c.id);
  const today = (await shop.sql<{ day: string }[]>`select (now() at time zone 'Asia/Karachi')::date::text as day`)[0]!.day;

  /** A finished visit on an earlier day, straight into the database. */
  const pastVisit = async (patientId: string, daysAgo: number, over: { followUp?: boolean; state?: string; doctorId?: string } = {}) => {
    const { state = "done", followUp = false } = over;
    const id = randomUUID();
    await shop.sql`insert into appointments ${shop.sql({
      id, branchId, patientId, doctorId: over.doctorId ?? doctorId, day: addDays(today, -daysAgo), token: 1000 + Math.floor(Math.random() * 1e8),
      state, followUp, createdBy: doctorId, closedAt: ["done", "cancelled"].includes(state) ? new Date() : null })}`;
    if (state !== "missed" && state !== "cancelled") await shop.sql`insert into charges ${shop.sql({
      id: randomUUID(), branchId, patientId, appointmentId: id, kind: "consultation", name: "Consultation", qty: 1000, price: 150_000, addedBy: doctorId, addedName: "doctor" })}`;
    return id;
  };
  /** Gives money back for everything on a sale, as a manager does on the Sales page. */
  const refund = async (sale: { id: string; lines: { id: string; qty: number }[] }) => ok(manager("POST", `/api/sales/${sale.id}/refund`, {
    id: randomUUID(), method: "cash", reason: "Mistake", lines: sale.lines.map((l) => ({ lineId: l.id, qty: l.qty })) }));
  return { shop, sql: shop.sql, ...who, ok, idOf, branchId, doctorId, other, details, dressing: dressing!, ecg: ecg!, bloodCount: bloodCount!, drip: drip!,
    patient, walkIn, visit, bed, admit, account, bill, open, today, pastVisit, refund, close: shop.close };
}
export type Clinic = Awaited<ReturnType<typeof openClinic>>;
export const uuid = randomUUID;
export const blank = { complaint: "", findings: "", diagnosis: "", advice: "", followUpOn: null, prescription: [] };
