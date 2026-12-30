import { type Customer, priceCart } from "karobar-core/shared";

export const sexes = ["male", "female", "other"] as const;
export const bloodGroups = ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"] as const;
export const itemKinds = ["service", "test", "medicine"] as const;
export type ItemKind = (typeof itemKinds)[number];
/** What an imported item is until someone says so. It can be billed, but not ordered or prescribed. */
export type ServiceKind = ItemKind | "unsorted";
export type State = "booked" | "waiting" | "with_doctor" | "done" | "cancelled" | "missed";

export interface Service { id: string; name: string; alias: string; unit: string; price: number; active: boolean; kind: ServiceKind }
export interface Doctor { id: string; name: string; speciality: string; fee: number; followUpFee: number; followUpDays: number }

/** Who a patient is. Nothing here is medical. */
export interface Patient {
  id: string; number: number; name: string; phone: string; sex: (typeof sexes)[number]; birthYear: number;
  /** Empty when only an approximate age was given. */
  birthDate: string | null;
}
/** With the address, which tells two people with one name apart. */
export interface FoundPatient extends Patient { address: string }
export interface PatientDetails extends FoundPatient { emergencyName: string; emergencyPhone: string }
export interface Facts { id: string; bloodGroup: string; allergies: string; conditions: string; staffName: string; at: string }

export interface QueueRow {
  id: string; token: number; state: State; day: string; starts: string | null; followUp: boolean; arrivedAt: string | null; putBackAt: string | null;
  patientId: string; patientName: string; patientNumber: number; doctorId: string; doctorName: string;
  /** Only sent to people who take money. */
  phone?: string; due?: number; paid?: boolean;
  /** Called, or something is written. From here on only a doctor can close it. */
  started?: boolean;
  /** Only sent to people who may read medical records. */
  hasVitals?: boolean;
  /** Their doctor has left this clinic, so another one can take them over. */
  leftBehind?: boolean;
}
/** The waiting-room screen gets tokens and doctors, never patients. */
export interface DisplayRow { doctorName: string; speciality: string; now: number | null; next: number[] }

export interface Reading { temperature: number | null; systolic: number | null; diastolic: number | null; pulse: number | null; weight: number | null; oxygen: number | null }
export interface Vitals extends Reading { id: string; at: string; staffName: string }
export interface Note { id: string; at: string; staffName: string; text: string }
export interface Medicine { medicine: string; dose: string; often: string; days: number | null; instructions: string }
/** Something given to the patient. Taking it off the bill doesn't undo that. */
export interface Used { id: string; name: string; unit: string; qty: number; at: string; staffName: string; offBill: boolean }
export interface Test { id: string; name: string; note: string; orderedAt: string; orderedBy: string; cancelledAt: string | null; cancelledBy: string | null; cancelReason: string | null; results: Note[] }

/** What the doctor writes, saved as one piece. */
export interface VisitText { complaint: string; findings: string; diagnosis: string; advice: string; followUpOn: string | null; prescription: Medicine[] }
/** What the patient takes home. */
export type Sheet = Pick<VisitText, "prescription" | "advice" | "followUpOn">;
export interface Correction extends Sheet { id: string; at: string; staffName: string }
export interface Visit extends VisitText {
  id: string; patientId: string; day: string; token: number; state: State; followUp: boolean;
  doctorId: string; doctorName: string; speciality: string; branchName: string;
  /** Whoever had this visit before they left the clinic. */
  takenFrom: string;
  version: number; savedBy: string | null; savedAt: string | null; finishedAt: string | null;
  vitals: Vitals[]; notes: Note[]; tests: Test[]; used: Used[];
  /** Newest first. The newest one is what gets printed. */
  corrections: Correction[];
}
/** What the doctor's screen shows: the visit, who it is, and what to know before treating them. */
export interface OpenVisit extends Visit { patient: Patient; facts: Facts | null }

export interface Bed { id: string; ward: string; name: string; rate: number; active: boolean }
export interface Stay { id: string; bedId: string; ward: string; bed: string; rate: number; fromDay: string; toDay: string | null }
/** An admission as everyone sees it: who is in which bed, and since when. */
export interface Admission {
  id: string; patientId: string; patientName: string; patientNumber: number; doctorId: string; doctorName: string;
  admittedAt: string; dischargedAt: string | null; stays: Stay[];
  /** Still to pay, without bed days that are not billed yet. Only sent to people who take money. */
  due?: number;
}
export interface Chart extends Admission {
  patient: Patient; facts: Facts | null; branchName: string; reason: string; summary: string; dischargedBy: string | null;
  vitals: Vitals[]; notes: Note[]; tests: Test[]; used: Used[];
}
export interface MedicalRecord { patient: PatientDetails; facts: Facts | null; visits: Visit[]; admissions: Chart[] }

export interface LabRow {
  id: string; name: string; note: string; orderedAt: string; orderedBy: string; place: string; paid: boolean; refunded: boolean; answeredAt: string | null; patient: Patient;
}
export interface LabTest extends LabRow { results: Note[] }
/** Lines on one page of the lab's lists. */
export const LAB_PAGE = 100;

export interface Charge extends Billable {
  id: string; addedAt: string; addedBy: string; cancelledAt: string | null; saleId: string | null; saleNumber: number | null; refunded: boolean;
  /** Paid for a test that was never done. */
  undone: boolean;
  /** Refunded, and since put on the bill again as a new line. */
  billedAgain: boolean;
}
/** What reception sees of one patient: money and appointments, nothing medical. */
export interface Account {
  customer: Customer; charges: Charge[]; appointments: Pick<QueueRow, "id" | "day" | "starts" | "token" | "state" | "doctorName">[]; admission: Admission | null;
}
export interface AccessRow { id: number; at: string; staffName: string; role: string; /** Both empty when it was the lab's list, which names many patients. */ patientName: string | null; patientNumber: number | null }
export interface PinChange { id: number; at: string; staffName: string; changedBy: string }
/** Lines on one page of the log of opened records. */
export const ACCESS_PAGE = 100;

// ---- Money

export interface Billable { itemId: string | null; name: string; unit: string; qty: number; price: number; taxRate: number }
/** The lines of a bill. The server charges these and the screen adds up the same ones, so the two always agree. */
export const billLines = (charges: Billable[]) => charges.map(({ itemId, name, unit, qty, price, taxRate }) => (
  { ...(itemId ? { itemId } : {}), name, unit, qty, price, taxRate }));

/** What there is to pay for these charges, with tax where the clinic adds it on top. */
export const dueFor = (charges: Billable[], pricesIncludeTax: boolean) => priceCart(billLines(charges), 0, pricesIncludeTax).total;

/**
 * Bed days: one for each midnight the patient was in the bed, by the clinic's own clock.
 * A move is charged to the bed they slept in, so no day is charged twice.
 * Someone who comes and goes on one day pays for one day, in the last bed.
 */
export function bedDays<T extends { fromDay: string; toDay: string | null }>(stays: T[], today: string): (T & { days: number })[] {
  const counted = stays.map((s) => ({ ...s, days: daysBetween(s.fromDay, s.toDay ?? today) }));
  const last = counted.at(-1);
  if (last && counted.every((s) => s.days === 0)) last.days = 1;
  return counted.filter((s) => s.days > 0);
}
/** Bed days as lines of a bill, for the running total on screen and for the final one. */
export const bedLines = (stays: Stay[], today: string): (Billable & { stayId: string })[] => bedDays(stays, today).map((s) => (
  { stayId: s.id, itemId: null, name: `${s.ward}, ${s.bed}`, unit: "day", qty: s.days * 1000, price: s.rate, taxRate: 0 }));

/** The follow-up fee counts for this many days after the last visit charged in full. A follow-up doesn't start a new period. */
export const isFollowUp = (lastFullVisit: string | null, day: string, followUpDays: number) =>
  lastFullVisit !== null && followUpDays > 0 && daysBetween(lastFullVisit, day) <= followUpDays;

// ---- Dates and people

export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
export const addDays = (day: string, days: number) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);

/** Small children are counted in days, then months. An approximate age is always in years. */
export function ageOf(patient: Pick<Patient, "birthYear" | "birthDate">, today: string): { n: number; unit: "years" | "months" | "days" } {
  const [year, month, day] = today.split("-").map(Number) as [number, number, number];
  if (!patient.birthDate) return { n: Math.max(0, year - patient.birthYear), unit: "years" };
  const [y, m, d] = patient.birthDate.split("-").map(Number) as [number, number, number];
  const months = Math.max(0, (year - y) * 12 + month - m - (day < d ? 1 : 0));
  if (months >= 24) return { n: Math.floor(months / 12), unit: "years" };
  return months > 0 ? { n: months, unit: "months" } : { n: Math.max(0, daysBetween(patient.birthDate, today)), unit: "days" };
}
export const patientNo = (n: number) => `P-${n}`;

/** Boils a name down to its sounds, so Aisha and Ayesha, or Mohammed and Muhammad, come out the same. */
const sound = (word: string) => (word[0] ?? "").replace(/[aeiou]/, "a").replace("q", "k")
  + word.slice(1).replace(/[aeiouyhw]/g, "").replaceAll("q", "k").replace(/(.)\1+/g, "$1");
/** Names that so many people share that they say nothing: Muhammad, M., Syed. */
const common = new Set(["muhammad", "mohammad", "mohammed", "md", "mohd", "m", "syed"].map(sound));
/** True when two people on one phone number could be the same person, not two of one family. */
export function similarName(a: string, b: string): boolean {
  const key = (name: string) => {
    const words = (name.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []).map(sound);
    return words.find((w) => !common.has(w)) ?? words[0];
  };
  return key(a) !== undefined && key(a) === key(b);
}

/** What a reading may be, to catch slips of the finger. It says nothing about what is healthy. `scale` is its decimals. */
export const readingRanges = {
  temperature: { min: 800, max: 1150, scale: 1 }, systolic: { min: 40, max: 300, scale: 0 }, diastolic: { min: 20, max: 200, scale: 0 },
  pulse: { min: 20, max: 250, scale: 0 }, weight: { min: 300, max: 400_000, scale: 3 }, oxygen: { min: 40, max: 100, scale: 0 },
} as const satisfies Record<keyof Reading, { min: number; max: number; scale: number }>;
