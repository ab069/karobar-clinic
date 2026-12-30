import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Charge } from "../src/shared.ts";
import { type Clinic, openClinic, uuid } from "./clinic.ts";

let c: Clinic;
beforeAll(async () => { c = await openClinic(); });
afterAll(() => c.close());

const queued = async (id: string) => (await c.ok(c.cashier("GET", "/api/queue"))).find((r: { id: string }) => r.id === id);
const pay = (patientId: string, body: object, who = c.cashier) => who("POST", `/api/patients/${patientId}/pay`, body);

describe("the fee", () => {
  it("can be taken before the doctor or after, with tests and services on the same bill", async () => {
    const before = await c.patient();
    const a = await c.walkIn(before);
    const sale = await c.ok(pay(before.id, c.bill(150_000, await c.open(before.id))));
    expect(sale).toMatchObject({ total: 150_000, note: `P-${before.number}`, customerName: before.name, lines: [{ name: "Consultation" }] });
    expect(await queued(a.id)).toMatchObject({ due: 0, paid: true });

    const v = await c.visit();
    await c.ok(c.doctor("POST", "/api/lab", { id: uuid(), appointmentId: v.id, itemId: c.ecg.id }));
    await c.ok(c.doctor("POST", `/api/visits/${v.id}/finish`, { version: 1 }));
    await c.ok(c.cashier("POST", `/api/patients/${v.patientId}/charges`, { id: uuid(), itemId: c.dressing.id, qty: 2_000, appointmentId: v.id }));
    expect((await queued(v.id)).due).toBe(310_000);
    expect((await c.ok(pay(v.patientId, c.bill(310_000, await c.open(v.patientId))))).lines).toHaveLength(3);
  });

  it("is never taken twice: not by two desks, a retry, or a second bill", async () => {
    const v = await c.visit();
    const ids = await c.open(v.patientId);
    const first = c.bill(150_000, ids);
    const tries = await Promise.all([pay(v.patientId, first), pay(v.patientId, first), pay(v.patientId, c.bill(150_000, ids), c.manager)]);
    expect(new Set(tries.filter((t) => t.status === 201).map((t) => t.body.id)).size).toBe(1);
    expect(tries.some((t) => t.body.code === "bill_changed")).toBe(true);
    expect((await pay(v.patientId, c.bill(150_000, ids))).body.code).toBe("bill_changed");
    const [n] = await c.sql<{ n: number }[]>`select count(*)::int as n from sales where customer_id = ${v.patientId}`;
    expect(n!.n).toBe(1);
    await expect(c.sql`update charges set sale_line_id = null where id = ${ids[0]!}`).rejects.toThrow("can no longer be changed");
    await expect(c.sql`insert into charges (id, branch_id, patient_id, appointment_id, kind, name, qty, price, added_by, added_name)
      values (${uuid()}, ${c.branchId}, ${v.patientId}, ${v.id}, 'consultation', 'Consultation', 1000, 1, ${c.doctorId}, 'x')`).rejects.toThrow("one_fee_per_visit");
  });

  it("answers a retry with the bill that was saved, and refuses a changed one", async () => {
    const v = await c.visit();
    const bill = c.bill(150_000, await c.open(v.patientId));
    const first = await c.ok(pay(v.patientId, bill));
    expect(await c.ok(pay(v.patientId, bill))).toEqual(first);
    await c.ok(c.cashier("POST", `/api/patients/${v.patientId}/charges`, { id: uuid(), itemId: c.dressing.id, qty: 1_000 }));
    expect((await pay(v.patientId, { ...bill, chargeIds: await c.open(v.patientId) })).body.code).toBe("id_reused");
  });

  it("can't settle a second visit by sending the first one's bill again", async () => {
    const p = await c.patient();
    const [a, b] = [await c.visit(p), await c.walkIn(p, c.other)];
    await c.sql`update charges set price = 150000 where appointment_id = ${b.id}`;
    const chargeOf = async (id: string) => (await c.sql<{ id: string }[]>`select id from charges where appointment_id = ${id}`)[0]!.id;
    const bill = c.bill(150_000, [await chargeOf(a.id)]);
    await c.ok(pay(p.id, bill));
    expect(await pay(p.id, { ...bill, chargeIds: [await chargeOf(b.id)] })).toMatchObject({ status: 409, body: { code: "id_reused" } });
    expect(await queued(b.id)).toMatchObject({ due: 150_000, paid: false });
    const other = await c.visit();
    expect((await pay(other.patientId, { ...bill, chargeIds: await c.open(other.patientId) })).status).toBe(409);
    expect(await queued(other.id)).toMatchObject({ due: 150_000, paid: false });
  });

  it("charges the price the server knows, and only what is on this patient's bill", async () => {
    const [v, w] = [await c.visit(), await c.visit()];
    expect((await pay(v.patientId, c.bill(100, await c.open(v.patientId)))).body.code).toBe("price_changed");
    expect((await pay(v.patientId, c.bill(150_000, await c.open(w.patientId)))).body.code).toBe("bill_changed");
    expect((await pay(v.patientId, { ...c.bill(75_000, await c.open(v.patientId)), discount: 75_000 })).body.code).toBe("discount_limit");
    expect((await pay(v.patientId, { ...c.bill(75_000, await c.open(v.patientId)), discount: 75_000 }, c.manager)).status).toBe(201);
  });

  it("must be refunded by a manager before a paid visit can be cancelled", async () => {
    const p = await c.patient();
    const a = await c.walkIn(p);
    const sale = await c.ok(pay(p.id, c.bill(150_000, await c.open(p.id))));
    const cancel = (state = "cancelled") => c.cashier("POST", `/api/appointments/${a.id}/leave`, { state });
    expect((await cancel()).body.code).toBe("paid");
    const back = { id: uuid(), method: "cash", reason: "Doctor left", lines: [{ lineId: sale.lines[0].id, qty: 1_000 }] };
    expect((await c.cashier("POST", `/api/sales/${sale.id}/refund`, back)).status).toBe(403);
    await c.ok(c.manager("POST", `/api/sales/${sale.id}/refund`, back));
    expect((await cancel()).status).toBe(200);
    expect((await c.account(p.id)).charges[0]).toMatchObject({ refunded: true, saleNumber: sale.number });
  });
});

describe("after a refund", () => {
  const line = async (patientId: string, name: string) => (await c.account(patientId)).charges.find((x: Charge) => x.name === name) as Charge;
  const inLab = async (id: string) => (await c.ok(c.lab("GET", "/api/lab"))).find((t: { id: string }) => t.id === id);

  it("stops showing as paid, in the queue and in the lab, and the test can be closed", async () => {
    const v = await c.visit();
    const test = uuid();
    await c.ok(c.doctor("POST", "/api/lab", { id: test, appointmentId: v.id, itemId: c.ecg.id }));
    const sale = await c.ok(pay(v.patientId, c.bill(230_000, await c.open(v.patientId))));
    expect([(await queued(v.id)).paid, (await inLab(test)).paid]).toEqual([true, true]);
    await c.refund(sale);
    expect([(await queued(v.id)).paid, (await inLab(test)).paid, (await inLab(test)).refunded]).toEqual([false, false, true]);
    await c.ok(c.doctor("POST", `/api/lab/${test}/cancel`, { reason: "Not needed" }));
    expect(await inLab(test)).toBeUndefined();
  });

  it("can go on the bill again, once, for a manager", async () => {
    const v = await c.visit();
    const test = uuid();
    await c.ok(c.doctor("POST", "/api/lab", { id: test, appointmentId: v.id, itemId: c.ecg.id }));
    const [fee] = [await line(v.patientId, "Consultation")];
    expect((await c.manager("POST", `/api/charges/${fee.id}/again`)).body.code).toBe("not_refunded");
    await c.refund(await c.ok(pay(v.patientId, c.bill(230_000, await c.open(v.patientId)))));
    for (const name of ["Consultation", "ECG"]) {
      const { id } = await line(v.patientId, name);
      expect((await c.cashier("POST", `/api/charges/${id}/again`)).status).toBe(403);
      const tries = await Promise.all([1, 2].map(() => c.manager("POST", `/api/charges/${id}/again`)));
      expect(new Set(tries.map((t) => t.body.id)).size).toBe(1);
    }
    expect(await queued(v.id)).toMatchObject({ due: 230_000, paid: false });
    expect(await inLab(test)).toMatchObject({ paid: false, refunded: false });
    await c.ok(pay(v.patientId, c.bill(230_000, await c.open(v.patientId))));
    expect(await inLab(test)).toMatchObject({ paid: true });
    const log = await c.sql`select detail from audit_log where action = 'charge.again' and detail ->> 'amount' = '80000'`;
    expect(log[0]!.detail).toEqual({ patient: expect.stringMatching(/^P-/), amount: 80_000 });
  });

  it("bills a stay in a bed again too", async () => {
    const a = await c.admit();
    await c.ok(c.nurse("POST", `/api/admissions/${a.id}/discharge`, { summary: "Better" }));
    const sale = await c.ok(pay(a.patientId, c.bill(200_000, await c.open(a.patientId))));
    await c.refund(sale);
    const [{ id }] = (await c.account(a.patientId)).charges;
    await c.ok(c.manager("POST", `/api/charges/${id}/again`));
    expect((await c.ok(pay(a.patientId, c.bill(200_000, await c.open(a.patientId))))).lines[0].unit).toBe("day");
  });
});

it("always shows everything there is to pay, however long the bill", async () => {
  const p = await c.patient();
  const add = (n: number, price: number) => c.sql`insert into charges (id, branch_id, patient_id, kind, item_id, name, qty, price, added_by, added_name)
    select gen_random_uuid(), ${c.branchId}, ${p.id}, 'item', ${c.dressing.id}, 'Dressing', 1000, ${price}, ${c.doctorId}, 'doctor' from generate_series(1, ${n})`;
  await add(250, 100);
  const open = await c.open(p.id);
  expect(open).toHaveLength(250);
  await c.ok(pay(p.id, c.bill(25_000, open)));
  await add(1, 200);
  expect((await c.account(p.id)).charges).toHaveLength(201);
});

it("counts tax that comes on top in what the queue says is due", async () => {
  await c.sql`update settings set prices_include_tax = false`;
  try {
    const taxed = await c.ok(c.manager("POST", "/api/services", { name: "Taxed", price: 100_000, kind: "service", barcode: null, unit: "pc", cost: 0, taxRate: 16_000, reorderLevel: 0, trackStock: false }));
    const v = await c.visit();
    await c.ok(c.nurse("POST", `/api/patients/${v.patientId}/charges`, { id: uuid(), itemId: taxed.id, qty: 1_000, appointmentId: v.id }));
    expect((await queued(v.id)).due).toBe(266_000);
    await c.ok(pay(v.patientId, c.bill(266_000, await c.open(v.patientId))));
    const a = await c.admit();
    await c.ok(c.nurse("POST", `/api/patients/${a.patientId}/charges`, { id: uuid(), itemId: taxed.id, qty: 1_000 }));
    expect((await c.ok(c.cashier("GET", "/api/admissions"))).find((x: { id: string }) => x.id === a.id).due).toBe(116_000);
  } finally {
    await c.sql`update settings set prices_include_tax = true`;
  }
});

describe("services", () => {
  it("lets only a manager take something off a bill, and logs the money but not the treatment", async () => {
    const p = await c.patient();
    await c.ok(c.nurse("POST", `/api/patients/${p.id}/charges`, { id: uuid(), itemId: c.dressing.id, qty: 1_000 }));
    const [id] = await c.open(p.id);
    const reason = { reason: "Added by mistake" };
    expect((await c.cashier("POST", `/api/charges/${id}/cancel`, reason)).status).toBe(403);
    expect((await c.manager("POST", `/api/charges/${id}/cancel`, {})).status).toBe(400);
    for (let i = 0; i < 2; i++) await c.ok(c.manager("POST", `/api/charges/${id}/cancel`, reason));
    const log = await c.sql`select detail from audit_log where action = 'charge.cancel' and entity_id = ${id!}`;
    expect(log.map((l) => l.detail)).toEqual([{ patient: `P-${p.number}`, amount: 40_000, ...reason }]);
    expect((await pay(p.id, c.bill(40_000, [id!]))).body.code).toBe("bill_changed");
  });

  it("keeps the price from when it was added", async () => {
    const x = await c.ok(c.manager("POST", "/api/services", { name: "Nebuliser", price: 30_000, kind: "service", barcode: null, unit: "pc", cost: 0, taxRate: 0, reorderLevel: 0, trackStock: false }));
    const p = await c.patient();
    await c.ok(c.cashier("POST", `/api/patients/${p.id}/charges`, { id: uuid(), itemId: x.id, qty: 2_000 }));
    await c.ok(c.manager("PATCH", `/api/services/${x.id}`, { kind: "service", price: 99_000 }));
    expect((await pay(p.id, c.bill(198_000, await c.open(p.id)))).body.code).toBe("price_changed");
    expect((await pay(p.id, c.bill(60_000, await c.open(p.id)))).status).toBe(201);
  });

  it("can still be paid for after the clinic stops offering it", async () => {
    const old = await c.ok(c.manager("POST", "/api/services", { name: "Old service", price: 10_000, kind: "service", barcode: null, unit: "pc", cost: 0, taxRate: 0, reorderLevel: 0, trackStock: false }));
    const p = await c.patient();
    await c.ok(c.cashier("POST", `/api/patients/${p.id}/charges`, { id: uuid(), itemId: old.id, qty: 1_000 }));
    await c.ok(c.manager("PATCH", `/api/services/${old.id}`, { kind: "service", active: false }));
    expect((await c.cashier("POST", `/api/patients/${p.id}/charges`, { id: uuid(), itemId: old.id, qty: 1_000 })).status).toBe(404);
    const sale = await c.ok(pay(p.id, c.bill(10_000, await c.open(p.id))));
    expect(sale.lines[0]).toMatchObject({ name: "Old service", itemId: old.id, total: 10_000 });
  });

  it("goes on a separate line for a visit and for a walk-in without one", async () => {
    const p = await c.patient();
    const other = await c.visit();
    const line = { id: randomUUID(), itemId: c.dressing.id, qty: 1_000 };
    expect((await c.cashier("POST", `/api/patients/${p.id}/charges`, { ...line, appointmentId: other.id })).status).toBe(404);
    await c.ok(c.cashier("POST", `/api/patients/${p.id}/charges`, line));
    expect((await c.account(p.id)).charges.map((x: Charge) => [x.name, x.price])).toEqual([["Dressing", 40_000]]);
  });
});
