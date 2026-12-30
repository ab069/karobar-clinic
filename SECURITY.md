# Security

Report a vulnerability privately: open the repository's **Security** tab and choose **Report a vulnerability**. Please don't open a public issue.

## What this protects against

Karobar runs on a shop's own computer and is used over the shop's network. In order of how likely they are:

| Threat | What stops it |
|---|---|
| Staff hiding theft: deleting a sale, giving friends big discounts, false refunds | Sales, payments, stock and cash records are append-only in the database. Discounts over 10%, all refunds, going over a credit limit and correcting a customer's balance need a manager. Every such action is in the activity log. |
| Someone on the shop's Wi-Fi guessing PINs | Five wrong tries lock a staff code for 15 minutes, and one address gets 30 tries a minute. PINs are stored with Argon2id. |
| A stolen or shared tablet | Sessions end after 12 hours, and at once when the person is switched off or their PIN changes. |
| A malicious website open in the same browser | `SameSite=Strict` cookies, and a required header other sites can't send. |
| A changed price sent from the browser | The server prices every sale itself. |
| Using the printer setting to reach other machines | Only private network addresses are allowed, only on the printer port, and only the owner can set one. |
| Reception, a manager or the owner reading why someone is ill | Notes, diagnoses, prescriptions, vitals, results, allergies and the reason for an admission are never sent to them. The server refuses, whatever the screen shows, and the tests check that the fields are missing from every answer. The owner's other rights don't include these. |
| A doctor, a nurse or the lab opening the record of someone they know | Every opened record is noted: who, in which role, whose and when, once for each person, patient and hour. The lab's list names many patients at once, so opening it is noted once a day for each person. The owner sees all of this, without anything medical in it. It can't be edited or deleted. |
| Changing a medical record afterwards | A finished visit, a discharge summary, a note, a reading and a result are locked in the database. Corrections are added with a name and a time, and the first version stays. Names, roles and beds are kept as they were on that day. |
| Making a visit disappear | Once a patient was called or anything is written, only a doctor can close the visit, and it stays in the record. What was given stays there too when a manager takes it off the bill. A patient can't be removed. |
| Health details leaking through the activity log | It holds the patient's number and amounts of money, never what was treated, prescribed or tested. |
| Names on the waiting-room screen | It is only sent token numbers and doctors' names. Give it a staff member with the role "Waiting-room screen", which can open nothing else. |
| Taking a fee and not recording it, or billing a visit twice | The fee goes on the bill when the patient arrives. Only a manager can take something off a bill, with a reason, and it is logged. The database allows one fee for a visit, and one payment for each line. |
| A route added without an access check | The server refuses to start. |

## What it does not protect against

- **What a bill gives away.** Reception sees the names on the price list, such as "Hepatitis B test", because the patient pays for them. They also see which doctor someone visits. If a name says too much, give the test a neutral one.
- **An owner who wants to read records.** Whoever can add staff can also add a doctor and sign in as them, or set a new PIN for a doctor and read records under that doctor's name. This can't be prevented on a computer the owner controls. The activity log shows the new staff member, and every PIN that someone else changed is shown above the list of opened records. A doctor whose PIN stops working should ask why. Someone with the database password can read everything.
- **Doctors and nurses who look without a reason.** Any doctor or nurse can open any patient's record, in every branch, because they may need it in an emergency. The list of opened records tells the owner afterwards. Read it now and then.
- **Copies.** Backups hold every medical record and are not encrypted. Keep them on an encrypted disk, and only sync them to a private folder that nobody else can open. A printed prescription or receipt is out of the app's hands.
- **A shared computer.** Medical writing that the server doesn't have yet is kept only in the memory of the open page, never in the browser's storage. A dropped connection or a session that ran out loses nothing, but closing or reloading the page does, after the browser has asked. Signing out clears it, after asking, and so does someone else signing in on that tab. Signing out in one tab closes the others, but keeps what they had not saved in memory until someone signs in there or the tab is closed. Sign out before leaving the desk.
- **Two people in one browser.** All tabs of a browser share one sign-in. When someone else signs in, a tab that was already open starts again as theirs. The server refuses to save anything that such a tab still sends, so nothing goes under the wrong name. What the first person had not saved is cleared.
- Someone with the database password or physical access to the server. They can switch the append-only rules off. Encrypt the disk and lock the machine away.
- Someone on the network deliberately locking a colleague out by typing five wrong PINs, or using up the 30 sign-in tries a minute that one address gets. Behind Docker Desktop, or any router that hides addresses, every device may count as one address. Keep customers off the shop's network.
- Someone on the network printing to the receipt printer or opening the drawer directly. Receipt printers have no password.
- Reading traffic on the network when the app is served over plain `http`. Use `https`.
