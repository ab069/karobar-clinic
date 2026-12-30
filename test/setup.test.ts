import { afterAll, beforeAll, expect, it } from "vitest";
import type { Service } from "../src/shared.ts";
import { type Clinic, openClinic } from "./clinic.ts";

let c: Clinic;
beforeAll(async () => { c = await openClinic(); });
afterAll(() => c.close());

const kindOf = async (id: string) => ((await c.ok(c.manager("GET", "/api/services"))) as Service[]).find((s) => s.id === id)!.kind;

it("doesn't guess what an imported item is, and can't be told by accident", async () => {
  const [test, medicine] = [await c.shop.item({ name: "Hepatitis B test", trackStock: true }), await c.shop.item({ name: "Syrup" })];
  expect(await kindOf(test.id)).toBe("unsorted");
  await c.ok(c.manager("PATCH", `/api/services/${test.id}`, { price: 20_000 }));
  expect(await kindOf(test.id)).toBe("unsorted");
  expect(await c.ok(c.manager("POST", "/api/services/sort", { kind: "test", itemIds: [test.id] }))).toEqual({ sorted: 1 });
  // Someone else's page from before that: what is sorted stays as it is.
  expect(await c.ok(c.manager("POST", "/api/services/sort", { kind: "medicine", itemIds: [test.id, medicine.id] }))).toEqual({ sorted: 1 });
  expect([await kindOf(test.id), await kindOf(medicine.id)]).toEqual(["test", "medicine"]);
  await c.ok(c.manager("PATCH", `/api/services/${medicine.id}`, { kind: "service" }));
  const [log] = await c.sql`select detail from audit_log where action = 'service.kind' and entity_id = ${medicine.id}`;
  expect(log!.detail).toEqual({ name: "Syrup", from: { kind: "medicine" }, to: { kind: "service" } });
});

it("changes only the fees that were sent", async () => {
  await c.ok(c.owner("PATCH", `/api/doctors/${c.doctorId}`, { fee: 190_000 }));
  expect(await c.ok(c.owner("PATCH", `/api/doctors/${c.doctorId}`, { speciality: "Heart specialist" }))).toEqual({ ...c.details, fee: 190_000, speciality: "Heart specialist" });
});
