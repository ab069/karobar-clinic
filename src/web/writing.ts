import type { Me } from "karobar-core/shared";
import { api, ApiError } from "karobar-core/ui";
import { useEffect, useState, useSyncExternalStore } from "react";
import { type Medicine, type OpenVisit, patientNo, type Sheet, type VisitText } from "../shared.ts";
import { allDrafts, changed, draftKey, keepDraft, readDraft, showing } from "./drafts.ts";

const tidyLine = (m: Medicine): Medicine => ({ medicine: m.medicine.trim(), dose: m.dose.trim(), often: m.often.trim(), days: m.days, instructions: m.instructions.trim() });
/** What gets saved: no loose spaces and no empty lines, with the fields always in one order so two versions can be compared. */
export const tidySheet = (v: Sheet): Sheet => ({
  advice: v.advice.trim(), followUpOn: v.followUpOn,
  prescription: v.prescription.map(tidyLine).filter((m) => m.medicine || m.dose || m.often || m.days || m.instructions),
});
const tidy = (v: VisitText): VisitText => ({ complaint: v.complaint.trim(), findings: v.findings.trim(), diagnosis: v.diagnosis.trim(), ...tidySheet(v) });
export const same = (a: VisitText, b: VisitText) => JSON.stringify(tidy(a)) === JSON.stringify(tidy(b));
export const checkLines = (sheet: Sheet) => {
  if (sheet.prescription.some((m) => !m.medicine)) throw new Error("Write the name of each medicine, or remove its line");
};
export const sheetWords = (v: Sheet) => [...v.prescription.map((m) => [m.medicine, m.dose, m.often, m.days, m.instructions].filter(Boolean).join(", ")), v.advice, v.followUpOn].filter(Boolean).join("\n");

/** Writing the server doesn't have, the version it was written over, and what was sent without hearing back. */
export interface VisitDraft { id: string; version: number; text: VisitText; sent: VisitText[] }
export type Saving = { kind: "saved" | "unsaved" | "saving" | "offline" | "finished" } | { kind: "problem"; message: string } | { kind: "conflict"; theirs: OpenVisit };

interface Now { text: VisitText; state: Saving }

const RETRY = 5_000;
/** The writers whose work isn't safely on the server, or whose visit is on screen. They keep trying when the doctor goes to another page. */
const writers = new Map<string, Writer>();
/** What was saved last, for a visit that was asked for just before the save arrived. */
const newest = new Map<string, { version: number; text: VisitText }>();

/** Saves one visit, by itself, for as long as it takes. */
class Writer {
  #now: Now;
  #listeners = new Set<() => void>();
  readonly #key: string;
  readonly #id: string;
  readonly #about: string;
  /** What the server had when we last heard. No text means we don't know yet whether the last save arrived. */
  #server: { version: number; text: VisitText | null };
  #sent: VisitText[];
  #line: Promise<unknown> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #shown = false;
  #stopped = false;

  constructor(key: string, about: string, from: VisitDraft | OpenVisit) {
    this.#key = key;
    this.#about = about;
    this.#id = from.id;
    const draft = "sent" in from;
    this.#now = { text: draft ? from.text : tidy(from), state: { kind: draft ? "unsaved" : "saved" } };
    this.#server = { version: from.version, text: draft ? null : tidy(from) };
    this.#sent = draft ? from.sent : [];
  }

  subscribe = (tell: () => void) => { this.#listeners.add(tell); return () => { this.#listeners.delete(tell); }; };
  now = () => this.#now;
  get #isSaved() { return this.#server.text !== null && same(this.#now.text, this.#server.text); }

  #set(next: Partial<Now>) {
    this.#now = { ...this.#now, ...next };
    clearTimeout(this.#timer);
    const { kind } = this.#now.state;
    if (!this.#stopped && (kind === "unsaved" || kind === "offline")) this.#timer = setTimeout(() => { this.save().catch(() => {}); }, kind === "offline" ? RETRY : 800);
    for (const tell of this.#listeners) tell();
    if (!this.#shown && kind === "saved") writers.delete(this.#key);
    changed();
  }
  #keep() {
    if (this.#stopped) return;
    const { text } = this.#now;
    const words = [text.complaint, text.findings, text.diagnosis, sheetWords(text)].filter(Boolean).join("\n");
    keepDraft(this.#key, this.#isSaved ? null : { what: "Visit", about: this.#about, text: words, data: { id: this.#id, version: this.#server.version, text, sent: this.#sent } satisfies VisitDraft });
  }

  change(part: Partial<VisitText>) {
    this.#set({ text: { ...this.#now.text, ...part } });
    this.#keep();
    if (this.#now.state.kind !== "conflict") this.#set({ state: { kind: this.#isSaved ? "saved" : "unsaved" } });
  }

  /** Saves whatever is written now, one save at a time, and gives the version that holds it. */
  save(): Promise<number> {
    const work = async () => {
      if (this.#now.state.kind === "conflict") throw new Error("This visit was changed on another screen");
      while (!this.#isSaved) {
        const text = tidy(this.#now.text);
        checkLines(text);
        this.#set({ state: { kind: "saving" } });
        this.#sent.push(text);
        this.#keep();
        try {
          const { version } = await api<{ version: number }>("PUT", `/visits/${this.#id}`, { version: this.#server.version, ...text });
          this.#server = { version, text };
          if (!this.#stopped) newest.set(this.#key, { version, text });
        } catch (e) {
          if (!(e instanceof ApiError && e.code === "visit_changed")) throw e;
          const theirs = await api<OpenVisit>("GET", `/visits/${this.#id}`);
          // Finding one of our own there is not a colleague's change.
          if (!this.#sent.some((s) => same(s, theirs))) {
            this.#set({ state: { kind: "conflict", theirs } });
            throw e;
          }
          this.#server = { version: theirs.version, text: tidy(theirs) };
        }
        this.#sent = [];
        this.#keep();
      }
      this.#set({ state: { kind: "saved" } });
      return this.#server.version;
    };
    const turn = this.#line.then(work).catch((e: Error) => {
      const { kind } = this.#now.state;
      if (e instanceof ApiError && e.status === 401) this.stop(); // until this person signs in again
      if (e instanceof ApiError && e.code === "visit_finished") this.#set({ state: { kind: "finished" } });
      else if (kind !== "conflict") this.#set({ state: e instanceof ApiError && (e.status === 0 || e.status === 401 || e.status >= 500) ? { kind: "offline" } : { kind: "problem", message: e.message } });
      throw e;
    });
    this.#line = turn.catch(() => {});
    return turn;
  }

  /** Two screens wrote in this visit, and the doctor has looked at both. */
  settle(theirs: OpenVisit, keepMine: boolean) {
    this.#server = { version: theirs.version, text: tidy(theirs) };
    this.#sent = [];
    this.#set({ ...(keepMine ? {} : { text: tidy(theirs) }), state: { kind: "unsaved" } });
    this.#keep();
    this.save().catch(() => {});
  }

  show() {
    this.#shown = true;
    writers.set(this.#key, this);
    const hide = showing(this.#key);
    return () => {
      this.#shown = false;
      hide();
      if (this.#isSaved) writers.delete(this.#key); else this.save().catch(() => {});
    };
  }
  stop() { this.#stopped = true; clearTimeout(this.#timer); writers.delete(this.#key); }
}

export const visitKey = (me: Me, id: string) => draftKey(me, `visit:${id}`);
export const leftOver = (me: Me, id: string) => (readDraft(visitKey(me, id))?.data ?? null) as VisitDraft | null;
export const dropDraft = (key: string) => { writers.get(key)?.stop(); keepDraft(key, null); };
export const stateOf = (key: string) => writers.get(key)?.now().state;

/** Picks up what this person wrote before their session ran out. */
export function resume(me: Me): void {
  for (const { key, kept } of allDrafts()) {
    if (!key.startsWith(draftKey(me, "visit:")) || writers.has(key)) continue;
    const writer = new Writer(key, kept.about, kept.data as VisitDraft);
    writers.set(key, writer);
    writer.save().catch(() => {});
  }
}
export const saveAll = () => Promise.allSettled([...writers.values()].map((w) => w.save()));
/** Stops every writer and forgets what it held, except what belongs to `me`. */
export function stopAll(me?: Me): void {
  const others = (key: string) => !(me && key.startsWith(draftKey(me, "")));
  for (const [key, w] of writers) if (others(key)) w.stop();
  for (const key of newest.keys()) if (others(key)) newest.delete(key);
}
window.addEventListener("online", () => void saveAll());

export function useWriting(visit: OpenVisit, me: Me, reload: () => Promise<void>) {
  const [writer] = useState(() => {
    const key = visitKey(me, visit.id);
    const kept = leftOver(me, visit.id);
    const saved = newest.get(key);
    const from = saved && saved.version > visit.version ? { ...visit, ...saved.text, version: saved.version } : visit;
    return (kept && writers.get(key)) ?? new Writer(key, `${visit.patient.name} ${patientNo(visit.patient.number)}`, kept ?? from);
  });
  const { text, state } = useSyncExternalStore(writer.subscribe, writer.now);
  useEffect(() => writer.show(), [writer]);
  // After signing in again there is something to send at once.
  useEffect(() => { if (writer.now().state.kind === "unsaved") writer.save().catch(() => {}); }, [writer]);
  useEffect(() => { if (state.kind === "finished") void reload(); }, [state.kind, reload]);
  return { text, state, change: (part: Partial<VisitText>) => writer.change(part), save: () => writer.save(), settle: (theirs: OpenVisit, mine: boolean) => writer.settle(theirs, mine) };
}
