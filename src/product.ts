import { fileURLToPath } from "node:url";
import type { Product } from "karobar-core/server";
import { admissionRoutes } from "./admissions.ts";
import { billingRoutes, onSale } from "./billing.ts";
import { keepOwnerOut } from "./common.ts";
import { labRoutes } from "./lab.ts";
import { patientRoutes } from "./patients.ts";
import { queueRoutes } from "./queue.ts";
import { setupRoutes } from "./setup.ts";
import { visitRoutes } from "./visits.ts";

const path = (to: string) => fileURLToPath(new URL(to, import.meta.url));
const reception = ["patients.read", "patients.write", "queue.read", "queue.write", "beds.read", "charges.add", "patients.bill", "display.read"];
const nurse = ["items.read", "patients.read", "patients.write", "queue.read", "beds.read", "charges.add", "admissions.write", "medical.read", "medical.notes"];

export const product: Product = {
  webRoot: path("../dist"),
  migrations: { name: "clinic", dir: path("../migrations") },
  roles: {
    owner: ["access.read"],
    // Runs the place without reading anybody's notes.
    manager: [...reception, "charges.cancel", "admissions.write"],
    cashier: reception,
    nurse,
    doctor: [...nurse, "medical.write", "lab.read"],
    lab: ["lab.read", "lab.write"],
    // For the screen in the waiting room, so nobody has to leave a real account signed in there.
    display: ["display.read"],
  },
  onSale,
  routes: (app, sql) => {
    keepOwnerOut(app);
    setupRoutes(app, sql);
    patientRoutes(app, sql);
    queueRoutes(app, sql);
    visitRoutes(app, sql);
    labRoutes(app, sql);
    admissionRoutes(app, sql);
    billingRoutes(app, sql);
  },
};
