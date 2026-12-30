import { checkAccess, today } from "karobar-core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Clinic, openClinic, type Role, uuid } from "./clinic.ts";

let c: Clinic;
beforeAll(async () => { c = await openClinic(); });
afterAll(() => c.close());

const everyone = ["cashier", "manager", "nurse", "doctor"];
const desk = ["cashier", "manager"];
const care = ["nurse", "doctor"];

it("lets each role do its own job and no more, and keeps the owner out of medical records", async () => {
  const medical = {
    "GET /api/patients/:id/record": care, "POST /api/patients/:id/facts": care, "GET /api/visits/:id": care, "GET /api/admissions/:id": care,
    "POST /api/vitals": care, "POST /api/notes": care, "POST /api/admissions/:id/discharge": care,
    "PUT /api/visits/:id": ["doctor"], "POST /api/visits/:id/call": ["doctor"], "POST /api/visits/:id/put-back": ["doctor"], "POST /api/visits/:id/finish": ["doctor"],
    "POST /api/visits/:id/left": ["doctor"], "POST /api/visits/:id/take": ["doctor"], "POST /api/visits/:id/prescription": ["doctor"],
    "GET /api/lab": ["lab", "doctor"], "GET /api/lab/:id": ["lab", "doctor"], "POST /api/lab": ["doctor"], "POST /api/lab/:id/cancel": ["lab", "doctor"], "POST /api/lab/:id/result": ["lab"],
  };
  const problems = await checkAccess(c.shop, {
    ...medical,
    "GET /api/patients": everyone, "GET /api/patients/similar": everyone, "POST /api/patients": everyone, "GET /api/patients/:id": everyone, "PATCH /api/patients/:id": everyone,
    "GET /api/patients/:id/account": desk, "POST /api/patients/:id/pay": desk, "POST /api/patients/:id/charges": everyone, "POST /api/charges/:id/cancel": ["manager"], "POST /api/charges/:id/again": ["manager"],
    "GET /api/doctors": everyone, "PATCH /api/doctors/:id": [], "GET /api/queue": everyone, "GET /api/display": [...desk, "display"],
    "POST /api/appointments": desk, "POST /api/appointments/:id/arrive": desk, "POST /api/appointments/:id/leave": desk,
    "GET /api/beds": everyone, "POST /api/beds": [], "PATCH /api/beds/:id": [],
    "GET /api/admissions": everyone, "POST /api/admissions": ["manager", ...care], "POST /api/admissions/:id/move": ["manager", ...care],
    "GET /api/services": everyone, "POST /api/services": ["manager"], "POST /api/services/sort": ["manager"], "PATCH /api/services/:id": ["manager"],
    [`GET /api/access?${today()}`]: [], [`GET /api/access/pins?${today()}`]: [],
    // The core's own routes, for the roles this app adds.
    "GET /api/items": everyone, "POST /api/sales": desk, "GET /api/customers": desk, "GET /api/shift": desk,
    [`GET /api/sales?${today()}`]: desk, [`GET /api/reports?${today()}`]: ["manager"], [`GET /api/audit?${today()}`]: ["manager"],
  }, ["/api/patients", "/api/charges", "/api/doctors", "/api/queue", "/api/display", "/api/appointments", "/api/visits", "/api/vitals", "/api/notes", "/api/lab", "/api/beds",
    "/api/admissions", "/api/services", "/api/access"]);
  // checkAccess expects the owner to get in everywhere. These are the routes where this app says no.
  expect(problems.toSorted()).toEqual(Object.keys(medical).map((r) => `${r} answered 403 to owner`).toSorted());
  const me = (await c.ok(c.owner("GET", "/api/me"))).permissions as string[];
  expect(me.filter((p) => /^(medical|lab)\./.test(p))).toEqual([]);
  expect(me).toContain("staff.write");
});

describe("what reaches people who are not treating the patient", () => {
  /** One of these in every medical field, so a leak shows wherever it comes from. */
  const secret = (field: string) => `SECRET-${field}`;
  let patientId: string, appointmentId: string, admissionId: string, testId: string;
  beforeAll(async () => {
    const p = await c.patient({ name: "Kiran", phone: "0345 1212121" });
    patientId = p.id;
    ({ id: appointmentId } = await c.visit(p));
    await c.ok(c.nurse("POST", `/api/patients/${p.id}/facts`, { id: uuid(), since: null, bloodGroup: "AB-", allergies: secret("allergies"), conditions: secret("conditions") }));
    await c.ok(c.doctor("PUT", `/api/visits/${appointmentId}`, {
      version: 1, complaint: secret("complaint"), findings: secret("findings"), diagnosis: secret("diagnosis"), advice: secret("advice"), followUpOn: "2031-07-17",
      prescription: [{ medicine: secret("medicine"), dose: secret("dose"), often: secret("often"), days: 5, instructions: secret("instructions") }] }));
    await c.ok(c.nurse("POST", "/api/vitals", { id: uuid(), appointmentId, temperature: 1037 }));
    testId = uuid();
    await c.ok(c.doctor("POST", "/api/lab", { id: testId, appointmentId, itemId: c.ecg.id, note: secret("test-note") }));
    await c.ok(c.lab("POST", `/api/lab/${testId}/result`, { id: uuid(), text: secret("result"), since: null }));
    ({ id: admissionId } = await c.admit({ patientId, reason: secret("reason") }));
    await c.ok(c.nurse("POST", "/api/notes", { id: uuid(), admissionId, text: secret("nursing") }));
    await c.ok(c.doctor("POST", `/api/visits/${appointmentId}/finish`, { version: 2 }));
    await c.ok(c.doctor("POST", "/api/notes", { id: uuid(), appointmentId, text: secret("addendum") }));
    await c.ok(c.doctor("POST", `/api/visits/${appointmentId}/prescription`, { id: uuid(), since: null, advice: secret("corrected"), followUpOn: null, prescription: [] }));
    const closed = uuid();
    await c.ok(c.doctor("POST", "/api/lab", { id: closed, admissionId, itemId: c.ecg.id }));
    await c.ok(c.doctor("POST", `/api/lab/${closed}/cancel`, { reason: secret("closed") }));
    await c.ok(c.nurse("POST", `/api/admissions/${admissionId}/discharge`, { summary: secret("summary") }));
  });

  /** Every address a person of this role could ask for about this patient. */
  const everything = async (who: Role) => {
    const urls = ["/api/me", `/api/patients?q=Kiran`, `/api/patients/similar?name=Kiran&phone=03451212121`, `/api/patients/${patientId}`, `/api/patients/${patientId}/record`, `/api/patients/${patientId}/account`,
      "/api/queue", "/api/display", `/api/visits/${appointmentId}`, "/api/admissions", `/api/admissions/${admissionId}`, "/api/beds", "/api/lab", `/api/lab/${testId}`,
      "/api/customers?q=Kiran", `/api/customers/${patientId}`, "/api/services", `/api/sales?${today()}`, `/api/audit?${today()}`, `/api/reports?${today()}`, `/api/access?${today()}`, `/api/access/pins?${today()}`, "/api/lab?answered=1"];
    const answers = await Promise.all(urls.map(async (u) => [u, await c[who]("GET", u)] as const));
    return { text: JSON.stringify(answers.map(([, a]) => a.body)), of: Object.fromEntries(answers) };
  };

  it("has nothing medical in any answer to reception, a manager, the owner or the waiting room", async () => {
    for (const who of ["cashier", "manager", "owner", "display"] as const) {
      const { text, of } = await everything(who);
      expect(text.match(/SECRET-[\w-]+/g), who).toBeNull();
      expect(text, who).not.toMatch(/2031-07-17|AB-|1037|hasVitals|allergies|diagnosis|prescription|"summary"|"reason":"SECRET/);
      expect([of[`/api/patients/${patientId}/record`]!.status, of[`/api/visits/${appointmentId}`]!.status, of[`/api/lab/${testId}`]!.status]).toEqual([403, 403, 403]);
    }
    const { of } = await everything("cashier");
    expect(Object.keys(of[`/api/patients/${patientId}`]!.body).toSorted()).toEqual(["address", "birthDate", "birthYear", "emergencyName", "emergencyPhone", "id", "name", "number", "phone", "sex"]);
    expect(of[`/api/patients/${patientId}/account`]!.body.charges.map((x: { name: string }) => x.name)).toContain("Consultation");
  });

  it("gives the lab the test and nothing else from the record", async () => {
    const { text } = await everything("lab");
    expect([...new Set(text.match(/SECRET-[\w-]+/g))].toSorted()).toEqual([secret("result"), secret("test-note")]);
  });

  it("gives doctors and nurses the record, and no money", async () => {
    for (const who of ["doctor", "nurse"] as const) {
      const { text, of } = await everything(who);
      for (const f of ["allergies", "conditions", "complaint", "diagnosis", "medicine", "result", "reason", "summary", "nursing", "addendum", "corrected", "closed"]) expect(text, `${who} ${f}`).toContain(secret(f));
      expect(of[`/api/patients/${patientId}/account`]!.status).toBe(403);
      const row = of["/api/queue"]!.body.find((r: { id: string }) => r.id === appointmentId);
      for (const k of ["due", "paid", "phone"]) expect(row).not.toHaveProperty(k);
      expect(of["/api/admissions"]!.body.every((a: object) => !("due" in a))).toBe(true);
    }
  });

  it("never puts medical text in the activity log", async () => {
    const [log] = await c.sql<{ all: string }[]>`select string_agg(detail::text, ' ') as all from audit_log`;
    expect(log!.all).not.toMatch(/SECRET|2031-07-17|AB-/);
    expect(log!.all).toContain("P-");
  });

  it("doesn't let a manager write why a patient is admitted", async () => {
    const body = { id: uuid(), patientId: (await c.patient()).id, bedId: await c.bed(), doctorId: c.doctorId };
    expect((await c.manager("POST", "/api/admissions", { ...body, reason: "Chest pain" })).status).toBe(403);
    expect((await c.manager("POST", "/api/admissions", body)).status).toBe(201);
  });
});

it("keeps another branch's queue, beds, bills and lab apart, but shares the patient and their record", async () => {
  const v = await c.visit();
  const a = await c.admit();
  const testId = uuid();
  await c.ok(c.doctor("POST", "/api/lab", { id: testId, appointmentId: v.id, itemId: c.ecg.id }));
  const [charge] = await c.open(v.patientId);
  const city = await c.ok(c.owner("POST", "/api/branches", { name: "City" }));
  const move = (code: string, branchId: string) => c.ok(c.owner("PATCH", `/api/staff/${c.idOf(code)}`, { branchId }));
  for (const code of ["cashier2", "nurse", "lab", "display"]) await move(code, city.id);
  try {
    for (const [who, url] of [[c.cashier2, "/api/queue"], [c.cashier2, "/api/doctors"], [c.cashier2, "/api/beds"], [c.cashier2, "/api/admissions"], [c.lab, "/api/lab"], [c.display, "/api/display"]] as const) {
      expect((await who("GET", url)).body, url).toEqual([]);
    }
    const bed = { bedId: await c.bed() };
    for (const [who, url, body] of [
      [c.cashier2, `/api/appointments/${v.id}/leave`, { state: "cancelled" }], [c.cashier2, `/api/appointments/${v.id}/arrive`, undefined],
      [c.cashier2, "/api/appointments", { id: uuid(), patientId: v.patientId, doctorId: c.doctorId }],
      [c.nurse, "/api/vitals", { id: uuid(), appointmentId: v.id, pulse: 80 }], [c.nurse, "/api/notes", { id: uuid(), admissionId: a.id, text: "x" }],
      [c.nurse, `/api/admissions/${a.id}/move`, bed], [c.nurse, `/api/admissions/${a.id}/discharge`, { summary: "x" }],
      [c.nurse, "/api/admissions", { id: uuid(), patientId: v.patientId, doctorId: c.doctorId, ...bed }], [c.lab, `/api/lab/${testId}/result`, { id: uuid(), text: "x", since: null }],
      [c.lab, `/api/lab/${testId}/cancel`, { reason: "x" }],
    ] as const) expect((await who("POST", url, body)).status, url).toBe(404);
    expect((await c.lab("GET", `/api/lab/${testId}`)).status).toBe(404);
    expect((await c.cashier2("POST", `/api/patients/${v.patientId}/pay`, c.bill(150_000, [charge!]))).body.code).toBe("bill_changed");
    expect((await c.ok(c.cashier2("GET", `/api/patients/${v.patientId}/account`))).charges).toEqual([]);
    expect((await c.ok(c.nurse("GET", `/api/patients/${v.patientId}/record`))).visits).toHaveLength(1);
  } finally {
    for (const code of ["cashier2", "nurse", "lab", "display"]) await move(code, c.branchId);
  }
});
