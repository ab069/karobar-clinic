import { can, type Me } from "karobar-core/shared";
import { api, ApiError, Dialog, Form, Loaded, newId, TextArea, useLang, useLoad, useToast, useWhen } from "karobar-core/ui";
import { useState } from "react";
import { LAB_PAGE, type LabRow, type LabTest, type Note } from "../shared.ts";
import { useDraft } from "./drafts.ts";
import { type About, aboutText, CloseTest, Newer, Notes, REFRESH, Who } from "./parts.tsx";

const aboutRow = (x: LabRow): About => ({ name: x.patient.name, number: x.patient.number });

export function LabScreen({ me }: { me: Me }) {
  const { t } = useLang();
  const [open, setOpen] = useState<LabRow>();
  const [closing, setClosing] = useState<LabRow>();
  const [turn, setTurn] = useState(0);
  const answers = can(me, "lab.write");
  const again = () => { setOpen(undefined); setClosing(undefined); setTurn(turn + 1); };
  return (
    <section>
      <h1>{t("Lab and imaging")}</h1>
      <LabList key={`waiting${turn}`} title={t("Waiting for a result")} path="/lab?" onOpen={setOpen}
        empty={t(answers ? "Nothing to do. Tests appear here when a doctor orders them." : "Nothing is waiting. Tests you order from a visit appear here.")} />
      <LabList key={`answered${turn}`} title={t("Answered")} path="/lab?answered=1&" onOpen={setOpen} empty={t("No test has been answered yet.")} />
      {open && <TestDialog me={me} row={open} answers={answers} onClose={again} onWontDo={() => { setOpen(undefined); setClosing(open); }} />}
      {closing && <CloseTest test={closing} about={aboutRow(closing)} onClose={again} />}
    </section>
  );
}

/** One page of tests, newest first. It says so when there are more, so an order can't go unseen. */
function LabList({ title, path, empty, onOpen }: { title: string; path: string; empty: string; onOpen: (row: LabRow) => void }) {
  const { t } = useLang();
  const when = useWhen();
  const [skip, setSkip] = useState(0);
  const tests = useLoad<LabRow[]>(`${path}skip=${skip}`, REFRESH);
  return (
    <>
      <h2>{title}</h2>
      <Loaded from={tests}>{(rows) => (
        <>
          {rows.length === 0 ? <p className="quiet">{skip ? t("There are no older ones.") : empty}</p> : (
            <div className="scroll"><table className="ledger rows">
              <thead><tr><th>{t("Test")}</th><th>{t("Patient")}</th><th>{t("Ordered")}</th><th>{t("Fee")}</th></tr></thead>
              <tbody>{rows.map((x) => (
                <tr key={x.id}>
                  <td><button type="button" className="link" onClick={() => onOpen(x)}><bdi>{x.name}</bdi></button>{x.note && <small className="under"><bdi>{x.note}</bdi></small>}</td>
                  <td><bdi>{x.patient.name}</bdi> <small className="under"><Who patient={x.patient} />{x.place && <> <bdi>{x.place}</bdi></>}</small></td>
                  <td>{when.full(x.orderedAt)}<small className="under"><bdi>{x.orderedBy}</bdi></small></td>
                  <td>{x.refunded ? <span className="tag">{t("Refunded")}</span> : x.paid ? <span className="tag paid">{t("Paid")}</span> : <span className="tag wait">{t("Not paid yet")}</span>}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
          {(skip > 0 || rows.length === LAB_PAGE) && (
            <div className="actions">
              <p className="hint">{t("Newest first, {n} at a time. This is page {page}.", { n: LAB_PAGE, page: skip / LAB_PAGE + 1 })}</p>
              {skip > 0 && <button type="button" onClick={() => setSkip(skip - LAB_PAGE)}>{t("Show newer")}</button>}
              {rows.length === LAB_PAGE && <button type="button" onClick={() => setSkip(skip + LAB_PAGE)}>{t("Show older")}</button>}
            </div>
          )}
        </>
      )}</Loaded>
    </>
  );
}

function TestDialog({ me, row, answers, onClose, onWontDo }: { me: Me; row: LabRow; answers: boolean; onClose: () => void; onWontDo: () => void }) {
  const { t } = useLang();
  const test = useLoad<LabTest>(`/lab/${row.id}`);
  return (
    <Dialog title={row.name} onClose={onClose}>
      <p><strong><bdi>{row.patient.name}</bdi></strong> <Who patient={row.patient} /></p>
      {row.note && <p><bdi>{row.note}</bdi></p>}
      <Loaded from={test}>{({ results }) => (
        <>
          {results.length > 0 ? <Notes notes={results} /> : !answers && <p className="quiet">{t("Waiting for the lab")}</p>}
          {answers && <ResultForm me={me} row={row} results={results} reload={test.reload} onClose={onClose} />}
          {results.length === 0 && <button type="button" className="link" onClick={onWontDo}>{t("Won't be done")}</button>}
        </>
      )}</Loaded>
    </Dialog>
  );
}

function ResultForm({ me, row, results, reload, onClose }: { me: Me; row: LabRow; results: Note[]; reload: () => Promise<void>; onClose: () => void }) {
  const { t } = useLang();
  const when = useWhen();
  const toast = useToast();
  const latest = results[0];
  const { value, set, done } = useDraft(me, `result:${row.id}`, { what: "Lab result", about: `${aboutText(aboutRow(row))}, ${row.name}` },
    () => ({ id: newId(), since: latest?.id ?? null, text: "" }), (v) => v.text.trim());
  return (
    <>
      {latest && latest.id !== value.since && latest.id !== value.id && (
        <Newer text={t("{name} answered this test at {time}, after you started. Read their result. If yours is still needed, it is sent as a correction.", { name: latest.staffName, time: when.full(latest.at) })} onRead={() => set({ since: latest.id })}>
          <p><bdi>{latest.text}</bdi></p>
        </Newer>)}
      <Form submit={t(results.length > 0 ? "Send the corrected result" : "Send the result")} onSubmit={async () => {
        try {
          await api("POST", `/lab/${row.id}/result`, value);
        } catch (e) {
          if (e instanceof ApiError && e.code === "already_saved") set({ id: newId() });
          await reload();
          throw e;
        }
        done();
        toast(t("The doctor can see it now"));
        onClose();
      }}>
        <TextArea label={t(results.length > 0 ? "Corrected result" : "Result")} value={value.text} onChange={(e) => set({ text: e.target.value })} rows={7} required maxLength={10_000} autoFocus
          hint={t("Check the patient's name and number first. The doctor sees this at once, and it can't be deleted.")} />
      </Form>
    </>
  );
}
