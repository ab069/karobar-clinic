import { expect, type Page, test } from "@playwright/test";
import { accessible, fitsPhone, send, shot, signIn, signOut } from "./helpers.ts";

test.describe.configure({ mode: "serial" });

const link = async (page: Page, name: string) => {
  const to = page.getByRole("navigation").getByRole("link", { name });
  await to.click();
  await expect(to).toHaveAttribute("aria-current", "page");
};
const press = (page: Page, name: string | RegExp) => page.getByRole("button", { name }).click();
const patient = (name: string, phone: string, sex: string, age: number) => ({ id: crypto.randomUUID(), name, phone, sex, age, address: "", emergencyName: "", emergencyPhone: "" });
type Person = ReturnType<typeof patient>;
const people = [patient("Nasreen Akhtar", "0300 5550101", "female", 52), patient("Usman Tariq", "0321 5550102", "male", 34), patient("Zoya Rehman", "0333 5550103", "female", 6), patient("Ghulam Rasool", "0345 5550104", "male", 67),
  patient("Hina Shah", "0301 5550105", "female", 9), patient("Bilal Ahmed", "0312 5550106", "male", 3)];
const [nasreen, usman, zoya, ghulam, hina, bilal] = people as [Person, Person, Person, Person, Person, Person];
let doctors: { id: string; name: string }[] = [];
const get = async (page: Page, path: string) => (await page.request.get(`/api${path}`, { headers: { "x-karobar": "1" } })).json();

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
  await signIn(page, "owner");
  for (const [code, name, role] of [["saima", "Dr. Saima Yousaf", "doctor"], ["imran", "Dr. Imran Qureshi", "doctor"], ["sana", "Sana", "cashier"], ["rubina", "Rubina", "nurse"], ["tariq", "Tariq", "lab"], ["tv", "Waiting room", "display"]]) {
    await send(page, "/staff", { code, name, role, secret: "246810" });
  }
  doctors = await get(page, "/doctors?all=1");
  for (const [name, speciality, fee] of [["Dr. Saima Yousaf", "General physician", 150_000], ["Dr. Imran Qureshi", "Child specialist", 200_000]] as const) {
    const res = await page.request.patch(`/api/doctors/${doctors.find((d) => d.name === name)!.id}`, { data: { speciality, fee, followUpFee: 50_000, followUpDays: 7 }, headers: { "x-karobar": "1" } });
    expect(res.ok(), await res.text()).toBe(true);
  }
  const settings = { ...await get(page, "/settings"), shopName: "Gulmohar Family Clinic", address: "12 Canal Road, Lahore", phone: "042 5550100" };
  const renamed = await page.request.put("/api/settings", { data: settings, headers: { "x-karobar": "1" } });
  expect(renamed.ok(), await renamed.text()).toBe(true);
  for (const [name, price, kind, trackStock] of [["Dressing", 40_000, "service", false], ["ECG", 90_000, "test", false], ["Complete blood count", 75_000, "test", false], ["Chest X-ray", 120_000, "test", false], ["Paracetamol 500 mg", 300, "medicine", true], ["Saline drip", 30_000, "medicine", true]]) {
    await send(page, "/services", { name, price, kind, trackStock, barcode: null, unit: "pc", cost: 0, taxRate: 0, reorderLevel: 0 });
  }
  for (const [ward, beds, rate] of [["General ward", 6, 150_000], ["Private rooms", 3, 500_000]] as const) {
    for (let n = 1; n <= beds; n++) await send(page, "/beds", { ward, name: String(n), rate });
  }
  for (const p of people) await send(page, "/patients", p);
  await page.close();
});

/** Opens the cash drawer, once for each person. */
async function openDrawer(page: Page) {
  await link(page, "Drawer");
  await page.getByLabel("Starting cash").fill("5000");
  await press(page, "Open drawer");
  await expect(page.getByRole("button", { name: "Close drawer" })).toBeVisible();
}
async function pay(page: Page, total: string) {
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator(".grand")).toContainText(total);
  await accessible(page);
  await press(page, "Take payment");
  await accessible(page);
  await press(page, "Finish sale");
  await expect(dialog).toContainText("Payment taken");
  await page.keyboard.press("Escape");
}

test("a day: reception, the doctor, the lab and a printed prescription", async ({ page }) => {
  test.setTimeout(120_000);
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/401|409/.test(m.text())) problems.push(m.text()); });
  await page.setViewportSize({ width: 1280, height: 800 });
  const dialog = page.getByRole("dialog");

  await test.step("reception books, warns about a duplicate, and takes the fee", async () => {
    await signIn(page, "sana");
    await expect(page.getByRole("navigation").getByRole("link")).toHaveText(["Queue", "Patients", "Admissions", "Display", "Sales", "Drawer"]);
    await openDrawer(page);
    await link(page, "Queue");
    await press(page, "Add a patient to the queue");
    await accessible(page);
    await dialog.getByRole("searchbox", { name: "Patient" }).fill("0300 5550101");
    await press(page, "Add a new patient");
    await dialog.last().getByLabel("Name", { exact: true }).fill("Nasrin Akhter");
    await dialog.last().getByLabel("Female").check();
    await dialog.last().getByLabel("Age in years").fill("52");
    await accessible(page);
    await dialog.last().getByRole("button", { name: "Save" }).click();
    await expect(dialog.last()).toContainText("Is it one of these?");
    await accessible(page);
    await dialog.last().getByRole("button", { name: /Nasreen Akhtar/ }).click();
    await dialog.getByLabel("Doctor").selectOption({ label: "Dr. Saima Yousaf, General physician" });
    await dialog.getByLabel("Book for later").check();
    await dialog.getByLabel("Time").fill("17:30");
    await press(page, "Book");
    await expect(page.getByRole("status").filter({ hasText: "Token 1 for Dr. Saima Yousaf" })).toBeVisible();
    for (const p of [usman, ghulam]) await send(page, "/appointments", { id: crypto.randomUUID(), patientId: p.id, doctorId: doctors.find((d) => /Saima/.test(d.name))!.id });
    const imran = doctors.find((d) => /Imran/.test(d.name))!.id;
    for (const p of [zoya, bilal]) await send(page, "/appointments", { id: crypto.randomUUID(), patientId: p.id, doctorId: imran });
    await send(page, "/appointments", { id: crypto.randomUUID(), patientId: hina.id, doctorId: imran, day: (await get(page, "/queue"))[0].day, starts: "18:00" });
    const row = page.getByRole("listitem").filter({ hasText: "Nasreen Akhtar" });
    await row.getByRole("button", { name: "Arrived" }).click();
    await row.getByRole("button", { name: /^Take Rs 1,500/ }).click();
    await pay(page, "Rs 1,500");
    await expect(row).toContainText("Paid");
    await expect(page.getByRole("listitem").filter({ hasText: "Hina" }).getByRole("button", { name: "Arrived" })).toBeVisible();
    await accessible(page);
    await shot(page, "1-queue");
    await page.getByRole("button", { name: "Nasreen Akhtar", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Services and fees" })).toBeVisible();
    await expect(page.getByText("Allergies")).toHaveCount(0);
    await accessible(page);
    await shot(page, "2-account");
    await press(page, "Edit details");
    await accessible(page);
    await page.keyboard.press("Escape");
    await press(page, "Advance and account");
    await accessible(page);
    await page.keyboard.press("Escape");
    await link(page, "Patients");
    await page.getByRole("searchbox").fill("zoya");
    await expect(page.getByRole("row")).toHaveCount(2);
    await accessible(page);
    await signOut(page);
  });

  await test.step("the nurse takes vitals", async () => {
    await signIn(page, "rubina");
    await page.getByRole("listitem").filter({ hasText: "Nasreen Akhtar" }).getByRole("button", { name: "Take vitals" }).click();
    await accessible(page);
    await dialog.getByLabel(/Temperature/).fill("986");
    await press(page, "Save");
    await expect(dialog.getByRole("alert")).toContainText("can't be right");
    await dialog.getByLabel(/Temperature/).fill("99.4");
    await dialog.getByLabel(/Upper/).fill("150");
    await dialog.getByLabel(/Lower/).fill("95");
    await dialog.getByLabel(/Pulse/).fill("88");
    await press(page, "Save");
    await expect(page.getByRole("button", { name: "Vitals again" })).toBeVisible();
    await expect(page.getByText("Rs 1,500")).toHaveCount(0);
    await accessible(page);
    await signOut(page);
  });

  await test.step("the doctor calls, writes and orders a test", async () => {
    await signIn(page, "saima");
    await expect(page.getByRole("navigation").getByRole("link")).toHaveText(["Queue", "Patients", "Admissions", "Lab"]);
    await expect(page.getByText("Zoya")).toHaveCount(0);
    await accessible(page);
    await shot(page, "3-doctor-queue");
    await press(page, /Call next/);
    await expect(page.getByRole("heading", { name: "Nasreen Akhtar" })).toBeVisible();
    await expect(page.getByText("150/95")).toBeVisible();
    await press(page, "Change allergies and conditions");
    await accessible(page);
    await dialog.getByLabel("Allergies").fill("Penicillin: rash");
    await dialog.getByLabel("Long-term conditions").fill("High blood pressure since 2019");
    await dialog.getByLabel("Blood group").selectOption("B+");
    await press(page, "Save");
    await expect(page.locator(".allergic")).toContainText("Penicillin");
    await page.getByLabel("Complaint").fill("Headache and dizziness for three days");
    await page.getByLabel("Findings").fill("Alert, chest clear, no swelling of the feet");
    await page.getByLabel("Diagnosis").fill("Raised blood pressure, medicine missed for a week");
    await press(page, "Add a medicine");
    const first = page.getByRole("group", { name: "Medicine 1" });
    await first.getByLabel("Medicine", { exact: true }).fill("Amlodipine 5 mg");
    await first.getByLabel("Dose").fill("1 tablet");
    await first.getByLabel("How often").fill("Once a day");
    await first.getByLabel("Days").fill("30");
    await first.getByLabel("Instructions").fill("After food");
    await press(page, "Add a medicine");
    const second = page.getByRole("group", { name: "Medicine 2" });
    await second.getByLabel("Dose").fill("1 tablet");
    await expect(page.getByText("Write the name of each medicine")).toBeVisible();
    await second.getByLabel("Medicine", { exact: true }).fill("Paracetamol 500 mg");
    await second.getByLabel("How often").fill("When needed");
    await second.getByLabel("Days").fill("5");
    await page.getByLabel("Advice").fill("Less salt. Walk for half an hour every day.\nCheck the pressure at home each morning.");
    await expect(page.getByText("Everything is saved")).toBeVisible();
    await press(page, "Order a test");
    await accessible(page);
    await dialog.getByLabel("Test").selectOption({ label: "ECG" });
    await dialog.getByLabel("Note for the lab (optional)").fill("Dizziness");
    await press(page, "Send to the lab");
    await expect(page.locator(".test")).toContainText("Waiting for the lab");
    await accessible(page);
    await page.evaluate(() => scrollTo(0, 0));
    await shot(page, "4-visit");
    await press(page, "Back to the queue");
    await expect(page.getByRole("heading", { name: "With you now" })).toBeVisible();
    await signOut(page);
  });

  await test.step("the lab answers", async () => {
    await signIn(page, "tariq");
    await expect(page.getByRole("navigation").getByRole("link")).toHaveText(["Lab"]);
    await accessible(page);
    await press(page, "ECG");
    await expect(dialog).toContainText("Nasreen Akhtar");
    await accessible(page);
    await dialog.getByLabel("Result").fill("Sinus rhythm, 86 a minute. No ST changes.");
    await press(page, "Send the result");
    await expect(page.getByRole("heading", { name: "Answered", exact: true })).toBeVisible();
    await shot(page, "5-lab");
    await signOut(page);
  });

  await test.step("the doctor reads the result, finishes and prints", async () => {
    await signIn(page, "saima");
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.getByText("Sinus rhythm")).toBeVisible();
    await expect(page.getByLabel("Diagnosis")).toHaveValue(/Raised blood pressure/);
    await press(page, "Finish visit");
    await accessible(page);
    await press(page, "Finish and lock");
    await expect(page.getByText("It can't be changed any more.")).toBeVisible();
    await expect(page.getByLabel("Diagnosis")).toHaveCount(0);
    await page.getByText("Add a note").click();
    await page.getByLabel("Note").fill("ECG shown to the patient");
    await press(page, "Add this note");
    await expect(page.locator(".notes").filter({ hasText: "ECG shown" })).toBeVisible();
    await accessible(page);
    await shot(page, "6-finished");
    await page.evaluate(() => { window.print = () => { document.body.dataset.printed = "yes"; }; });
    for (const [button, words] of [["Print in English", ["Amlodipine 5 mg", "1 tablet", "Once a day", "for 30 days", "After food", "Less salt", "Dr. Saima Yousaf", "P-1", "52 years"]], ["Print in Urdu", ["Amlodipine 5 mg", "دن میں ایک بار", "کھانے کے بعد", "مریض"]]] as const) {
      await press(page, button);
      await expect(page.locator("body")).toHaveAttribute("data-printed", "yes");
      const sheet = page.locator(".rx");
      for (const word of words) await expect(sheet).toContainText(word);
      // Other people will see this sheet.
      for (const secret of ["Raised blood pressure", "Penicillin", "Sinus", "dizziness"]) await expect(sheet).not.toContainText(secret);
      await page.emulateMedia({ media: "print" });
      await expect(sheet).toBeVisible();
      await expect(page.locator("#root")).toBeHidden();
      if (process.env.SCREENSHOTS) await page.pdf({ path: `${process.env.SCREENSHOTS}/rx-${button.slice(-4)}.pdf`, format: "A5", preferCSSPageSize: false });
      await shot(page, `7-${button}`);
      await page.emulateMedia({ media: "screen" });
      await page.evaluate(() => { delete document.body.dataset.printed; window.dispatchEvent(new Event("afterprint")); });
      await expect(sheet).toHaveCount(0);
    }
    await signOut(page);
  });

  await test.step("the ECG is on the bill, and the waiting room shows no names", async () => {
    await signIn(page, "sana");
    await page.getByRole("listitem").filter({ hasText: "Nasreen Akhtar" }).getByRole("button", { name: /Take Rs 900/ }).click();
    await expect(page.getByRole("dialog")).not.toContainText("Consultation");
    await shot(page, "8-bill");
    await pay(page, "Rs 900");
    await signOut(page);
    await signIn(page, "imran");
    await press(page, /Call next/);
    await expect(page.getByRole("heading", { name: "Zoya Rehman" })).toBeVisible();
    await signOut(page);
    await signIn(page, "tv");
    await expect(page.getByRole("navigation").getByRole("link")).toHaveText(["Display"]);
    await expect(page.getByRole("listitem").filter({ hasText: "Dr. Imran Qureshi" }).locator(".now")).toHaveText("1");
    await expect(page.getByRole("listitem").filter({ hasText: "Dr. Saima Yousaf" })).toContainText("2");
    for (const p of people) await expect(page.locator("body")).not.toContainText(p.name);
    await accessible(page);
    await shot(page, "9-display");
  });
  expect(problems).toEqual([]);
});

test("Enter never picks a patient found by an earlier search", async ({ page, context }) => {
  await signIn(page, "sana");
  await press(page, "Add a patient to the queue");
  const dialog = page.getByRole("dialog");
  const search = dialog.getByRole("searchbox", { name: "Patient" });
  await search.fill("Nasreen");
  await expect(dialog.getByRole("button", { name: /Nasreen Akhtar/ })).toBeEnabled();
  let release = () => {};
  const held = new Promise<void>((go) => { release = go; });
  await context.route("**/api/patients?q=Usman", async (route) => { await held; await route.continue(); });
  await search.fill("Usman");
  await search.press("Enter");
  await expect(dialog.getByRole("button", { name: /Nasreen Akhtar/ })).toBeDisabled();
  await page.waitForTimeout(400);
  await search.press("Enter");
  await expect(search).toHaveValue("Usman");
  release();
  await expect(dialog.getByRole("button", { name: /Usman Tariq/ })).toBeEnabled();
  await search.press("Enter");
  await expect(dialog.locator(".picked")).toContainText("Usman Tariq");
});

test("an admission, from the bed to the final bill", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const dialog = page.getByRole("dialog");
  await signIn(page, "rubina");
  await link(page, "Admissions");
  await page.getByRole("button", { name: /^1 Free/ }).first().click();
  await dialog.getByRole("searchbox", { name: "Patient" }).fill("P-4");
  await dialog.getByRole("button", { name: /Ghulam Rasool/ }).click();
  await dialog.getByLabel("Doctor in charge").selectOption({ label: "Dr. Saima Yousaf" });
  await dialog.getByLabel("Why they are admitted").fill("Dehydration after three days of vomiting");
  await accessible(page);
  await dialog.getByRole("button", { name: "Admit" }).click();
  await expect(page.getByRole("button", { name: /Ghulam Rasool/ })).toBeVisible();
  await accessible(page);
  await page.getByRole("button", { name: /Ghulam Rasool/ }).click();
  await page.getByLabel("New note").fill("Drip started, resting");
  await press(page, "Add this note");
  await expect(page.locator(".notes")).toContainText("Drip started");
  await expect(page.getByLabel("New note")).toHaveValue("");
  await press(page, "Add to the bill");
  await dialog.getByLabel("Service or medicine").selectOption({ label: "Saline drip" });
  await dialog.getByLabel("How many").fill("2");
  await accessible(page);
  await dialog.getByRole("button", { name: "Add" }).click();
  await press(page, "Add vitals");
  await dialog.getByLabel(/Oxygen/).fill("97");
  await press(page, "Save");
  await expect(page.locator(".readings")).toContainText("97 %");
  await press(page, "Move to another bed");
  await accessible(page);
  await dialog.getByLabel("To").selectOption({ label: "Private rooms, 2" });
  await dialog.getByRole("button", { name: "Move" }).click();
  await expect(page.getByText("Private rooms, 2")).toBeVisible();
  await accessible(page);
  await shot(page, "10-chart");
  await signOut(page);

  await signIn(page, "sana");
  await link(page, "Admissions");
  await expect(page.getByRole("button", { name: /Ghulam Rasool/ })).toBeVisible();
  await shot(page, "11-wards");
  await page.getByRole("button", { name: /Ghulam Rasool/ }).click();
  await accessible(page);
  await press(page, "Advance and account");
  await press(page, "Advance and account");
  await press(page, "Take money");
  await dialog.last().getByLabel("Amount").fill("2000");
  await dialog.last().getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(1);
  await expect(dialog).toContainText("Paid ahead Rs 2,000");
  await page.keyboard.press("Escape");
  await signOut(page);

  await signIn(page, "rubina");
  await link(page, "Admissions");
  await page.getByRole("button", { name: /Ghulam Rasool/ }).click();
  await press(page, "Discharge");
  await accessible(page);
  await dialog.getByLabel("Summary").fill("Rehydrated and eating. Come back if the vomiting returns.");
  await press(page, "Discharge and free the bed");
  await expect(page.getByText("Discharged by Rubina")).toBeVisible();
  await accessible(page);
  await signOut(page);

  await signIn(page, "sana");
  await link(page, "Admissions");
  // The consultation from the morning, two drips, and one day in the last bed.
  await press(page, /^Take Rs 5,600/);
  await expect(dialog).toContainText("Private rooms, 2");
  await expect(dialog).toContainText("Paid ahead Rs 2,000");
  await shot(page, "12-discharge-bill");
  await press(page, "Take payment");
  await expect(dialog).toContainText("has paid Rs 2,000 in advance");
  await press(page, "Finish sale");
  await expect(dialog).toContainText("Payment taken");
  await expect(dialog).toContainText("Private rooms, 2");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "Discharged, still to pay" })).toHaveCount(0);
});

test("nothing a doctor writes is lost to a dropped connection or another screen", async ({ page, context, browser }) => {
  await signIn(page, "saima");
  await press(page, /Call next/);
  await expect(page.getByRole("heading", { name: "Usman Tariq" })).toBeVisible();
  const complaint = page.getByLabel("Complaint");

  await test.step("the answer to a save gets lost, and more is written meanwhile", async () => {
    await context.route("**/api/visits/*", async (route) => { await route.fetch(); await route.abort(); }, { times: 1 });
    await complaint.fill("Cough");
    await expect(page.getByText("Not saved: the server can't be reached.")).toBeVisible();
    await accessible(page);
    await complaint.fill("Cough for a week");
    await expect(page.getByText("Everything is saved")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  await test.step("the page is closed while the network is down", async () => {
    await context.route("**/api/visits/*", (route) => (route.request().method() === "PUT" ? route.abort() : route.continue()));
    await page.getByLabel("Findings").fill("Throat red");
    await expect(page.getByText("Not saved: the server can't be reached.")).toBeVisible();
    await shot(page, "13-offline");
    expect(await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]))).not.toContain("Throat red");
    const asked = page.waitForEvent("dialog");
    await page.close({ runBeforeUnload: true });
    const ask = await asked;
    expect(ask.type()).toBe("beforeunload");
    await ask.dismiss();
    await expect(page.getByLabel("Findings")).toHaveValue("Throat red");
    await context.unroute("**/api/visits/*");
    await expect(page.getByText("Everything is saved")).toBeVisible({ timeout: 15_000 });
  });

  await test.step("two screens write in one visit", async () => {
    const other = await (await browser.newContext()).newPage();
    await signIn(other, "saima");
    await other.getByRole("button", { name: "Open", exact: true }).click();
    await expect(other.getByLabel("Findings")).toHaveValue("Throat red");
    await other.getByLabel("Diagnosis").fill("From the other screen");
    await expect(other.getByText("Everything is saved")).toBeVisible();
    await page.getByLabel("Diagnosis").fill("From this screen");
    await expect(page.getByRole("alert")).toContainText("From the other screen");
    await accessible(page);
    await shot(page, "14-conflict");
    await press(page, "Keep what is on this screen");
    await expect(page.getByText("Everything is saved")).toBeVisible();
    await other.getByLabel("Diagnosis").fill("Changed again");
    await expect(other.getByRole("alert")).toContainText("From this screen");
    await press(other, "Use the other one");
    await expect(other.getByLabel("Diagnosis")).toHaveValue("From this screen");

    await other.context().route("**/api/visits/*", (route) => (route.request().method() === "PUT" ? route.abort() : route.continue()));
    await other.getByLabel("Advice").fill("Warm water");
    await expect(other.getByText("Not saved: the server can't be reached.")).toBeVisible();
    await press(page, "Finish visit");
    await press(page, "Finish and lock");
    await expect(page.getByText("It can't be changed any more.")).toBeVisible();
    await expect(other.getByRole("alert")).toContainText("Warm water", { timeout: 15_000 });
    await accessible(other);
    await other.context().close();
  });
});

test("the owner sets the clinic up and sees who opened records, but not the records", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const dialog = page.getByRole("dialog");
  await signIn(page, "owner");
  await expect(page.getByRole("navigation").getByRole("link")).toHaveText(["Queue", "Patients", "Admissions", "Display", "Sales", "Services", "Drawer", "Reports", "Activity", "Staff", "Settings"]);
  await link(page, "Patients");
  await page.getByRole("button", { name: "Nasreen Akhtar" }).click();
  await expect(page.getByRole("heading", { name: "Services and fees" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/Penicillin|Raised blood/);
  await link(page, "Services");
  await press(page, "Chest X-ray");
  await expect(dialog.getByLabel("What it is")).toHaveValue("test");
  await accessible(page);
  await page.keyboard.press("Escape");
  await link(page, "Staff");
  await press(page, "Fees of Dr. Saima Yousaf");
  await accessible(page);
  await dialog.getByLabel("Consultation fee").fill("1800");
  await press(page, "Save");
  await expect(page.getByRole("row", { name: /Saima.*1,800/ })).toBeVisible();
  await accessible(page);
  await link(page, "Settings");
  await press(page, "Add a bed");
  await accessible(page);
  await dialog.getByLabel("Ward", { exact: true }).fill("ICU");
  await dialog.getByLabel("Bed name or number").fill("1");
  await dialog.getByLabel("Price for a day").fill("12000");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("ICU, 1")).toBeVisible();
  await accessible(page);
  await link(page, "Activity");
  await expect(page.getByRole("row", { name: /Changed a doctor's fees/ }).first()).toContainText("1,800");
  await press(page, "Medical records opened");
  await expect(page.getByRole("row", { name: /Rubina.*Nurse.*Ghulam Rasool/ })).toHaveCount(1);
  await accessible(page);
  await shot(page, "15-access");
});

test("every page fits a phone, in both languages", async ({ page }) => {
  await signIn(page, "owner");
  await fitsPhone(page);
  await press(page, "اردو");
  await fitsPhone(page);
});

test("works in Urdu on a doctor's phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "sana");
  await press(page, "اردو");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await accessible(page);
  await shot(page, "16-urdu-queue");
  await send(page, "/appointments", { id: crypto.randomUUID(), patientId: nasreen.id, doctorId: doctors.find((d) => /Saima/.test(d.name))!.id });
  await expect(page.getByRole("listitem").filter({ hasText: "Nasreen" }).filter({ hasText: "Rs 500" })).toContainText("دوبارہ معائنہ");
  await press(page, "سائن آؤٹ");
  await page.locator("input[type=password]").fill("246810");
  await page.locator("input").first().fill("saima");
  await page.locator("form button").click();
  await press(page, /اگلے کو بلائیں.*Ghulam/);
  await press(page, "قطار پر واپس");
  await press(page, /اگلے کو بلائیں.*Nasreen/);
  await expect(page.locator(".allergic")).toContainText("Penicillin");
  await page.getByLabel("شکایت").fill("سر درد");
  await press(page, "دوا شامل کریں");
  await expect(page.getByText("سب محفوظ ہے")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await accessible(page);
  await shot(page, "17-urdu-visit");
});
