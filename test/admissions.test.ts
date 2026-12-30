import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Admission, Charge } from "../src/shared.ts";
import { type Clinic, openClinic, uuid } from "./clinic.ts";

let c: Clinic;
beforeAll(async () => { c = await openClinic(); });
afterAll(() => c.close());

const discharge = (id: string, summary = "Better") => c.nurse("POST", `/api/admissions/${id}/discharge`, { summary });
const beds = async (patientId: string) => (await c.account(patientId)).charges.filter((x: Charge) => x.unit === "day").map((x: Charge) => [x.qty / 1000, x.price]).toReversed();
/** Pretends the patient got into their first bed this many days ago, at this hour in the clinic. */
const since = (admissionId: string, days: number, time = "15:00") => c.sql`update bed_stays set from_at = (${c.today}::date - ${days}::int + ${time}::text::time) at time zone 'Asia/Karachi'
  where admission_id = ${admissionId} and from_at = (select min(from_at) from bed_stays where admission_id = ${admissionId})`;

describe("beds", () => {
  it("holds one patient, however many people try at once", async () => {
    const bedId = await c.bed();
    const people = await Promise.all([1, 2, 3, 4].map(() => c.patient()));
    const tries = await Promise.all(people.map((p, i) => [c.nurse, c.doctor, c.manager][i % 3]!("POST", "/api/admissions", { id: uuid(), patientId: p.id, bedId, doctorId: c.doctorId })));
    expect(tries.map((t) => t.body.code ?? "in").toSorted()).toEqual(["bed_taken", "bed_taken", "bed_taken", "in"]);
    await expect(c.sql`insert into bed_stays (admission_id, bed_id, rate) select id, ${bedId}, 0 from admissions limit 1`).rejects.toThrow(/one_patient_per_bed|one_bed_per_admission/);
  });

  it("holds each patient once, and admits once when the answer got lost", async () => {
    const [p, q, one, two, three] = [await c.patient(), await c.patient(), await c.bed(), await c.bed(), await c.bed()];
    const body = { id: uuid(), patientId: p.id, bedId: one, doctorId: c.doctorId, reason: "Dehydration" };
    const race = async (...tries: object[]) => (await Promise.all(tries.map((b) => c.nurse("POST", "/api/admissions", b)))).map((t) => t.status).toSorted();
    expect(await race(body, body)).toEqual([201, 201]);
    expect(await race({ ...body, id: uuid(), patientId: q.id, bedId: two }, { ...body, id: uuid(), patientId: q.id, bedId: three })).toEqual([201, 409]);
    expect((await c.nurse("POST", "/api/admissions", { ...body, reason: "Other" })).body.code).toBe("already_saved");
    await expect(c.sql`insert into admissions (id, branch_id, patient_id, doctor_id, admitted_by) values (${uuid()}, ${c.branchId}, ${p.id}, ${c.doctorId}, ${c.doctorId})`)
      .rejects.toThrow("one_admission_per_patient");
  });

  it("moves to a free bed and frees the old one; two moves to one bed can't both win", async () => {
    const [a, b, free] = [await c.admit(), await c.admit(), await c.bed()];
    const tries = await Promise.all([a, b].map((x) => c.nurse("POST", `/api/admissions/${x.id}/move`, { bedId: free })));
    expect(tries.map((t) => t.status).toSorted()).toEqual([200, 409]);
    const [won, lost] = tries[0]!.status === 200 ? [a, b] : [b, a];
    expect((await c.nurse("POST", `/api/admissions/${won.id}/move`, { bedId: free })).status).toBe(200);
    await c.ok(c.nurse("POST", `/api/admissions/${lost.id}/move`, { bedId: won.bedId }));
    const list: Admission[] = await c.ok(c.nurse("GET", "/api/admissions"));
    expect(list.find((x) => x.id === won.id)!.stays).toHaveLength(2);
    expect((await c.owner("PATCH", `/api/beds/${free}`, { ward: "ICU", name: "1", rate: 1, active: false })).body.code).toBe("bed_taken");
  });
});

describe("a bed", () => {
  it("lets two people move one patient at the same moment", async () => {
    for (let i = 0; i < 4; i++) {
      const a = await c.admit();
      const free = [await c.bed(), await c.bed(), await c.bed()];
      const tries = await Promise.all(free.map((bedId, n) => [c.nurse, c.doctor, c.manager][n]!("POST", `/api/admissions/${a.id}/move`, { bedId })));
      expect(tries.map((t) => t.status)).toEqual([200, 200, 200]);
      expect((await c.ok(c.nurse("GET", `/api/admissions/${a.id}`))).stays).toHaveLength(4);
      await c.ok(discharge(a.id));
    }
  });

  it("keeps the name it had when the patient left it, and changes only what was sent", async () => {
    const bedId = await c.bed(200_000, "Old ward");
    const a = await c.admit({ bedId });
    await c.ok(c.nurse("POST", `/api/admissions/${a.id}/move`, { bedId: await c.bed() }));
    await c.ok(c.owner("PATCH", `/api/beds/${bedId}`, { rate: 300_000 }));
    expect(await c.ok(c.owner("PATCH", `/api/beds/${bedId}`, { ward: "New ward" }))).toMatchObject({ ward: "New ward", rate: 300_000, active: true });
    expect((await c.ok(c.nurse("GET", `/api/admissions/${a.id}`))).stays.map((s: { ward: string }) => s.ward)).toEqual(["Old ward", "General ward"]);
  });
});

describe("bed days", () => {
  it("counts midnights in the clinic, at the rate from when the patient got the bed", async () => {
    const bedId = await c.bed(200_000, "Private");
    const a = await c.admit({ bedId });
    await since(a.id, 3, "23:59");
    await c.ok(c.owner("PATCH", `/api/beds/${bedId}`, { ward: "Private", name: "1", rate: 999_900, active: true }));
    await c.ok(discharge(a.id));
    expect(await beds(a.patientId)).toEqual([[3, 200_000]]);
  });

  it("splits the days between beds, and charges one day for a stay of a few hours", async () => {
    const a = await c.admit({ bedId: await c.bed(500_000, "ICU") });
    await since(a.id, 2);
    await c.ok(c.nurse("POST", `/api/admissions/${a.id}/move`, { bedId: await c.bed(100_000) }));
    await c.sql`update bed_stays set from_at = now() where admission_id = ${a.id} and to_at is null`;
    await c.ok(discharge(a.id));
    expect(await beds(a.patientId)).toEqual([[2, 500_000]]);
    const short = await c.admit({ bedId: await c.bed(150_000) });
    await c.ok(discharge(short.id));
    expect(await beds(short.patientId)).toEqual([[1, 150_000]]);
  });

  it("follows the clinic's midnight, not the server's", async () => {
    const zone = (z: string) => c.sql`update settings set timezone = ${z}`;
    try {
      // The same two moments are one midnight apart in one place, and none in another.
      for (const [name, days] of [["Asia/Karachi", 1], ["America/Los_Angeles", 1]] as const) {
        await zone(name);
        const a = await c.admit();
        await c.sql`update bed_stays set from_at = (date_trunc('day', now() at time zone ${name}) - interval '1 minute') at time zone ${name} where admission_id = ${a.id}`;
        const [stay] = (await c.ok(c.nurse("GET", `/api/admissions/${a.id}`))).stays;
        await c.ok(discharge(a.id));
        const [after] = (await c.ok(c.nurse("GET", `/api/admissions/${a.id}`))).stays;
        expect(after.toDay > stay.fromDay).toBe(true);
        expect((await beds(a.patientId))[0]![0]).toBe(days);
      }
    } finally {
      await zone("Asia/Karachi");
    }
  });
});

describe("discharge", () => {
  it("bills the stay once, with what was used, and uses the advance first", async () => {
    const a = await c.admit({ bedId: await c.bed(200_000) });
    await since(a.id, 2);
    const drip = { id: uuid(), itemId: c.drip.id, qty: 3_000 };
    for (let i = 0; i < 2; i++) expect((await c.nurse("POST", `/api/patients/${a.patientId}/charges`, drip)).status).toBe(201);
    expect((await c.nurse("POST", `/api/patients/${a.patientId}/charges`, { ...drip, qty: 1_000 })).body.code).toBe("already_saved");
    await c.ok(c.doctor("POST", "/api/lab", { id: uuid(), admissionId: a.id, itemId: c.bloodCount.id }));
    await c.ok(c.cashier("POST", `/api/customers/${a.patientId}/payments`, { id: uuid(), method: "cash", amount: 300_000, note: "Advance" }));

    const tries = await Promise.all([discharge(a.id), c.doctor("POST", `/api/admissions/${a.id}/discharge`, { summary: "Better" })]);
    expect(tries.map((t) => t.status)).toEqual([200, 200]);
    expect((await discharge(a.id, "Something else")).body.code).toBe("discharged");
    const waiting: Admission[] = await c.ok(c.cashier("GET", "/api/admissions"));
    expect(waiting.find((x) => x.id === a.id)).toMatchObject({ dischargedAt: expect.any(String), due: 565_000 });
    expect((await c.ok(c.nurse("GET", "/api/admissions"))).some((x: Admission) => x.id === a.id)).toBe(false);

    const { customer } = await c.account(a.patientId);
    expect(customer.balance).toBe(-300_000);
    const payments = [{ method: "account", tendered: 300_000 }, { method: "cash", tendered: 265_000 }];
    const sale = await c.ok(c.cashier("POST", `/api/patients/${a.patientId}/pay`, c.bill(565_000, await c.open(a.patientId), { payments })));
    expect(sale.lines.map((l: { unit: string; total: number }) => [l.unit, l.total])).toEqual([["pc", 75_000], ["pc", 90_000], ["day", 400_000]]);
    expect((await c.account(a.patientId)).customer.balance).toBe(0);
    const [stock] = await c.sql<{ qty: number }[]>`select qty from stock where item_id = ${c.drip.id}`;
    expect(stock!.qty).toBe(47_000);
    expect((await c.ok(c.cashier("GET", "/api/admissions"))).some((x: Admission) => x.id === a.id)).toBe(false);
  });

  it("frees the bed, closes the chart, and takes only notes after that", async () => {
    const a = await c.admit({ reason: "Pneumonia" });
    await c.ok(c.nurse("POST", "/api/vitals", { id: uuid(), admissionId: a.id, oxygen: 94, pulse: 110 }));
    await c.ok(c.nurse("POST", "/api/notes", { id: uuid(), admissionId: a.id, text: "Slept well" }));
    expect((await discharge(a.id, " ")).status).toBe(400);
    await c.ok(discharge(a.id));
    await c.admit({ bedId: a.bedId });
    expect((await c.nurse("POST", "/api/vitals", { id: uuid(), admissionId: a.id, pulse: 80 })).body.code).toBe("discharged");
    expect((await c.nurse("POST", `/api/admissions/${a.id}/move`, { bedId: await c.bed() })).body.code).toBe("discharged");
    expect((await c.doctor("POST", "/api/lab", { id: uuid(), admissionId: a.id, itemId: c.ecg.id })).body.code).toBe("discharged");
    await c.ok(c.nurse("POST", "/api/notes", { id: uuid(), admissionId: a.id, text: "Family called" }));
    await expect(c.sql`update admissions set summary = 'x' where id = ${a.id}`).rejects.toThrow("can no longer be changed");
    await expect(c.sql`update bed_stays set to_at = null where admission_id = ${a.id}`).rejects.toThrow("can no longer be changed");
    const [chart] = (await c.ok(c.doctor("GET", `/api/patients/${a.patientId}/record`))).admissions;
    expect(chart).toMatchObject({ reason: "Pneumonia", summary: "Better", dischargedBy: "nurse", vitals: [{ oxygen: 94, pulse: 110 }] });
    expect(chart.notes.map((n: { text: string }) => n.text)).toEqual(["Family called", "Slept well"]);
  });
});
