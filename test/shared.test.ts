import { describe, expect, it } from "vitest";
import { ageOf, bedDays, daysBetween, isFollowUp, similarName } from "../src/shared.ts";

describe("bed days", () => {
  const stay = (bed: string, fromDay: string, toDay: string | null) => ({ bed, fromDay, toDay });
  const count = (stays: ReturnType<typeof stay>[], today = "2026-03-10") => bedDays(stays, today).map((s) => [s.bed, s.days]);
  it("counts midnights, and a stay within one day as one day", () => {
    expect(count([stay("A", "2026-03-01", "2026-03-01")])).toEqual([["A", 1]]);
    expect(count([stay("A", "2026-03-01", "2026-03-02")])).toEqual([["A", 1]]);
    expect(count([stay("A", "2026-03-01", "2026-03-04")])).toEqual([["A", 3]]);
    expect(count([stay("A", "2026-02-27", "2026-03-02")])).toEqual([["A", 3]]);
  });
  it("runs up to today while the patient is still here", () => {
    expect(count([stay("A", "2026-03-08", null)])).toEqual([["A", 2]]);
    expect(count([stay("A", "2026-03-10", null)])).toEqual([["A", 1]]);
  });
  it("charges a move to the bed the patient slept in, and no day twice", () => {
    expect(count([stay("A", "2026-03-01", "2026-03-03"), stay("B", "2026-03-03", "2026-03-04")])).toEqual([["A", 2], ["B", 1]]);
    expect(count([stay("A", "2026-03-01", "2026-03-02"), stay("B", "2026-03-02", "2026-03-02"), stay("C", "2026-03-02", "2026-03-03")])).toEqual([["A", 1], ["C", 1]]);
    expect(count([stay("A", "2026-03-01", "2026-03-01"), stay("B", "2026-03-01", "2026-03-01")])).toEqual([["B", 1]]);
  });
});

it("applies the follow-up fee up to the last day, and never when it is switched off", () => {
  const on = (day: string, days = 7) => isFollowUp("2026-02-25", day, days);
  expect([on("2026-02-25"), on("2026-03-04"), on("2026-03-05")]).toEqual([true, true, false]);
  expect([on("2026-02-25", 0), isFollowUp(null, "2026-03-01", 7)]).toEqual([false, false]);
  expect(daysBetween("2028-02-28", "2028-03-01")).toBe(2);
});

it("gives a baby's age in days and months", () => {
  const age = (birthDate: string | null, today: string) => Object.values(ageOf({ birthDate, birthYear: 2024 }, today));
  expect(age("2026-03-01", "2026-03-01")).toEqual([0, "days"]);
  expect(age("2026-02-15", "2026-03-14")).toEqual([27, "days"]);
  expect(age("2026-02-15", "2026-03-15")).toEqual([1, "months"]);
  expect(age("2024-03-16", "2026-03-15")).toEqual([23, "months"]);
  expect(age("2024-03-15", "2026-03-15")).toEqual([2, "years"]);
  expect(age("1990-12-31", "2026-12-30")).toEqual([35, "years"]);
  expect(age(null, "2026-01-01")).toEqual([2, "years"]);
});

it("knows one person spelled two ways from two people in one family", () => {
  for (const [a, b] of [["Ayesha Khan", "Aisha Khan"], ["Muhammad Bilal", "Mohd. Bilal Ahmed"], ["Fatima", "Fatimah Noor"], ["Usman Ali", "M Osman"], ["احمد علی", "احمد"], ["Muhammad", "Mohammed"]] as const) {
    expect(similarName(a, b), `${a}, ${b}`).toBe(true);
  }
  for (const [a, b] of [["Ali Khan", "Sara Khan"], ["Muhammad Bilal", "Muhammad Hamza"], ["Zainab Noor", "Fatima Noor"], ["", "Ali"]] as const) {
    expect(similarName(a, b), `${a}, ${b}`).toBe(false);
  }
});
