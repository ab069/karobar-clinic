# Karobar Clinic

The queue, the doctor's desk, the lab, the beds and the bills for a clinic or a small hospital. It runs on one computer in the building and keeps working when the internet is down.

![Today's queue for two doctors, with the next step for each patient one press away](docs/queue.png)

- **Queue and bookings**: a token for every patient, walk-in or booked, and the next step one press away. A screen for the waiting room shows tokens, never names.
- **The doctor's screen**: call the next patient, see allergies first, write the visit, order tests, print the prescription in English or Urdu on A4 or A5
- **What you write is kept**: visits, notes, results, summaries and allergies survive a dropped connection or a form closed by accident, and two people can't overwrite each other. Signing out, or closing the page, asks first if something isn't saved
- **Lab and imaging**: tests go from the doctor to the lab, and the result comes back into the visit. A test that won't be done is closed with a reason, so none is forgotten
- **Beds**: admit, move, notes and vitals over time, discharge, and a bill with the days, the medicines and the advance already worked out
- **Private by design**: reception, managers and even the owner can't read medical notes, and the owner can see who opened which record
- **Everything a front desk needs**: follow-up fees, discounts, cash, card, wallet, bank or account, cash drawer, refunds, stock of medicines, branches, reports, receipt printing
- **English and Urdu**, on a computer, tablet or phone

| Seeing a patient | A patient in a bed |
|---|---|
| <img src="docs/visit.png" width="420" alt="A visit being written, with the allergy in red above it and the vitals and tests beside it"> | <img src="docs/chart.png" width="420" alt="The chart of an admitted patient, with notes, vitals and what was given"> |

> **This is a record book, not medical advice.** It does not suggest a diagnosis, check a dose, warn about an allergy or a drug interaction, or say whether a reading is healthy. It only refuses numbers that can't be right, such as a temperature of 986. It is **not certified medical software**. The doctor decides everything, and must check what is written and printed.

> **Early version (0.1).** Try it alongside your current system before you rely on it, and keep paper records until you do. Not here yet: insurance and company panels, X-ray and scan files (results are text only), operation theatre, medicine batches and expiry dates (see [karobar-pharmacy](https://github.com/ab069/karobar-pharmacy)), medicine charts for nurses, doctors' shares and schedules, text messages to patients, and joining two records of one patient. The Urdu needs a native reader's review before you print prescriptions with it.

## Install

You need [Docker](https://docs.docker.com/get-docker/).

```sh
git clone https://github.com/ab069/karobar-clinic.git
cd karobar-clinic
cp .env.example .env        # then set DB_PASSWORD in it
docker compose up -d --build
docker compose exec app node src/create-owner.ts
```

Open <http://localhost:3000> and sign in with the staff code and PIN you just chose.

**Tablets and other computers** on the clinic's network need the two settings explained in `.env`. Use `https`, because medical records travel over that network. Keep patients and visitors on a separate Wi-Fi.

**To update**, run `git pull` and then `docker compose up -d --build`. Your data stays.

**Backups** are made every hour the computer is on, one file for each day, into the `backups` folder. They are kept for 30 days. **They contain every medical record and are not encrypted**, so keep them on an encrypted disk. Set `BACKUP_DIR` in `.env` to a folder on another machine, or to a private synced folder that only you can open, so a fire or a theft doesn't take them too. The number at the end of a file's name belongs to one installation. To bring a backup into a new, empty installation, use the name of your file here:

```sh
docker compose stop app backup
docker compose exec -T db dropdb -U karobar karobar
docker compose exec -T db createdb -U karobar karobar
docker compose exec -T db pg_restore -U karobar -d karobar --single-transaction < backups/karobar-2026-12-31-123456.dump
docker compose start app backup
```

## Set it up

Sign in as the owner and go through these once:

1. **Settings**: the clinic's name, address and phone, which are printed on prescriptions, and your wards and beds.
2. **Staff**: add everyone with their role, then set each doctor's fees under the list. A doctor can't get patients before that.
3. **Services**: what you charge for. Choose "Test for the lab" for tests and "Medicine" for medicines, so doctors can pick them. After importing a list, press **Sort them** and say what each thing is. Doctors can't order or prescribe it before that.

## When something goes differently

- **Someone is still waiting at midnight.** They stay in the queue with their token and don't pay again.
- **The patient isn't in the room when called.** The doctor sends them back to wait behind those who are there now, or closes the visit if they have left. Reception can cancel a token only until the doctor has called it or something is written.
- **The doctor leaves the clinic.** Another doctor sees that doctor's open patients under their own queue and can take them over. The visit says who it was taken from.
- **A finished prescription is wrong.** The doctor corrects it. The new sheet says that it is corrected and when, and the first one stays in the record.
- **Something was refunded by mistake.** A manager puts it on the bill again from the patient's page. Only something that was refunded in full can be billed again.
- **A paid test is never done.** The lab or a doctor closes it, and the patient's page shows reception that the money is owed back.

## How money is counted

**Follow-up fee.** Each doctor has a number of days. A patient who comes back to the same doctor within that many days of their last visit *at the full fee* pays the follow-up fee. With 7 days, someone seen on the 1st pays it up to and including the 8th. A follow-up doesn't start a new period. The fee is fixed when the patient arrives, and can be paid before or after seeing the doctor.

**Bed days.** One day for each midnight, by the clinic's clock, that the patient was in the bed. In on Monday, out on Wednesday is two days. After a move, each night is charged at the price of the bed the patient slept in. Someone who leaves on the day they came pays for one day. The price is the one from when they got the bed. Bed days go on the bill at discharge.

**Advances.** Money taken in advance is used first when the bill is paid.

## Who can do what

| | Lab | Nurse | Doctor | Reception | Manager | Owner |
|---|:-:|:-:|:-:|:-:|:-:|:-:|
| Read medical records, take vitals, change allergies, notes for admitted patients, discharge | | ✓ | ✓ | | | |
| Call patients, write visits and prescriptions, order tests | | | ✓ | | | |
| Write lab results | ✓ | | | | | |
| Close a test that won't be done | ✓ | | ✓ | | | |
| Find and add patients, see the queue and the beds, add services to a bill | | ✓ | ✓ | ✓ | ✓ | ✓ |
| Book, give tokens, take payment, cash drawer | | | | ✓ | ✓ | ✓ |
| Admit and move patients | | ✓ | ✓ | | ✓ | ✓ |
| Take things off a bill, bill a refund again, refunds, large discounts, services, reports, activity | | | | | ✓ | ✓ |
| Staff, doctors' fees, beds, branches, settings, who opened which record | | | | | | ✓ |

Allergies, blood group and long-term conditions count as medical, so reception doesn't see them. An owner who is also a doctor needs a second staff code with the role Doctor for seeing patients. Patients and their records are shared between branches. The queue, beds, lab and bills belong to one branch.

## Work on it

Needs Node 24. Tests run against a real PostgreSQL that is downloaded for you, and in a real browser.

```sh
npm install
npx playwright install chromium
npm test                             # rules, access and money
npm run build && npm run test:e2e    # the screens
```

To run it by hand, set `DATABASE_URL` to a PostgreSQL 18 database, then `npm run dev:server` and `npm run dev`.

Sign-in, items, billing, customers, branches and reports live in [karobar-core](https://github.com/ab069/karobar-core), with [a guide to how apps are built on it](https://github.com/ab069/karobar-core/blob/main/docs/BUILDING.md). Security: see [SECURITY.md](SECURITY.md).

## Licence

[AGPL-3.0](LICENSE). You may use, change and sell it. If you let people use a changed version, including over a network, you must offer them its source.
