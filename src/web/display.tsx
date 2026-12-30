import { Loaded, useLang, useLoad } from "karobar-core/ui";
import { useRef } from "react";
import type { DisplayRow } from "../shared.ts";
import { Num } from "./parts.tsx";

/** For a screen on the waiting-room wall. Tokens only, never a name. */
export function DisplayScreen() {
  const { t } = useLang();
  const board = useRef<HTMLElement>(null);
  const rows = useLoad<DisplayRow[]>("/display", 4_000);
  return (
    <section className="wide board" ref={board}>
      <div className="title"><h1>{t("Now serving")}</h1>
        <button type="button" className="full" onClick={() => void board.current!.requestFullscreen?.()}>{t("Fill the screen")}</button></div>
      <Loaded from={rows}>{(all) => all.length === 0 ? <p className="quiet">{t("No tokens given out yet today.")}</p> : (
        <ul>{all.map((d, i) => (
          <li key={i} className="ledger">
            <h2><bdi>{d.doctorName}</bdi> <small><bdi>{d.speciality}</bdi></small></h2>
            <p className="now"><Num>{d.now ?? "–"}</Num></p>
            <p className="next">{d.next.length > 0 ? <>{t("Next")} {d.next.map((n) => <Num key={n}>{n}</Num>)}</> : t("Nobody waiting")}</p>
          </li>
        ))}</ul>
      )}</Loaded>
    </section>
  );
}
