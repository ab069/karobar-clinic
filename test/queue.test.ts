import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, type QueueRow, type Visit } from "../src/shared.ts";
import { blank, type Clinic, openClinic, uuid } from "./clinic.ts";

let c: Clinic;
beforeAll(async () => { c = await openClinic(); });
afterAll(() => c.close());

const booking = (patientId: string, over: object = {}) => ({ id: uuid(), patientId, doctorId: c.doctorId, day: c.today, starts: "17:30", ...over });
const row = async (id: string, who = c.cashier, day = ""): Promise<QueueRow> => (await c.ok(who("GET", `/api/queue${day}`))).find((r: QueueRow) => r.id === id);

describe("tokens", () => {
  it("gives twenty people at three desks twenty different tokens in a row", async () => {
    const day = addDays(c.today, 3);
    const people = await Promise.all(Array.from({ length: 20 }, () => c.patient()));
    const booked = await Promise.all(people.map((p, i) => [c.cashier, c.cashier2, c.manager][i % 3]!("POST", "/api/appointments", booking(p.id, { day }))));
    expect(booked.map((b) => b.body.token).toSorted((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it("counts each doctor and each day apart, and doesn't reuse a cancelled token", async () => {
    const day = addDays(c.today, 4);
    const token = async (over: object = {}) => (await c.ok(c.cashier("POST", "/api/appointments", booking((await c.patient()).id, { day, ...over }))));
    const first = await token();
    expect(first.token).toBe(1);
    expect((await token({ doctorId: c.other })).token).toBe(1);
    expect((await token({ day: addDays(c.today, 5) })).token).toBe(1);
    await c.ok(c.cashier("POST", `/api/appointments/${first.id}/leave`, { state: "cancelled" }));
    expect((await token()).token).toBe(2);
  });

  it("books once when the answer got lost, and leaves no gap", async () => {
    const day = addDays(c.today, 6);
    const body = booking((await c.patient()).id, { day });
    const tries = await Promise.all([1, 2, 3].map(() => c.cashier("POST", "/api/appointments", body)));
    expect(tries.map((t) => [t.status, t.body.token])).toEqual([[201, 1], [201, 1], [201, 1]]);
    expect((await c.cashier("POST", "/api/appointments", { ...body, starts: "18:00" })).body.code).toBe("already_saved");
    expect((await c.cashier("POST", "/api/appointments", { ...body, id: uuid() })).body.code).toBe("already_booked");
    expect((await c.ok(c.cashier("POST", "/api/appointments", booking((await c.patient()).id, { day })))).token).toBe(2);
  });

  it("refuses a past day, a day with no time, and another branch's doctor", async () => {
    const { id } = await c.patient();
    const send = (over: object) => c.cashier("POST", "/api/appointments", booking(id, over));
    expect((await send({ day: addDays(c.today, -1) })).body.code).toBe("past_day");
    expect((await send({ starts: null })).status).toBe(400);
    expect((await send({ starts: "24:00" })).status).toBe(400);
    expect((await send({ doctorId: c.idOf("nurse") })).status).toBe(404);
  });
});

describe("the queue", () => {
  it("goes from booked to done, one step at a time", async () => {
    const p = await c.patient({ phone: "0300 9998887" });
    const { id } = await c.ok(c.cashier("POST", "/api/appointments", booking(p.id)));
    expect(await row(id)).toMatchObject({ state: "booked", starts: "17:30", due: 0, paid: false, phone: "0300 9998887" });
    expect((await c.doctor("POST", `/api/visits/${id}/call`)).body.code).toBe("not_arrived");
    for (let i = 0; i < 2; i++) await c.ok(c.cashier("POST", `/api/appointments/${id}/arrive`));
    expect(await row(id)).toMatchObject({ state: "waiting", due: 150_000 });
    for (let i = 0; i < 2; i++) await c.ok(c.doctor("POST", `/api/visits/${id}/call`));
    expect((await c.cashier("POST", `/api/appointments/${id}/leave`, { state: "cancelled" })).body.code).toBe("queue_changed");
    await c.ok(c.doctor("POST", `/api/visits/${id}/finish`, { version: 1 }));
    expect(await row(id)).toMatchObject({ state: "done", due: 150_000 });
    await expect(c.sql`update appointments set state = 'waiting', closed_at = null where id = ${id}`).rejects.toThrow("can no longer be changed");
    await expect(c.sql`delete from appointments where id = ${id}`).rejects.toThrow("append-only");
  });

  it("lets a late patient back in, and takes the fee off again when nobody came", async () => {
    const { id } = await c.ok(c.cashier("POST", "/api/appointments", booking((await c.patient()).id)));
    await c.ok(c.cashier("POST", `/api/appointments/${id}/leave`, { state: "missed" }));
    await c.ok(c.cashier("POST", `/api/appointments/${id}/arrive`));
    expect(await row(id)).toMatchObject({ state: "waiting", due: 150_000 });
    await c.ok(c.cashier("POST", `/api/appointments/${id}/leave`, { state: "missed" }));
    expect(await row(id)).toMatchObject({ state: "missed", due: 0 });
    const log = await c.sql`select detail from audit_log where action = 'appointment.missed' and entity_id = ${id} order by id`;
    expect(log.map((l) => l.detail.amount)).toEqual([undefined, 150_000]);
  });

  it("puts someone who wasn't there behind the others", async () => {
    const [a, b] = [await c.walkIn(await c.patient(), c.doctorId), await c.walkIn(await c.patient(), c.doctorId)];
    const waiting = async () => (await c.ok(c.doctor("GET", "/api/queue"))).filter((r: QueueRow) => [a.id, b.id].includes(r.id)).map((r: QueueRow) => r.id);
    expect(await waiting()).toEqual([a.id, b.id]);
    await c.ok(c.doctor("POST", `/api/visits/${a.id}/call`));
    await c.ok(c.doctor("POST", `/api/visits/${a.id}/put-back`));
    expect(await waiting()).toEqual([b.id, a.id]);
    // Their place is fixed now: people who come later don't overtake them.
    const later = await c.walkIn(await c.patient());
    const line = (await c.ok(c.doctor("GET", "/api/queue"))).filter((r: QueueRow) => [a.id, b.id, later.id].includes(r.id)).map((r: QueueRow) => r.id);
    expect(line).toEqual([b.id, a.id, later.id]);
  });

  it("only takes an arrival on the day itself", async () => {
    const { id } = await c.ok(c.cashier("POST", "/api/appointments", booking((await c.patient()).id, { day: addDays(c.today, 1) })));
    expect((await c.cashier("POST", `/api/appointments/${id}/arrive`)).body.code).toBe("other_day");
  });

  it("shows a doctor only their own patients, and a visit left open yesterday", async () => {
    const mine = await c.walkIn(await c.patient());
    const theirs = await c.walkIn(await c.patient(), c.other);
    const p = await c.patient();
    await c.pastVisit(p.id, 1, { state: "with_doctor" });
    const rows: QueueRow[] = await c.ok(c.doctor("GET", "/api/queue"));
    expect(rows.some((r) => r.id === mine.id)).toBe(true);
    expect(rows.some((r) => r.id === theirs.id)).toBe(false);
    expect(rows.filter((r) => r.day < c.today).map((r) => r.patientId)).toEqual([p.id]);
    expect((await c.doctor("POST", `/api/visits/${theirs.id}/call`)).status).toBe(404);
  });

  it("uses the clinic's day, not the server's", async () => {
    // These two are 25 hours apart, so it is never the same day in both.
    const zone = (z: string) => c.sql`update settings set timezone = ${z}`;
    try {
      await zone("Pacific/Kiritimati");
      const ahead = await c.walkIn(await c.patient());
      await zone("Pacific/Pago_Pago");
      const behind = await c.walkIn(await c.patient());
      expect(ahead.day > behind.day).toBe(true);
      expect(await row(ahead.id)).toBeUndefined();
      expect(await row(behind.id)).toBeDefined();
      expect((await c.cashier("POST", "/api/appointments", booking((await c.patient()).id, { day: addDays(behind.day, -1) }))).body.code).toBe("past_day");
    } finally {
      await zone("Asia/Karachi");
    }
  });
});

describe("leaving the queue", () => {
  const leave = (id: string, state = "cancelled") => c.cashier("POST", `/api/appointments/${id}/leave`, { state });
  const left = (id: string, version = 1) => c.doctor("POST", `/api/visits/${id}/left`, { version });
  const inRecord = async (patientId: string) => (await c.ok(c.doctor("GET", `/api/patients/${patientId}/record`))).visits as Visit[];

  it("can't make a visit and its bill vanish once it has started", async () => {
    const v = await c.visit();
    await c.ok(c.nurse("POST", "/api/vitals", { id: uuid(), appointmentId: v.id, pulse: 80 }));
    await c.ok(c.doctor("PUT", `/api/visits/${v.id}`, { ...blank, complaint: "Chest pain", version: 1 }));
    const test = uuid();
    await c.ok(c.doctor("POST", "/api/lab", { id: test, appointmentId: v.id, itemId: c.ecg.id }));
    await c.ok(c.nurse("POST", `/api/patients/${v.patientId}/charges`, { id: uuid(), itemId: c.drip.id, qty: 1_000, appointmentId: v.id }));
    await c.ok(c.doctor("POST", `/api/visits/${v.id}/put-back`));
    for (const state of ["cancelled", "missed"]) expect((await leave(v.id, state)).body.code).toBe("started");
    expect(await c.open(v.patientId)).toHaveLength(3);
    expect((await row(v.id)).started).toBe(true);
    expect(await inRecord(v.patientId)).toMatchObject([{ state: "waiting", complaint: "Chest pain", tests: [{ id: test }] }]);

    expect((await left(v.id, 1)).body.code).toBe("visit_changed");
    expect((await c.ok(left(v.id, 2))).state).toBe("done");
    expect((await c.ok(left(v.id, 2))).state).toBe("done");
    expect(await inRecord(v.patientId)).toMatchObject([{ state: "done", finishedAt: expect.any(String) }]);
    expect(await c.open(v.patientId)).toHaveLength(3);
  });

  it("is refused for one thing written, whatever it is, and for someone who was only called", async () => {
    const started: ((id: string, patientId: string) => Promise<unknown>)[] = [
      (appointmentId) => c.ok(c.nurse("POST", "/api/vitals", { id: uuid(), appointmentId, pulse: 80 })),
      (appointmentId, patientId) => c.ok(c.nurse("POST", `/api/patients/${patientId}/charges`, { id: uuid(), itemId: c.dressing.id, qty: 1_000, appointmentId })),
      async (id) => { await c.ok(c.doctor("POST", `/api/visits/${id}/call`)); await c.ok(c.doctor("POST", `/api/visits/${id}/put-back`)); },
    ];
    for (const [i, start] of started.entries()) {
      const p = await c.patient();
      const a = await c.walkIn(p);
      await start(a.id, p.id);
      expect((await leave(a.id)).body.code).toBe("started");
      expect(await inRecord(p.id)).toHaveLength(i < 2 ? 1 : 0);
    }
  });

  it("lets the doctor close a visit nobody came to, takes its fee off, and lets the patient come back that day", async () => {
    const v = await c.visit();
    expect((await c.ok(left(v.id))).state).toBe("missed");
    expect(await c.open(v.patientId)).toEqual([]);
    const [log] = await c.sql`select detail from audit_log where action = 'appointment.missed' and entity_id = ${v.id}`;
    expect(log!.detail.amount).toBe(150_000);
    await c.ok(c.cashier("POST", `/api/appointments/${v.id}/arrive`));
    expect(await row(v.id)).toMatchObject({ state: "waiting", due: 150_000, started: false });
    expect((await leave(v.id)).status).toBe(200);
  });

  it("doesn't take a second fee from someone who paid, left before the doctor came, and is back", async () => {
    const v = await c.visit();
    await c.ok(c.cashier("POST", `/api/patients/${v.patientId}/pay`, c.bill(150_000, await c.open(v.patientId))));
    await c.ok(left(v.id));
    await c.ok(c.cashier("POST", `/api/appointments/${v.id}/arrive`));
    expect(await row(v.id)).toMatchObject({ state: "waiting", due: 0, paid: true });
  });
});

describe("after midnight", () => {
  it("keeps everyone who is still waiting in line, for the doctor and the desk, and doesn't charge them again", async () => {
    const p = await c.patient();
    const a = await c.walkIn(p);
    await c.sql`update appointments set day = day - 1, token = 9001 where id = ${a.id}`;
    const later = await c.walkIn(await c.patient());
    for (const who of [c.cashier, c.nurse, c.doctor]) {
      const ids = (await c.ok(who("GET", "/api/queue"))).filter((r: QueueRow) => [a.id, later.id].includes(r.id)).map((r: QueueRow) => r.id);
      expect(ids).toEqual([a.id, later.id]);
    }
    const tomorrow: QueueRow[] = await c.ok(c.cashier("GET", `/api/queue?day=${addDays(c.today, 1)}`));
    expect(tomorrow.some((r) => r.id === a.id)).toBe(false);
    expect((await c.cashier("POST", "/api/appointments", { id: uuid(), patientId: p.id, doctorId: c.doctorId })).body.code).toBe("still_waiting");
    expect((await c.cashier("POST", "/api/appointments", booking(p.id, { day: addDays(c.today, 2) }))).status).toBe(201);
    expect((await c.ok(c.display("GET", "/api/display"))).find((d: { doctorName: string }) => d.doctorName === "doctor").next).toHaveLength(4);
    expect(await c.open(p.id)).toHaveLength(1);
    await c.ok(c.doctor("POST", `/api/visits/${a.id}/call`));
  });
});

describe("a doctor who has left", () => {
  it("leaves patients behind whom another doctor can take over under their own name", async () => {
    const p = await c.patient();
    const a = await c.walkIn(p, c.other);
    const { body: gone } = await c.owner("POST", "/api/staff", { code: "leaver", name: "Dr. Leaver", role: "doctor", secret: "246810" });
    await c.ok(c.owner("PATCH", `/api/doctors/${gone.id}`, c.details));
    const v = await c.walkIn(p, gone.id);
    const leaver = await c.shop.as("leaver");
    await c.ok(leaver("POST", `/api/visits/${v.id}/call`));
    await c.ok(leaver("PUT", `/api/visits/${v.id}`, { ...blank, complaint: "Cough", version: 1 }));
    expect((await c.doctor("POST", `/api/visits/${v.id}/take`)).body.code).toBe("not_yours");
    expect((await c.doctor("POST", `/api/visits/${a.id}/take`)).body.code).toBe("not_yours");

    await c.ok(c.owner("PATCH", `/api/staff/${gone.id}`, { role: "nurse" }));
    expect((await c.ok(c.doctor("GET", "/api/queue"))).find((r: QueueRow) => r.id === v.id)).toMatchObject({ leftBehind: true, doctorName: "Dr. Leaver" });
    expect((await c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 2 })).status).toBe(404);
    for (let i = 0; i < 2; i++) await c.ok(c.doctor("POST", `/api/visits/${v.id}/take`));
    expect((await c.ok(c.doctor("GET", "/api/queue"))).find((r: QueueRow) => r.id === v.id)).toMatchObject({ leftBehind: false, doctorName: "doctor", state: "with_doctor" });
    await c.ok(c.doctor("PUT", `/api/visits/${v.id}`, { ...blank, complaint: "Cough, better", version: 2 }));
    await c.ok(c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 3 }));
    const [seen] = (await c.ok(c.doctor("GET", `/api/patients/${p.id}/record`))).visits.filter((x: Visit) => x.id === v.id);
    expect(seen).toMatchObject({ doctorName: "doctor", takenFrom: "Dr. Leaver", complaint: "Cough, better", state: "done" });
  });
});

describe("the follow-up fee", () => {
  const feeOf = async (daysAgo: number, over: Parameters<Clinic["pastVisit"]>[2] = {}) => {
    const p = await c.patient();
    await c.pastVisit(p.id, daysAgo, over);
    const { id } = await c.walkIn(p);
    return [(await row(id)).due, (await row(id)).followUp];
  };
  it("applies to the last day of the window and not the day after", async () => {
    expect(await feeOf(0)).toEqual([50_000, true]);
    expect(await feeOf(7)).toEqual([50_000, true]);
    expect(await feeOf(8)).toEqual([150_000, false]);
  });
  it("needs a visit to the same doctor that really happened and was charged in full", async () => {
    for (const over of [{ doctorId: c.other }, { state: "cancelled" }, { state: "missed" }, { followUp: true }]) expect(await feeOf(2, over)).toEqual([150_000, false]);
  });
  it("isn't given after a visit whose fee was taken off or refunded", async () => {
    const [removed, refunded] = [await c.visit(), await c.visit()];
    for (const v of [removed, refunded]) await c.ok(c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 1 }));
    await c.ok(c.manager("POST", `/api/charges/${(await c.open(removed.patientId))[0]}/cancel`, { reason: "Mistake" }));
    await c.refund(await c.ok(c.cashier("POST", `/api/patients/${refunded.patientId}/pay`, c.bill(150_000, await c.open(refunded.patientId)))));
    for (const v of [removed, refunded]) expect(await row((await c.walkIn({ id: v.patientId })).id)).toMatchObject({ followUp: false, due: 150_000 });
  });
  it("keeps the fee from the day the patient came, when the doctor's fee changes", async () => {
    const a = await c.walkIn(await c.patient());
    await c.ok(c.owner("PATCH", `/api/doctors/${c.doctorId}`, { ...c.details, fee: 175_000 }));
    try {
      expect((await row(a.id)).due).toBe(150_000);
      expect((await row((await c.walkIn(await c.patient())).id)).due).toBe(175_000);
    } finally {
      await c.ok(c.owner("PATCH", `/api/doctors/${c.doctorId}`, c.details));
    }
    const [log] = await c.sql`select detail from audit_log where action = 'doctor.update' and detail ->> 'fee' like '%1,750' limit 1`;
    expect(log!.detail).toMatchObject({ name: "doctor", fee: "1,500 → 1,750" });
  });
});

it("shows the waiting room tokens and doctors, never patients", async () => {
  const p = await c.patient({ name: "Do Not Show" });
  const a = await c.walkIn(p, c.other);
  const b = await c.walkIn(await c.patient(), c.other);
  await c.sql`update appointments set state = 'with_doctor', called_at = now() where id = ${a.id}`;
  const rows = await c.ok(c.display("GET", "/api/display"));
  const mine = rows.find((r: { doctorName: string }) => r.doctorName === "doctor2");
  expect(mine).toEqual({ doctorName: "doctor2", speciality: "Physician", now: a.token, next: expect.arrayContaining([b.token]) });
  expect(JSON.stringify(rows)).not.toMatch(new RegExp(`Do Not Show|${p.id}|${a.id}`));
});

it("lists a new doctor for the owner before their fees are set, but not at the desk", async () => {
  const { id } = await c.ok(c.owner("POST", "/api/staff", { code: "newdoc", name: "Dr. New", role: "doctor", secret: "246810" }));
  const listed = async (who: typeof c.owner, all = "") => (await c.ok(who("GET", `/api/doctors${all}`))).some((d: { id: string }) => d.id === id);
  expect([await listed(c.owner, "?all=1"), await listed(c.cashier), await listed(c.cashier, "?all=1")]).toEqual([true, false, false]);
  await c.ok(c.owner("PATCH", `/api/doctors/${id}`, { speciality: "", fee: 100_000, followUpFee: 0, followUpDays: 0 }));
  expect(await listed(c.cashier)).toBe(true);
});
