import type { Me } from "karobar-core/shared";
import { Dialog, type SignOut, useLang } from "karobar-core/ui";
import { type ComponentType, useEffect, useState } from "react";
import { allDrafts, changed, clearTab, draftKey, isOnScreen, type Kept, useDrafts } from "./drafts.ts";
import { dropDraft, resume, saveAll, stateOf, stopAll } from "./writing.ts";

/** Set while someone who is signing out has to decide what happens to writing that isn't saved. */
let decide: ((leave: boolean) => void) | undefined;
let leaving = false;
/** Who this page belongs to. */
let owner: string | undefined;

const forget = (me?: Me) => { if (!me) stopAll(); clearTab(me); };

/** Saves what it can before signing out, and asks about the rest. */
export const signOutSafely: SignOut = async (go) => {
  await Promise.race([saveAll(), new Promise((done) => setTimeout(done, 4_000))]);
  if (allDrafts().length > 0) {
    const leave = await new Promise<boolean>((answer) => { decide = answer; changed(); });
    decide = undefined;
    changed();
    if (!leave) return;
  }
  await go();
  owner = undefined;
  forget();
};

/** Watches over writing the server doesn't have. Call it once, before anything is shown. */
export function guardWriting(): void {
  window.addEventListener("beforeunload", (e) => { if (!leaving && allDrafts().length > 0) e.preventDefault(); });
  window.addEventListener("focus", () => void checkPerson());
  document.addEventListener("visibilitychange", () => void checkPerson());
  // The server refuses to save under another name, and this then finds out whether that was the reason.
  window.addEventListener("karobar:signed-out", () => void checkPerson());
}

/** Tabs of one browser share one sign-in. If somebody else signed in, nothing of the first person may stay here, so the page starts again as theirs. */
async function checkPerson(): Promise<void> {
  if (!owner) return;
  const res = await fetch("/api/me", { headers: { "x-karobar": "1" } }).catch(() => null);
  if (!res?.ok || (await res.json() as Me).id === owner) return;
  leaving = true;
  forget();
  location.reload();
}

/** A page of the app, with a warning above it while something isn't saved. */
export function guarded(Screen: ComponentType<{ me: Me }>) {
  return function Guarded({ me }: { me: Me }) {
    useEffect(() => {
      owner = me.id;
      forget(me);
      resume(me);
    }, [me]);
    return <><Unsaved me={me} /><Screen me={me} /></>;
  };
}

type Draft = { key: string; kept: Kept };
function Unsaved({ me }: { me: Me }) {
  const { t } = useLang();
  useDrafts();
  const [looking, setLooking] = useState(false);
  const all = allDrafts().filter((d) => d.key.startsWith(draftKey(me, "")));
  if (decide) {
    return (
      <Dialog title={t("This isn't saved yet")} onClose={() => decide?.(false)}>
        <p>{t("Signing out clears this browser, so whatever isn't saved would be gone. Save it first, or throw it away.")}</p>
        <DraftList drafts={all} />
        <div className="actions">
          <button type="button" className="primary" autoFocus onClick={() => decide?.(false)}>{t("Stay signed in")}</button>
          <button type="button" onClick={() => decide?.(true)}>{t("Throw it away and sign out")}</button>
        </div>
      </Dialog>
    );
  }
  // A visit that is saving itself right now needs no warning.
  const waiting = all.filter(({ key }) => !isOnScreen(key) && !["unsaved", "saving"].includes(stateOf(key)?.kind ?? ""));
  return (
    <>
      {waiting.length > 0 && (
        <div className="problem unsaved" role="status">
          <p>{t("Not saved yet:")} {waiting.map(({ key, kept }, i) => <span key={key}>{i > 0 && ", "}{t(kept.what)} <bdi>{kept.about}</bdi></span>)}</p>
          <button type="button" onClick={() => setLooking(true)}>{t("Look at it")}</button>
        </div>
      )}
      {looking && (
        <Dialog title={t("Not saved yet")} onClose={() => setLooking(false)}>
          {waiting.length === 0 ? <p>{t("Everything is saved")}</p> : <>
            <p>{t("A visit is saved by itself once the server can be reached. For anything else, open the same form again: your words are still in it.")}</p>
            <DraftList drafts={waiting} onDrop={dropDraft} />
          </>}
        </Dialog>
      )}
    </>
  );
}

function DraftList({ drafts, onDrop }: { drafts: Draft[]; onDrop?: (key: string) => void }) {
  const { t } = useLang();
  const why = (key: string) => {
    const kind = stateOf(key)?.kind;
    return kind === "conflict" ? t("It was also changed on another screen. Open the visit and choose which version to keep.")
      : kind === "finished" ? t("This visit was finished on another screen. What you wrote here is not in it. Add what matters as a note.") : null;
  };
  return (
    <ul className="notes">{drafts.map(({ key, kept }) => {
      const reason = why(key);
      return (
        <li key={key}>
          <h3>{t(kept.what)} <bdi>{kept.about}</bdi></h3>
          {reason && <p className="short">{reason}</p>}
          <p><bdi>{kept.text}</bdi></p>
          {onDrop && <button type="button" className="link" onClick={() => onDrop(key)}>{t("Throw this away")}</button>}
        </li>
      );
    })}</ul>
  );
}
