import { today } from "karobar-core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Patient } from "../src/shared.ts";
import { type Clinic, openClinic, uuid } from "./clinic.ts";

let c: Clinic;
beforeAll(async () => { c = await openClinic(); });
afterAll(() => c.close());

describe("patients", () => {
  it("is a core customer with a number, found by number, name or phone", async () => {
    const p = await c.patient({ name: "Hina Raza", phone: "0300 7654321", birthDate: "1994-05-06", age: null });
    expect(p).toMatchObject({ birthDate: "1994-05-06", birthYear: 1994 });
    expect((await c.ok(c.cashier("GET", `/api/customers/${p.id}`))).customer.name).toBe("Hina Raza");
    for (const q of [`P-${p.number}`, `p${p.number}`, String(p.number), "hina", "0300765", "+92 300 7654321", "923007654321"]) {
      expect((await c.ok(c.cashier("GET", `/api/patients?q=${encodeURIComponent(q)}`))).map((x: Patient) => x.id), q).toContain(p.id);
    }
    expect((await c.ok(c.cashier("GET", `/api/patients?q=${p.number}`)))[0].id).toBe(p.id);
    expect(await c.ok(c.cashier("GET", "/api/patients?q=%25"))).toEqual([]);
  });

  it("turns an age into a birth year by the clinic's calendar, and wants one or the other", async () => {
    expect(await c.patient({ age: 40 })).toMatchObject({ birthDate: null, birthYear: Number(c.today.slice(0, 4)) - 40 });
    const body = { id: uuid(), name: "X", sex: "male" };
    for (const [over, status] of [[{}, 400], [{ age: 3, birthDate: "2020-01-01" }, 400], [{ birthDate: "2999-01-01" }, 422], [{ age: 131 }, 400], [{ age: 3, sex: "x" }, 400]] as const) {
      expect((await c.cashier("POST", "/api/patients", { ...body, ...over })).status).toBe(status);
    }
  });

  it("asks before adding someone who may already be here, but not for their family", async () => {
    const p = await c.patient({ name: "Muhammad Bilal", phone: "0321-1112223" });
    const again = { id: uuid(), name: "Mohd Bilal", phone: "+923211112223", sex: "male", age: 30 };
    expect((await c.cashier("POST", "/api/patients", again)).body.code).toBe("maybe_duplicate");
    const similar = await c.ok(c.cashier("GET", `/api/patients/similar?name=Mohd%20Bilal&phone=${encodeURIComponent(again.phone)}`));
    expect(similar.map((x: Patient) => x.id)).toEqual([p.id]);
    expect((await c.cashier("GET", `/api/customers?q=Mohd%20Bilal`)).body).toEqual([]);
    expect((await c.cashier("POST", "/api/patients", { ...again, someoneElse: true })).status).toBe(201);
    expect((await c.cashier("POST", "/api/patients", { ...again, id: uuid(), name: "Sara Bilal" })).status).toBe(201);
  });

  it("adds a patient once when the answer got lost", async () => {
    const body = { id: uuid(), name: "Nadia", phone: "0333 5556667", sex: "female", age: 22 };
    const tries = await Promise.all([1, 2, 3].map(() => c.cashier("POST", "/api/patients", body)));
    expect(tries.map((t) => t.status)).toEqual([201, 201, 201]);
    expect(new Set(tries.map((t) => t.body.number)).size).toBe(1);
    expect((await c.cashier("POST", "/api/patients", { ...body, name: "Nadia Aslam" })).body.code).toBe("already_saved");
  });

  it("logs a changed name or phone, with what it was", async () => {
    const p = await c.patient({ name: "Omar", phone: "0300 1" });
    await c.ok(c.cashier("PATCH", `/api/patients/${p.id}`, { phone: "0300 2" }));
    const [log] = await c.sql`select detail from audit_log where action = 'patient.update' and entity_id = ${p.id}`;
    expect(log!.detail).toMatchObject({ patient: `P-${p.number}`, phone: "0300 1 → 0300 2" });
    expect(log!.detail).not.toHaveProperty("name");
  });

  it("changes only what was sent, so two people can correct different things", async () => {
    const p = await c.patient({ name: "Sadia", phone: "0300 1", birthDate: "1990-02-03", age: null });
    const edit = (over: object) => c.cashier("PATCH", `/api/patients/${p.id}`, over);
    await c.ok(edit({ phone: "0300 2" }));
    expect(await c.ok(edit({ address: "Mall Road" }))).toMatchObject({ name: "Sadia", phone: "0300 2", address: "Mall Road", birthDate: "1990-02-03" });
    expect(await c.ok(edit({ age: 20 }))).toMatchObject({ birthDate: null, birthYear: Number(c.today.slice(0, 4)) - 20 });
    expect((await edit({ age: 20, birthDate: "1990-02-03" })).status).toBe(400);
  });

  it("can't be removed by a manager, because nobody could find, treat or bill them", async () => {
    const p = await c.patient({ name: "Stays Here" });
    expect(await c.manager("PATCH", `/api/customers/${p.id}`, { active: false })).toMatchObject({ status: 409, body: { message: expect.stringContaining("This is a patient") } });
    expect((await c.ok(c.doctor("GET", "/api/patients?q=Stays"))).map((x: Patient) => x.id)).toEqual([p.id]);
    const shop = { id: uuid(), name: "Only a customer" };
    await c.ok(c.manager("POST", "/api/customers", shop));
    await c.ok(c.manager("PATCH", `/api/customers/${shop.id}`, { active: false }));
  });

  it("comes with an address in a search, to tell namesakes apart", async () => {
    await c.patient({ name: "Twin Name", address: "Model Town" });
    await c.patient({ name: "Twin Name", address: "Gulberg" });
    expect((await c.ok(c.cashier("GET", "/api/patients?q=Twin"))).map((x: { address: string }) => x.address).toSorted()).toEqual(["Gulberg", "Model Town"]);
  });
});

describe("allergies and conditions", () => {
  const facts = (over: object = {}) => ({ id: uuid(), since: null, bloodGroup: "B+", allergies: "Penicillin", conditions: "", ...over });
  it("keeps every version, and never lets two people overwrite each other", async () => {
    const { id } = await c.patient();
    const url = `/api/patients/${id}/facts`;
    const tries = await Promise.all([c.nurse("POST", url, facts()), c.doctor("POST", url, facts({ allergies: "Aspirin" }))]);
    expect(tries.map((t) => t.status).toSorted()).toEqual([201, 409]);
    const saved = tries.find((t) => t.status === 201)!.body;
    const next = facts({ since: saved.id, allergies: "None known" });
    for (let i = 0; i < 2; i++) expect((await c.doctor("POST", url, next)).status).toBe(201);
    expect((await c.doctor("POST", url, { ...next, allergies: "Dust" })).body.code).toBe("already_saved");
    expect((await c.doctor("GET", `/api/patients/${id}/record`)).body.facts).toMatchObject({ allergies: "None known", staffName: "doctor" });
    expect((await c.sql`select 1 from medical_facts where patient_id = ${id}`).length).toBe(2);
    await expect(c.sql`update medical_facts set allergies = '' where patient_id = ${id}`).rejects.toThrow("append-only");
  });
});

describe("the access log", () => {
  it("notes who opened whose record, once an hour, and shows it to the owner only", async () => {
    const p = await c.patient({ name: "Private Person" });
    for (let i = 0; i < 3; i++) await c.ok(c.doctor("GET", `/api/patients/${p.id}/record`));
    await Promise.all([1, 2, 3].map(() => c.nurse("GET", `/api/patients/${p.id}/record`)));
    await c.cashier("GET", `/api/patients/${p.id}/account`);
    const mine = async () => (await c.ok(c.owner("GET", `/api/access?${today()}`))).filter((r: { patientNumber: number }) => r.patientNumber === p.number);
    expect((await mine()).map((r: { staffName: string }) => r.staffName).toSorted()).toEqual(["doctor", "nurse"]);
    // An hour later the same person is noted again.
    await c.sql`insert into access_log (staff_id, staff_name, role, patient_id, at, hour) values (${c.doctorId}, 'doctor', 'doctor', ${p.id}, now() - interval '1 hour', date_trunc('hour', now()) - interval '1 hour')`;
    await c.ok(c.doctor("GET", `/api/patients/${p.id}/record`));
    expect(await c.sql`select 1 from access_log where patient_id = ${p.id} and staff_id = ${c.doctorId}`).toHaveLength(2);
    await expect(c.sql`delete from access_log`).rejects.toThrow("append-only");
    expect((await c.manager("GET", `/api/access?${today()}`)).status).toBe(403);
  });
  it("keeps the name and the role someone had then", async () => {
    const p = await c.patient({ name: "Role Test" });
    const { id } = await c.ok(c.owner("POST", "/api/staff", { code: "changer", name: "Before", role: "nurse", secret: "246810" }));
    await c.ok((await c.shop.as("changer"))("GET", `/api/patients/${p.id}/record`));
    await c.ok(c.owner("PATCH", `/api/staff/${id}`, { name: "After", role: "cashier" }));
    expect((await c.ok(c.owner("GET", `/api/access?${today()}`))).find((r: { patientNumber: number }) => r.patientNumber === p.number)).toMatchObject({ staffName: "Before", role: "nurse" });
  });
  it("notes once a day that someone looked at the lab's list", async () => {
    for (let i = 0; i < 3; i++) await c.ok(c.lab("GET", "/api/lab"));
    const rows = (await c.ok(c.owner("GET", `/api/access?${today()}`))).filter((r: { staffName: string; patientName: string | null }) => r.staffName === "lab" && r.patientName === null);
    expect(rows).toHaveLength(1);
  });
  it("lists PINs that somebody else changed", async () => {
    const { id } = await c.ok(c.owner("POST", "/api/staff", { code: "pin", name: "Pin Changed", role: "doctor", secret: "246810" }));
    await c.ok(c.owner("PATCH", `/api/staff/${id}`, { secret: "135791" }));
    await c.ok(c.owner("PATCH", `/api/staff/${id}`, { name: "Pin Changed" }));
    expect((await c.ok(c.owner("GET", `/api/access/pins?${today()}`))).filter((r: { staffName: string }) => r.staffName === "Pin Changed")).toEqual([
      { id: expect.any(Number), at: expect.any(String), staffName: "Pin Changed", changedBy: "owner" }]);
  });
  it("is written for visits, tests and admissions too, and not when nothing was shown", async () => {
    const seen = async (id: string, staff: string) => (await c.sql`select 1 from access_log where patient_id = ${id} and staff_id = ${c.idOf(staff)}`).length;
    const v = await c.visit();
    expect(await seen(v.patientId, "nurse")).toBe(0);
    await c.ok(c.nurse("GET", `/api/visits/${v.id}`));
    expect(await seen(v.patientId, "nurse")).toBe(1);
    const testId = uuid();
    await c.ok(c.doctor("POST", "/api/lab", { id: testId, itemId: c.ecg.id, appointmentId: v.id }));
    await c.ok(c.lab("GET", "/api/lab"));
    expect(await seen(v.patientId, "lab")).toBe(0);
    await c.ok(c.lab("GET", `/api/lab/${testId}`));
    expect(await seen(v.patientId, "lab")).toBe(1);
    const a = await c.admit();
    await c.ok(c.nurse("GET", `/api/admissions/${a.id}`));
    expect(await seen(a.patientId, "nurse")).toBe(1);
    await c.owner("GET", `/api/admissions/${a.id}`);
    expect(await seen(a.patientId, "owner")).toBe(0);
  });
});
