import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { accessible, send, shot, signIn, signInHere, signOut } from "./helpers.ts";

test.describe.configure({ mode: "serial" });

const press = (page: Page, name: string | RegExp) => page.getByRole("button", { name }).click();
const link = async (page: Page, name: string) => {
  const to = page.getByRole("navigation").getByRole("link", { name });
  await to.click();
  await expect(to).toHaveAttribute("aria-current", "page");
};
/** The doctor opens the visit of one of the patients who are with them. */
const openVisit = (page: Page, name: string) => page.getByRole("listitem").filter({ hasText: name }).getByRole("button", { name: "Open", exact: true }).click();
const id = () => crypto.randomUUID();
const get = async (page: Page, path: string) => (await page.request.get(`/api${path}`, { headers: { "x-karobar": "1" } })).json();
const patch = async (page: Page, path: string, data: object) => {
  const res = await page.request.patch(`/api${path}`, { data, headers: { "x-karobar": "1" } });
  expect(res.ok(), await res.text()).toBe(true);
};
/** Everything of ours that is left in this tab. */
const kept = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("karobar:")));

interface Named { id: string; name: string }
let boss: Page;
let staff: Named[] = [];
let doctor = "";
let bed = 0;
const idOf = (name: string) => staff.find((s) => s.name === name)!.id;
let phone = 7_000;
async function patient(name: string, address = "") {
  const p = { id: id(), name, phone: `0300 555${phone++}`, sex: "female", age: 30, address, emergencyName: "", emergencyPhone: "" };
  await send(boss, "/patients", p);
  return p;
}
/** A new patient with a token, waiting for Dr. Amna. */
async function waiting(name: string) {
  const p = await patient(name);
  const appointment = id();
  await send(boss, "/appointments", { id: appointment, patientId: p.id, doctorId: doctor });
  return { ...p, appointment };
}
/** A page of its own for one person, as on their own computer. */
async function person(context: BrowserContext | null, code: string) {
  const page = await (context ?? await boss.context().browser()!.newContext()).newPage();
  page.on("dialog", (d) => void d.accept());
  await signIn(page, code);
  return page;
}
const cut = (page: Page) => page.context().route("**/api/**", (route) => route.abort());
const mend = (page: Page) => page.context().unroute("**/api/**");

test.beforeAll(async ({ browser }) => {
  boss = await browser.newPage();
  await signIn(boss, "owner");
  for (const [code, name, role] of [["amna", "Dr. Amna Khalid", "doctor"], ["faisal", "Dr. Faisal Mir", "doctor"], ["mona", "Mona", "manager"], ["rafi", "Rafi", "cashier"], ["nida", "Nida", "nurse"], ["latif", "Latif", "lab"], ["lubna", "Lubna", "lab"]]) {
    await send(boss, "/staff", { code, name, role, secret: "246810" });
  }
  staff = await get(boss, "/staff");
  doctor = idOf("Dr. Amna Khalid");
  await patch(boss, `/doctors/${doctor}`, { fee: 100_000 });
  for (const [name, price, kind] of [["Urine test", 50_000, "test"], ["Stitches", 80_000, "service"]]) {
    await send(boss, "/services", { name, price, kind, trackStock: false, barcode: null, unit: "pc", cost: 0, taxRate: 0, reorderLevel: 0 });
  }
  for (let n = 1; n <= 4; n++) await send(boss, "/beds", { ward: "Recovery", name: String(n), rate: 100_000 });
});
test.afterAll(() => boss.close());

const service = async (name: string) => ((await get(boss, "/services")) as Named[]).find((s) => s.name === name)!.id;

test("a manager removes something from a bill, and bills a wrong refund again", async () => {
  const p = await waiting("Farida Bano");
  await send(boss, `/patients/${p.id}/charges`, { id: id(), itemId: await service("Stitches"), qty: 1_000, appointmentId: null });
  const page = await person(null, "mona");
  const dialog = page.getByRole("dialog");
  await link(page, "Patients");
  await press(page, "Farida Bano");
  await press(page, "Open the bill");
  await accessible(page);
  await press(page, "Remove Stitches");
  await expect(dialog).toContainText("Farida Bano");
  await accessible(page);
  await dialog.getByLabel("Reason").fill("Added to the wrong patient");
  await dialog.getByRole("button", { name: "Remove from the bill" }).click();
  await expect(dialog.locator(".grand")).toContainText("Rs 1,000");
  await expect(dialog).not.toContainText("Stitches");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("row", { name: /Stitches/ })).toContainText("Removed");

  await send(page, "/shift/open", { openingFloat: 0 });
  const [fee] = (await get(page, `/patients/${p.id}/account`)).charges.filter((c: { cancelledAt: string | null }) => !c.cancelledAt);
  const sale = await send(page, `/patients/${p.id}/pay`, { id: id(), expectedTotal: 100_000, chargeIds: [fee.id], payments: [{ method: "cash", tendered: 100_000 }] });
  await send(page, `/sales/${sale.id}/refund`, { id: id(), method: "cash", reason: "Wrong bill", lines: sale.lines.map((l: { id: string; qty: number }) => ({ lineId: l.id, qty: l.qty })) });
  await page.reload();
  await press(page, "Farida Bano");
  await press(page, "Bill Consultation again");
  await expect(page.getByText("Billed again")).toBeVisible();
  await expect(page.locator(".grand").first()).toContainText("Rs 1,000");
  await accessible(page);
  await page.context().close();
});

test("reception takes a patient out of the queue, but not once the doctor has called them", async () => {
  await waiting("Gulnaz Bibi");
  const second = await waiting("Humaira Saeed");
  const page = await person(null, "rafi");
  const dialog = page.getByRole("dialog");
  await press(page, "Cancel Gulnaz Bibi");
  await expect(dialog).toContainText(/Gulnaz Bibi.*P-\d+.*Token/);
  await accessible(page);
  await dialog.getByLabel("They did not come").check();
  await dialog.getByRole("button", { name: "Take out" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel Gulnaz Bibi" })).toHaveCount(0);

  const amna = await person(null, "amna");
  await send(amna, `/visits/${second.appointment}/call`, {});
  await page.reload();
  const row = page.getByRole("listitem").filter({ hasText: "Humaira Saeed" });
  await expect(row).toBeVisible();
  await expect(row.getByRole("button", { name: /^Cancel/ })).toHaveCount(0);
  await openVisit(amna, "Humaira Saeed");
  await press(amna, "Patient isn't here");
  await expect(amna.getByRole("dialog")).toContainText("Humaira Saeed");
  await accessible(amna);
  await press(amna, "They have left, close the visit");
  await expect(amna.getByRole("heading", { name: "Waiting" })).toBeVisible();
  await expect(amna.getByText("Humaira Saeed")).toHaveCount(0);
  await amna.context().close();
  await page.context().close();
});

test("the lab corrects a result, and never by accident", async () => {
  const p = await waiting("Iqra Naz");
  const amna = await person(null, "amna");
  await send(amna, `/visits/${p.appointment}/call`, {});
  await send(amna, "/lab", { id: id(), appointmentId: p.appointment, itemId: await service("Urine test"), note: "" });
  const [latif, lubna] = [await person(null, "latif"), await person(null, "lubna")];
  for (const page of [latif, lubna]) {
    await page.getByRole("row", { name: /Iqra Naz/ }).getByRole("button").click();
    await page.getByLabel("Result", { exact: true }).fill(`Seen by ${page === latif ? "Latif" : "Lubna"}`);
  }
  await press(latif, "Send the result");
  await expect(latif.getByRole("dialog")).toHaveCount(0);
  await press(lubna, "Send the result");
  await expect(lubna.getByRole("dialog")).toContainText("Latif answered this test");
  await expect(lubna.getByRole("dialog")).toContainText("Seen by Latif");
  await expect(lubna.getByLabel("Corrected result")).toHaveValue("Seen by Lubna");
  await accessible(lubna);
  await press(lubna, "I have read it");
  await lubna.getByLabel("Corrected result").fill("Corrected: no protein");
  await press(lubna, "Send the corrected result");
  await expect(lubna.getByRole("dialog")).toHaveCount(0);
  expect(await kept(lubna)).toEqual([]);

  // Ordered by mistake, and closed by the lab with a reason the doctor sees.
  await send(amna, "/lab", { id: id(), appointmentId: p.appointment, itemId: await service("Urine test"), note: "Second one" });
  await latif.reload();
  await latif.getByRole("row", { name: /Second one/ }).getByRole("button").click();
  await press(latif, "Won't be done");
  await expect(latif.getByRole("dialog")).toContainText("Iqra Naz");
  await accessible(latif);
  await latif.getByLabel("Reason").fill("Ordered twice");
  await press(latif, "Take it off the lab's list");
  await expect(latif.getByText("Second one")).toHaveCount(0);
  await openVisit(amna, "Iqra Naz");
  await expect(amna.locator(".test").filter({ hasText: "Ordered twice" })).toContainText("Not done");
  await expect(amna.locator(".test").filter({ hasText: "Corrected: no protein" })).toContainText("Seen by Latif");
  await accessible(amna);
  for (const page of [amna, latif, lubna]) await page.context().close();
});

test("a visit goes on saving after the doctor leaves the page, and signing out asks first", async () => {
  await waiting("Javeria Aslam");
  const page = await person(null, "amna");
  await press(page, "Call Javeria Aslam");
  await expect(page.getByRole("heading", { name: "Javeria Aslam" })).toBeVisible();
  await expect(page.getByText("Everything is saved")).toBeVisible();
  await cut(page);
  await page.getByLabel("Complaint").fill("Fever since Friday");
  await expect(page.getByText("Not saved: the server can't be reached.")).toBeVisible();
  await link(page, "Patients");
  const bar = page.locator(".unsaved");
  await expect(bar).toContainText("Javeria Aslam");
  await accessible(page);
  await press(page, "Look at it");
  await expect(page.getByRole("dialog")).toContainText("Fever since Friday");
  await accessible(page);
  await page.keyboard.press("Escape");

  await signOut(page);
  const ask = page.getByRole("dialog");
  await expect(ask).toContainText("This isn't saved yet");
  await expect(ask).toContainText("Fever since Friday");
  await accessible(page);
  await shot(page, "18-sign-out");
  await press(page, "Stay signed in");
  await expect(ask).toHaveCount(0);
  // The visit is asked for just before the save arrives, so the answer is older than what was written.
  let asked = () => {}, saved = () => {};
  const [isAsked, isSaved] = [new Promise<void>((go) => { asked = go; }), new Promise<void>((go) => { saved = go; })];
  await page.context().route("**/api/visits/*", async (route) => {
    if (route.request().method() === "PUT") await isAsked;
    const response = await route.fetch();
    if (route.request().method() === "PUT") saved(); else { asked(); await isSaved; }
    await route.fulfill({ response });
  });
  await mend(page);
  await link(page, "Queue");
  await expect(page.getByLabel("Complaint")).toHaveValue("Fever since Friday", { timeout: 15_000 });
  await expect(page.getByText("Everything is saved")).toBeVisible();
  await expect(bar).toHaveCount(0);
  await page.context().unroute("**/api/visits/*");

  // Nothing medical stays behind, whether it was thrown away or saved.
  await page.context().route("**/api/visits/*", (route) => (route.request().method() === "PUT" ? route.abort() : route.continue()));
  await page.getByLabel("Findings").fill("Written before the session ran out");
  await expect(page.getByText("Not saved: the server can't be reached.")).toBeVisible();
  await page.context().clearCookies();
  await signInHere(page, "faisal");
  await page.waitForTimeout(6_000); // longer than a writer waits before it tries again
  await page.context().clearCookies();
  await signInHere(page, "amna");
  await openVisit(page, "Javeria Aslam");
  await expect(page.getByLabel("Findings")).toHaveValue("");
  await page.getByLabel("Findings").fill("Never saved");
  await signOut(page);
  await press(page, "Throw it away and sign out");
  await expect(page.getByLabel("Staff code")).toBeVisible();
  expect(await kept(page)).toEqual([]);
  await signInHere(page, "amna");
  await openVisit(page, "Javeria Aslam");
  await expect(page.getByLabel("Findings")).toHaveValue("");
  await page.context().close();
});

test("notes, summaries and allergies survive Escape, another page and a session that ran out, but only for the same person", async () => {
  const p = await patient("Kiran Latif");
  const nida = await person(null, "nida");
  await send(nida, "/admissions", { id: id(), patientId: p.id, doctorId: doctor, bedId: (await get(nida, "/beds")).filter((b: { ward: string }) => b.ward === "Recovery")[bed++].id, reason: "Observation" });
  const open = async () => { await link(nida, "Admissions"); await press(nida, /Kiran Latif/); };
  await open();
  await nida.getByLabel("New note").fill("Slept badly");
  await press(nida, "Discharge");
  await expect(nida.getByRole("dialog")).toContainText("Kiran Latif");
  await nida.getByLabel("Summary").fill("Half a summary");
  await nida.keyboard.press("Escape");
  await expect(nida.locator(".unsaved")).toContainText("Discharge summary");
  await press(nida, "Change allergies and conditions");
  await nida.getByLabel("Allergies", { exact: true }).fill("Aspirin: swelling");
  // A doctor writes about allergies too, meanwhile.
  const amna = await person(null, "amna");
  await send(amna, `/patients/${p.id}/facts`, { id: id(), since: null, bloodGroup: "", allergies: "Eggs", conditions: "" });
  await press(nida, "Save");
  await expect(nida.getByRole("dialog")).toContainText("Dr. Amna Khalid changed this");
  await expect(nida.getByRole("dialog")).toContainText("Eggs");
  await accessible(nida);
  await nida.keyboard.press("Escape");
  await link(nida, "Queue");
  await expect(nida.locator(".unsaved")).toContainText("Allergies and conditions");
  await expect(nida.locator(".unsaved")).toContainText("Note");

  await nida.context().clearCookies();
  await signInHere(nida, "nida");
  await open();
  await expect(nida.getByLabel("New note")).toHaveValue("Slept badly");
  await press(nida, "Discharge");
  await expect(nida.getByLabel("Summary")).toHaveValue("Half a summary");
  await nida.keyboard.press("Escape");
  await press(nida, "Change allergies and conditions");
  await expect(nida.getByLabel("Allergies", { exact: true })).toHaveValue("Aspirin: swelling");
  await press(nida, "I have read it");
  await nida.getByLabel("Allergies", { exact: true }).fill("Aspirin: swelling. Eggs");
  await press(nida, "Save");
  await expect(nida.locator(".allergic")).toContainText("Aspirin: swelling. Eggs");

  await nida.context().clearCookies();
  await signInHere(nida, "rafi");
  await expect(nida.getByRole("navigation")).toBeVisible();
  await expect(nida.locator(".unsaved")).toHaveCount(0);
  expect(await kept(nida)).toEqual([]);
  await nida.context().clearCookies();
  await signInHere(nida, "nida");
  await open();
  await expect(nida.getByLabel("New note")).toHaveValue("");
  for (const page of [amna, nida]) await page.context().close();
});

test("old allergies on screen say that they are old", async () => {
  await waiting("Lubaba Noor");
  const page = await person(null, "amna");
  await press(page, "Call Lubaba Noor");
  await expect(page.getByRole("heading", { name: "Lubaba Noor" })).toBeVisible();
  await cut(page);
  await expect(page.getByRole("alert")).toContainText("This may be out of date. Last updated", { timeout: 15_000 });
  await accessible(page);
  await shot(page, "19-stale");
  await mend(page);
  await expect(page.getByRole("alert")).toHaveCount(0, { timeout: 15_000 });
  await page.context().close();
});

test("the right patient: namesakes, whose vitals, and no comma in a weight", async () => {
  for (let n = 1; n <= 9; n++) await patient("Maryam Bibi", `House ${n}, Mohalla Eidgah`);
  await waiting("Nargis Fatima");
  const page = await person(null, "nida");
  const dialog = page.getByRole("dialog");
  await page.getByRole("listitem").filter({ hasText: "Nargis Fatima" }).getByRole("button", { name: "Take vitals" }).click();
  await expect(dialog).toContainText(/Nargis Fatima.*P-\d+.*Token/);
  await dialog.getByLabel(/Weight/).fill("14,5");
  await press(page, "Save");
  await expect(dialog.getByRole("alert")).toContainText("Write decimals with a point");
  await dialog.getByLabel(/Weight/).fill("14.5");
  await press(page, "Save");
  await expect(dialog).toHaveCount(0);
  await page.context().close();

  const rafi = await person(null, "rafi");
  await press(rafi, "Add a patient to the queue");
  await rafi.getByRole("dialog").getByRole("searchbox").fill("Maryam");
  await expect(rafi.getByRole("dialog").getByRole("button", { name: /Maryam Bibi.*House \d, Mohalla/ })).toHaveCount(6);
  await expect(rafi.getByRole("dialog")).toContainText("More people match");
  await accessible(rafi);
  await rafi.context().close();
});

test("a corrected prescription is what gets printed", async () => {
  const p = await waiting("Oreeba Malik");
  const page = await person(null, "amna");
  const dialog = page.getByRole("dialog");
  await send(page, `/visits/${p.appointment}/call`, {});
  await openVisit(page, "Oreeba Malik");
  await press(page, "Add a medicine");
  await page.getByLabel("Medicine", { exact: true }).fill("Prednisolone");
  await page.getByLabel("Dose").fill("50 mg");
  await press(page, "Finish visit");
  await expect(dialog).toContainText("Oreeba Malik");
  await press(page, "Finish and lock");
  await press(page, "Correct the prescription");
  await accessible(page);
  await dialog.getByLabel("Dose").fill("5 mg");
  await press(page, "Save the corrected version");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".visit").first()).toContainText("Corrected");
  await accessible(page);
  await page.evaluate(() => { window.print = () => {}; });
  await press(page, "Print in English");
  await expect(page.locator(".rx")).toContainText("5 mg");
  await expect(page.locator(".rx")).not.toContainText("50 mg");
  await expect(page.locator(".rx")).toContainText(/Corrected.*Dr. Amna Khalid/);
  await page.emulateMedia({ media: "print" });
  await shot(page, "20-corrected");
  await page.context().close();
});

test("a form sends only what was changed in it", async () => {
  const p = await patient("Parveen Shakir", "Old address");
  const page = await person(null, "rafi");
  await link(page, "Patients");
  await press(page, "Parveen Shakir");
  await press(page, "Edit details");
  await patch(boss, `/patients/${p.id}`, { phone: "0333 9999999" });
  await page.getByRole("dialog").getByLabel("Address").fill("New address");
  await press(page, "Save");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await get(boss, `/patients/${p.id}`)).toMatchObject({ phone: "0333 9999999", address: "New address" });
  await page.context().close();
});

test("another doctor takes over when a doctor has left", async () => {
  await waiting("Qudsia Anwar");
  await patch(boss, `/staff/${doctor}`, { active: false });
  try {
    const page = await person(null, "faisal");
    await expect(page.getByRole("heading", { name: "Their doctor no longer works here" })).toBeVisible();
    await accessible(page);
    await press(page, "Take over Qudsia Anwar");
    await expect(page.getByRole("button", { name: "Take over Qudsia Anwar" })).toHaveCount(0);
    await expect(page.getByRole("listitem").filter({ hasText: "Qudsia Anwar" })).toBeVisible();
    await page.context().close();
  } finally {
    await patch(boss, `/staff/${doctor}`, { active: true });
  }
});

test("an imported service has no kind until someone says what it is", async () => {
  await send(boss, "/items", { name: "Hepatitis B test", alias: "", category: "", price: 60_000, cost: 0, unit: "pc", taxRate: 0, trackStock: false, reorderLevel: 0, barcode: null });
  const page = await person(null, "mona");
  const dialog = page.getByRole("dialog");
  let release = () => {};
  const held = new Promise<void>((go) => { release = go; });
  await page.context().route("**/api/services", async (route) => { await held; await route.continue(); });
  await link(page, "Services");
  await press(page, "Hepatitis B test");
  await expect(dialog.getByLabel("What it is")).toBeDisabled();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Still loading");
  release();
  await expect(dialog.getByLabel("What it is")).toBeEnabled();
  await expect(dialog.getByLabel("What it is")).toHaveValue("");
  await page.keyboard.press("Escape");
  await press(page, "Sort them");
  await accessible(page);
  await dialog.getByLabel(/Hepatitis B/).check();
  await dialog.getByRole("button", { name: "Test for the lab" }).click();
  await expect(dialog).toContainText("All sorted.");
  await page.keyboard.press("Escape");
  await press(page, "Hepatitis B test");
  await expect(dialog.getByLabel("What it is")).toHaveValue("test");
  await page.context().close();
});

for (const how of ["comes back to it", "saves in it"]) {
  test(`a tab left open belongs to whoever signed in last: the first person ${how}`, async () => {
    const p = await patient("Rabia Zaman");
    const nida = await person(null, "nida");
    await link(nida, "Patients");
    await press(nida, "Rabia Zaman");
    await press(nida, "Change allergies and conditions");
    await nida.getByLabel("Allergies", { exact: true }).fill("Half typed by Nida");
    await nida.context().clearCookies();
    const other = await person(nida.context(), "amna");
    if (how === "saves in it") await press(nida, "Save"); else await nida.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(nida.getByText("Dr. Amna Khalid").first()).toBeVisible();
    await expect(nida.getByRole("dialog")).toHaveCount(0);
    expect(await kept(nida)).toEqual([]);
    expect((await get(other, `/patients/${p.id}/record`)).facts).toBeNull();
    await nida.context().close();
    // The next round needs the name for itself.
    await patch(boss, `/patients/${p.id}`, { name: `Rabia ${how}` });
  });
}
