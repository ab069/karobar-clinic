import type { Me } from "karobar-core/shared";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

/**
 * Medical writing the server doesn't have yet. It is kept in the memory of this page, under the person who wrote it, so a dropped
 * connection, a closed dialog, another page or a session that ran out loses nothing. It is never stored in the browser, where someone
 * else at this computer could find it, so a reload loses it after the browser has asked. Signing out clears it, and so does someone else signing in.
 */
export interface Kept {
  /** What it is, as a phrase to translate, and who it is about. */
  what: string; about: string;
  /** The writing itself in plain words, so the person can decide what to do with it. */
  text: string;
  data: unknown;
}
const PREFIX = "karobar:draft:";
const drafts = new Map<string, Kept>();
export const draftKey = (me: Me, name: string) => `${PREFIX}${me.id}:${name}`;

let turn = 0;
const listeners = new Set<() => void>();
export const changed = () => { turn++; for (const tell of listeners) tell(); };
const listen = (tell: () => void) => { listeners.add(tell); return () => { listeners.delete(tell); }; };
export const useDrafts = () => useSyncExternalStore(listen, () => turn);

export const readDraft = (key: string): Kept | null => drafts.get(key) ?? null;
export function keepDraft(key: string, kept: Kept | null): void {
  // A copy, because the writer goes on changing its own.
  if (kept) drafts.set(key, structuredClone(kept)); else drafts.delete(key);
  changed();
}
export const allDrafts = () => [...drafts].map(([key, kept]) => ({ key, kept }));
/** Removes everything this app keeps in the tab, except what belongs to `me`. */
export function clearTab(me?: Me): void {
  const others = (key: string) => key.startsWith("karobar:") && !(me && key.includes(`:${me.id}`));
  for (const key of drafts.keys()) if (others(key)) drafts.delete(key);
  for (const key of Object.keys(sessionStorage)) if (others(key)) sessionStorage.removeItem(key); // which visit was open
  changed();
}

/** Open on screen now, so nobody needs to be reminded of it. */
const onScreen = new Set<string>();
export const isOnScreen = (key: string) => onScreen.has(key);
export function showing(key: string): () => void {
  onScreen.add(key);
  changed();
  return () => { onScreen.delete(key); changed(); };
}

/** State of a form that survives until it is saved. `textOf` puts the whole value into words. A value that reads the same as at the start isn't kept. */
export function useDraft<T>(me: Me, name: string, of: { what: string; about: string }, start: () => T, textOf: (value: T) => string) {
  const key = draftKey(me, name);
  const [value, setValue] = useState<T>(() => (readDraft(key)?.data as T | undefined) ?? start());
  const [untouched] = useState(() => textOf(start()));
  const latest = useRef(value);
  useEffect(() => showing(key), [key]);
  const set = (part: Partial<T>) => {
    latest.current = { ...latest.current, ...part };
    setValue(latest.current);
    const text = textOf(latest.current);
    keepDraft(key, text === untouched ? null : { ...of, text, data: latest.current });
  };
  /** Saved, so start again with an empty form. */
  const done = useCallback(() => {
    keepDraft(key, null);
    latest.current = start();
    setValue(latest.current);
  }, [key]);
  return { value, set, done };
}
