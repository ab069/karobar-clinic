import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { blank, type Clinic, openClinic, uuid } from "./clinic.ts";

let c: Clinic;
beforeAll(async () => { c = await openClinic(); });
afterAll(() => c.close());

const text = { ...blank, complaint: "Fever for 3 days", diagnosis: "Viral fever", advice: "Rest", followUpOn: "2030-01-05",
  prescription: [{ medicine: "Paracetamol 500 mg", dose: "1 tablet", often: "Three times a day", days: 3, instructions: "After food" }] };
const read = async (id: string) => c.ok(c.doctor("GET", `/api/visits/${id}`));

describe("writing a visit", () => {
  it("saves everything, and answers a retry of the same save", async () => {
    const v = await c.visit();
    for (let i = 0; i < 2; i++) expect(await c.ok(c.doctor("PUT", `/api/visits/${v.id}`, { ...text, version: 1 }))).toEqual({ version: 2 });
    expect(await read(v.id)).toMatchObject({ ...text, version: 2, savedBy: "doctor", state: "with_doctor", patient: { id: v.patientId }, facts: null });
    expect((await c.doctor("PUT", `/api/visits/${v.id}`, { ...text, followUpOn: "2030-02-30", version: 2 })).status).toBe(400);
    expect((await c.doctor("PUT", `/api/visits/${v.id}`, { ...text, prescription: [{ ...text.prescription[0], medicine: " " }], version: 2 })).status).toBe(400);
  });

  it("never lets two screens overwrite each other", async () => {
    const v = await c.visit();
    const tries = await Promise.all(["One", "Two", "Three"].map((complaint) => c.doctor("PUT", `/api/visits/${v.id}`, { ...blank, complaint, version: 1 })));
    expect(tries.map((t) => t.body.code ?? t.body.version).toSorted()).toEqual([2, "visit_changed", "visit_changed"]);
    const saved = await read(v.id);
    expect(["One", "Two", "Three"][tries.findIndex((t) => t.status === 200)]).toBe(saved.complaint);
  });

  it("can't be finished over words the doctor hasn't seen, however close the two come", async () => {
    for (let i = 0; i < 5; i++) {
      const v = await c.visit();
      const [save, finish] = await Promise.all([c.doctor("PUT", `/api/visits/${v.id}`, { ...text, version: 1 }), c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 1 })]);
      const now = await read(v.id);
      if (save.status === 200) {
        expect([finish.body.code, now.finishedAt, now.complaint]).toEqual(["visit_changed", null, text.complaint]);
      } else {
        expect([save.body.code, finish.status, now.complaint]).toEqual(["visit_finished", 200, ""]);
        expect(now.finishedAt).not.toBeNull();
      }
    }
  });

  it("locks once finished, in the database too, and takes dated notes after that", async () => {
    const v = await c.visit();
    await c.ok(c.doctor("PUT", `/api/visits/${v.id}`, { ...text, version: 1 }));
    expect((await c.doctor("POST", "/api/notes", { id: uuid(), appointmentId: v.id, text: "Too early" })).body.code).toBe("visit_open");
    for (let i = 0; i < 2; i++) await c.ok(c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 2 }));
    expect((await c.doctor("PUT", `/api/visits/${v.id}`, { ...text, advice: "Changed", version: 2 })).body.code).toBe("visit_finished");
    expect((await c.nurse("POST", "/api/vitals", { id: uuid(), appointmentId: v.id, pulse: 80 })).body.code).toBe("visit_finished");
    expect((await c.doctor("POST", "/api/lab", { id: uuid(), appointmentId: v.id, itemId: c.ecg.id })).body.code).toBe("visit_finished");
    await expect(c.sql`update visits set diagnosis = 'x' where appointment_id = ${v.id}`).rejects.toThrow("can no longer be changed");
    await expect(c.sql`update visits set finished_at = null where appointment_id = ${v.id}`).rejects.toThrow("can no longer be changed");
    await expect(c.sql`delete from visits where appointment_id = ${v.id}`).rejects.toThrow("append-only");

    const note = { id: uuid(), appointmentId: v.id, text: "Weight was 14 kg, not 41." };
    for (let i = 0; i < 2; i++) expect((await c.doctor("POST", "/api/notes", note)).status).toBe(201);
    expect((await c.doctor("POST", "/api/notes", { ...note, text: "Other" })).body.code).toBe("already_saved");
    expect((await c.nurse("POST", "/api/notes", { ...note, id: uuid() })).status).toBe(403);
    expect((await read(v.id)).notes).toEqual([expect.objectContaining({ text: note.text, staffName: "doctor", at: expect.any(String) })]);
    await expect(c.sql`update notes set text = 'x' where id = ${note.id}`).rejects.toThrow("append-only");
  });
});

describe("what was given", () => {
  it("stays in the record whatever happens to the bill, and has only what the people treating the patient added", async () => {
    const v = await c.visit();
    const add = (who: typeof c.nurse, itemId: string) => c.ok(who("POST", `/api/patients/${v.patientId}/charges`, { id: uuid(), itemId, qty: 1_000, appointmentId: v.id }));
    const drip = await add(c.nurse, c.drip.id);
    const paid = await add(c.doctor, c.dressing.id);
    await c.ok(c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 1 }));
    await add(c.cashier, c.dressing.id);
    await c.ok(c.manager("POST", `/api/charges/${drip.id}/cancel`, { reason: "Discount" }));
    await c.refund(await c.ok(c.cashier("POST", `/api/patients/${v.patientId}/pay`, c.bill(40_000, [paid.id]))));
    await c.ok(c.manager("POST", `/api/charges/${paid.id}/again`));
    expect((await read(v.id)).used).toEqual([
      { id: drip.id, name: "Drip 1 litre", unit: "pc", qty: 1_000, at: expect.any(String), staffName: "nurse", offBill: true },
      { id: paid.id, name: "Dressing", unit: "pc", qty: 1_000, at: expect.any(String), staffName: "doctor", offBill: false }]);
  });
});

describe("a corrected prescription", () => {
  it("is what gets printed, with who and when, and the first one stays", async () => {
    const v = await c.visit();
    await c.ok(c.doctor("PUT", `/api/visits/${v.id}`, { ...text, version: 1 }));
    const url = `/api/visits/${v.id}/prescription`;
    const right = { id: uuid(), since: null, advice: "Rest", followUpOn: null, prescription: [{ ...text.prescription[0]!, dose: "Half a tablet" }] };
    expect((await c.doctor("POST", url, right)).body.code).toBe("visit_open");
    await c.ok(c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 2 }));
    expect((await c.nurse("POST", url, right)).status).toBe(403);
    for (let i = 0; i < 2; i++) expect((await c.doctor("POST", url, right)).status).toBe(201);
    expect((await c.doctor("POST", url, { ...right, advice: "x" })).body.code).toBe("already_saved");
    expect((await c.doctor("POST", url, { ...right, id: uuid() })).body.code).toBe("sheet_changed");
    const seen = await read(v.id);
    expect(seen.prescription[0].dose).toBe("1 tablet");
    expect(seen.corrections).toEqual([{ id: right.id, at: expect.any(String), staffName: "doctor", advice: "Rest", followUpOn: null, prescription: right.prescription }]);
    await expect(c.sql`update prescription_corrections set advice = 'x'`).rejects.toThrow("append-only");
  });
});

it("keeps the names that were true when a visit was finished", async () => {
  const v = await c.visit();
  await c.ok(c.nurse("POST", "/api/vitals", { id: uuid(), appointmentId: v.id, pulse: 80 }));
  await c.ok(c.doctor("PUT", `/api/visits/${v.id}`, { ...text, version: 1 }));
  await c.ok(c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 2 }));
  const rename = (code: string, name: string) => c.ok(c.owner("PATCH", `/api/staff/${c.idOf(code)}`, { name }));
  await rename("doctor", "Dr. New Name");
  await rename("nurse", "New Nurse");
  await c.ok(c.owner("PATCH", `/api/doctors/${c.doctorId}`, { speciality: "Skin specialist" }));
  try {
    expect(await read(v.id)).toMatchObject({ doctorName: "doctor", speciality: "Child specialist", vitals: [{ staffName: "nurse" }] });
  } finally {
    await rename("doctor", "doctor");
    await rename("nurse", "nurse");
    await c.ok(c.owner("PATCH", `/api/doctors/${c.doctorId}`, c.details));
  }
});

describe("vitals", () => {
  it("takes any reading within reach of a real one, once", async () => {
    const a = await c.walkIn(await c.patient());
    const reading = { id: uuid(), appointmentId: a.id, temperature: 1012, systolic: 120, diastolic: 80, weight: 14_500 };
    for (let i = 0; i < 2; i++) expect((await c.nurse("POST", "/api/vitals", reading)).status).toBe(201);
    expect((await c.nurse("POST", "/api/vitals", { ...reading, pulse: 90 })).body.code).toBe("already_saved");
    expect((await read(a.id)).vitals).toEqual([expect.objectContaining({ temperature: 1012, systolic: 120, diastolic: 80, pulse: null, weight: 14_500, oxygen: null, staffName: "nurse" })]);
    const bad = [{}, { temperature: 370 }, { temperature: 1151 }, { systolic: 120 }, { systolic: 80, diastolic: 120 }, { pulse: 19 }, { oxygen: 101 }, { weight: 299 }, { pulse: 80.5 }];
    for (const over of bad) expect((await c.nurse("POST", "/api/vitals", { id: uuid(), appointmentId: a.id, ...over })).status, JSON.stringify(over)).toBe(400);
    const booked = await c.ok(c.cashier("POST", "/api/appointments", { id: uuid(), patientId: (await c.patient()).id, doctorId: c.doctorId, day: c.today, starts: "20:00" }));
    expect((await c.nurse("POST", "/api/vitals", { id: uuid(), appointmentId: booked.id, pulse: 80 })).body.code).toBe("not_arrived");
  });
});

describe("the lab", () => {
  const order = (appointmentId: string, over: object = {}) => ({ id: uuid(), appointmentId, itemId: c.bloodCount.id, note: "Fasting", ...over });
  it("gets the order, answers it, and the doctor sees the result in the visit", async () => {
    const v = await c.visit();
    const test = order(v.id);
    for (let i = 0; i < 2; i++) expect((await c.doctor("POST", "/api/lab", test)).status).toBe(201);
    expect((await c.doctor("POST", "/api/lab", { ...test, note: "" })).body.code).toBe("already_saved");
    const listed = async (which = "") => (await c.ok(c.lab("GET", `/api/lab${which}`))).find((t: { id: string }) => t.id === test.id);
    expect(await listed()).toMatchObject({ name: "Blood count", note: "Fasting", paid: false, answeredAt: null, orderedBy: "doctor", patient: { id: v.patientId } });

    await c.ok(c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 1 }));
    const result = { id: uuid(), text: "Hb 9.1", since: null };
    for (let i = 0; i < 2; i++) expect((await c.lab("POST", `/api/lab/${test.id}/result`, result)).status).toBe(201);
    expect((await c.lab("POST", `/api/lab/${test.id}/result`, { ...result, text: "Hb 1.9" })).body.code).toBe("already_saved");
    // A colleague who had the test open before this result must not correct it without knowing.
    expect((await c.lab("POST", `/api/lab/${test.id}/result`, { id: uuid(), text: "Hb 12.0", since: null })).body.code).toBe("result_changed");
    await c.ok(c.lab("POST", `/api/lab/${test.id}/result`, { id: uuid(), text: "Corrected: Hb 11.9", since: result.id }));
    expect((await read(v.id)).tests[0].results.map((r: { text: string }) => r.text)).toEqual(["Corrected: Hb 11.9", "Hb 9.1"]);
    expect(await listed()).toBeUndefined();
    expect(await listed("?answered=1")).toMatchObject({ answeredAt: expect.any(String) });
    expect(JSON.stringify(await listed("?answered=1"))).not.toContain("Hb");
    await expect(c.sql`update test_results set text = 'x' where test_id = ${test.id}`).rejects.toThrow("append-only");
  });

  it("closes a test that won't be done, with a reason, and takes it off the bill unless it is paid", async () => {
    const reason = { reason: "Wrong test" };
    const v = await c.visit();
    const [wrong, answered, paid] = [order(v.id), order(v.id, { itemId: c.ecg.id }), order(v.id)];
    for (const o of [wrong, answered, paid]) await c.ok(c.doctor("POST", "/api/lab", o));
    const { charges } = await c.account(v.patientId);
    await c.ok(c.cashier("POST", `/api/patients/${v.patientId}/pay`, c.bill(90_000, [charges.filter((x: { name: string }) => x.name === "Blood count")[0].id])));
    await c.ok(c.lab("POST", `/api/lab/${answered.id}/result`, { id: uuid(), text: "Normal", since: null }));
    expect((await c.doctor("POST", `/api/lab/${wrong.id}/cancel`, { reason: " " })).status).toBe(400);
    for (let i = 0; i < 2; i++) await c.ok(c.doctor("POST", `/api/lab/${wrong.id}/cancel`, reason));
    expect((await c.doctor("POST", `/api/lab/${answered.id}/cancel`, reason)).body.code).toBe("answered");
    expect((await c.lab("POST", `/api/lab/${wrong.id}/result`, { id: uuid(), text: "x", since: null })).status).toBe(404);
    expect(await c.open(v.patientId)).toHaveLength(2);
    // The patient paid and never came for it. The lab closes it after the visit, and the desk sees that money is owed back.
    await c.ok(c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 1 }));
    await c.ok(c.lab("POST", `/api/lab/${paid.id}/cancel`, { reason: "Patient never came" }));
    expect((await c.account(v.patientId)).charges.filter((x: { undone: boolean }) => x.undone)).toHaveLength(1);
    expect((await read(v.id)).tests.find((t: { id: string }) => t.id === paid.id)).toMatchObject({ cancelledBy: "lab", cancelReason: "Patient never came" });
    const log = await c.sql`select detail from audit_log where action = 'test.cancel' and entity_id = ${wrong.id}`;
    expect(log.map((l) => l.detail)).toEqual([{ patient: expect.stringMatching(/^P-\d+$/), amount: 90_000 }]);
  });

  it("never lets a result land on a test that is being closed", async () => {
    for (let i = 0; i < 5; i++) {
      const v = await c.visit();
      const o = order(v.id);
      await c.ok(c.doctor("POST", "/api/lab", o));
      const both = await Promise.all([c.doctor("POST", `/api/lab/${o.id}/cancel`, { reason: "x" }), c.lab("POST", `/api/lab/${o.id}/result`, { id: uuid(), text: "x", since: null })]);
      expect(both.map((r) => r.status < 300).toSorted()).toEqual([false, true]);
    }
  });

  it("goes when a manager takes it off the bill, and the record says why", async () => {
    const v = await c.visit();
    const o = order(v.id);
    await c.ok(c.doctor("POST", "/api/lab", o));
    const { charges } = await c.account(v.patientId);
    await c.ok(c.manager("POST", `/api/charges/${charges.find((x: { name: string }) => x.name === "Blood count").id}/cancel`, { reason: "Too expensive" }));
    expect((await c.ok(c.lab("GET", "/api/lab"))).some((t: { id: string }) => t.id === o.id)).toBe(false);
    expect((await read(v.id)).tests).toMatchObject([{ cancelledBy: "manager", cancelReason: "Taken off the bill" }]);
  });

  it("shows new orders first however many old ones were never closed, one page at a time", async () => {
    const v = await c.visit();
    const [{ id: charge }] = await c.sql<{ id: string }[]>`select id from charges where appointment_id = ${v.id}` as unknown as [{ id: string }];
    await c.sql`insert into tests (id, branch_id, patient_id, appointment_id, item_id, charge_id, name, ordered_by, ordered_name, ordered_at)
      select gen_random_uuid(), ${c.branchId}, ${v.patientId}, ${v.id}, ${c.ecg.id}, ${charge}, 'Old', ${c.doctorId}, 'doctor', now() - interval '30 days' from generate_series(1, 310)`;
    const fresh = order(v.id);
    await c.ok(c.doctor("POST", "/api/lab", fresh));
    const page = async (skip: number, who = c.lab) => (await c.ok(who("GET", `/api/lab?skip=${skip}`))) as { id: string }[];
    expect((await page(0))[0]!.id).toBe(fresh.id);
    const all = [...await page(0), ...await page(100), ...await page(200), ...await page(300)];
    expect(new Set(all.map((t) => t.id)).size).toBeGreaterThanOrEqual(311);
    expect((await page(0, c.doctor))[0]!.id).toBe(fresh.id);
  });

  it("only takes tests from the list, for a doctor's own open visit", async () => {
    const v = await c.visit();
    expect((await c.doctor("POST", "/api/lab", order(v.id, { itemId: c.dressing.id }))).status).toBe(404);
    const theirs = await c.walkIn(await c.patient(), c.other);
    expect((await c.doctor("POST", "/api/lab", order(theirs.id))).status).toBe(404);
    expect((await c.doctor("PUT", `/api/visits/${theirs.id}`, { ...blank, version: 1 })).status).toBe(404);
  });
});
