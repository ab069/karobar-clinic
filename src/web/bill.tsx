import { can, discountNeedsManager, formatDecimal, type Me, mulDiv, parseDecimal, priceCart, QTY, type Sale } from "karobar-core/shared";
import { api, Checkout, Dialog, Field, Form, Loaded, Money, useLang, useLoad, useSettings, useWhen } from "karobar-core/ui";
import { useState } from "react";
import { type Account, bedDays, bedLines, billLines, type Charge } from "../shared.ts";
import { type About, AboutLine, AddService, Num } from "./parts.tsx";

export const isOpen = (c: Charge) => !c.saleId && !c.cancelledAt;
const worth = (c: { price: number; qty: number }) => mulDiv(c.price, c.qty, QTY);

/** Everything a patient has to pay for, whichever visit or stay it came from. */
export function BillDialog({ me, patientId, about, appointmentId = null, onClose }: { me: Me; patientId: string; about: About; appointmentId?: string | null; onClose: () => void }) {
  const { t } = useLang();
  const account = useLoad<Account>(`/patients/${patientId}/account`);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Charge>();
  // A fresh list starts a fresh bill, so nothing slips into one that somebody already agreed to.
  const [turn, setTurn] = useState(0);
  const again = async () => { await account.reload(); setTurn((n) => n + 1); };
  if (adding) return <AddService me={me} patientId={patientId} about={about} appointmentId={appointmentId} onClose={() => { setAdding(false); void again(); }} />;
  if (removing) return <RemoveCharge charge={removing} about={about} onClose={() => { setRemoving(undefined); void again(); }} />;
  if (!account.data) return <Dialog title={t("Bill")} onClose={onClose}><Loaded from={account}>{() => null}</Loaded></Dialog>;
  return <OpenBill key={turn} me={me} about={about} account={account.data} onAdd={() => setAdding(true)} onRemove={setRemoving} onClose={onClose} />;
}

function OpenBill({ me, about, account, onAdd, onRemove, onClose }: { me: Me; about: About; account: Account; onAdd: () => void; onRemove: (charge: Charge) => void; onClose: () => void }) {
  const { t } = useLang();
  const { settings } = useSettings();
  const today = useWhen().today();
  const { customer, admission } = account;
  const [bill] = useState(() => account.charges.filter(isOpen).toReversed());
  const [chosen, setChosen] = useState(() => new Set(bill.map((c) => c.id)));
  const [discountText, setDiscountText] = useState("");
  const [paying, setPaying] = useState(false);
  const picked = bill.filter((c) => chosen.has(c.id));
  const lines = billLines(picked);
  const discount = discountText.trim() === "" ? 0 : parseDecimal(discountText, 2);
  const full = priceCart(lines, 0, settings.pricesIncludeTax);
  const problem = picked.length === 0 ? "Choose what to pay for" : discount === null || discount > full.subtotal ? "Enter a discount no larger than the bill"
    : discountNeedsManager(discount, full.subtotal) && !can(me, "sales.discount") ? "A discount this large needs a manager" : null;
  const priced = problem ? full : priceCart(lines, discount!, settings.pricesIncludeTax);
  if (paying) {
    return <Checkout total={priced.total} customer={customer} onClose={(sale) => (sale ? onClose() : setPaying(false))}
      send={(paid) => api<Sale>("POST", `/patients/${customer.id}/pay`, { ...paid, discount: priced.discount, chargeIds: picked.map((c) => c.id) })} />;
  }
  const stayed = admission ? bedDays(admission.stays, today).reduce((n, s) => n + s.days, 0) : 0;
  return (
    <Dialog title={t("Bill for {name}", { name: customer.name })} onClose={onClose}>
      <AboutLine of={about} />
      {customer.balance < 0 && <p className="verdict">{t("Paid ahead")} <Money value={-customer.balance} /></p>}
      {customer.balance > 0 && <p className="short">{t("Already owes")} <Money value={customer.balance} /></p>}
      {bill.length === 0 ? <p className="quiet">{t("Nothing to pay right now.")}</p> : (
        <ul className="split">{bill.map((c) => (
          <li key={c.id}>
            <label className="check"><input type="checkbox" checked={chosen.has(c.id)} onChange={(e) => setChosen((now) => {
              const next = new Set(now);
              if (e.target.checked) next.add(c.id); else next.delete(c.id);
              return next;
            })} /><span><bdi>{t(c.name)}</bdi>{c.qty !== QTY && <> <Num>× {formatDecimal(c.qty, 3)}</Num></>}</span></label>
            <Money value={worth(c)} />
            {can(me, "charges.cancel") && <button type="button" className="link" aria-label={t("Remove {name}", { name: t(c.name) })} onClick={() => onRemove(c)}>{t("Remove")}</button>}
          </li>
        ))}</ul>
      )}
      {admission && <p className="hint">{t("In bed for {n} days so far:", { n: stayed })} <Money value={bedLines(admission.stays, today).reduce((n, l) => n + worth(l), 0)} />. {t("Bed days join the bill at discharge.")}</p>}
      <button type="button" onClick={onAdd}>{t("Add a service")}</button>
      {bill.length > 0 && <>
        <Field label={t("Discount")} value={discountText} inputMode="decimal" dir="ltr" placeholder="0" onChange={(e) => setDiscountText(e.target.value)} />
        <dl className="ledger facts">
          {priced.tax > 0 && <div><dt>{t(settings.pricesIncludeTax ? "Tax included" : "Tax")}</dt><dd><Money value={priced.tax} /></dd></div>}
          <div className="grand"><dt>{t("Total")}</dt><dd><Money value={priced.total} /></dd></div>
        </dl>
        <p className="short" role="alert">{problem && t(problem)}</p>
        <button type="button" className="pay" disabled={!!problem} onClick={() => setPaying(true)}>{t("Take payment")}</button>
      </>}
    </Dialog>
  );
}

function RemoveCharge({ charge, about, onClose }: { charge: Charge; about: About; onClose: () => void }) {
  const { t } = useLang();
  return (
    <Dialog title={t("Remove from the bill")} onClose={onClose}>
      <AboutLine of={about} />
      <p><bdi>{t(charge.name)}</bdi> <Money value={worth(charge)} /></p>
      <Form submit={t("Remove from the bill")} onSubmit={async (data) => {
        await api("POST", `/charges/${charge.id}/cancel`, { reason: data.get("reason") });
        onClose();
      }}>
        <Field label={t("Reason")} name="reason" required maxLength={200} autoFocus hint={t("This goes in the activity log. Leave out anything about the patient's health.")} />
      </Form>
    </Dialog>
  );
}
