import "@fontsource-variable/archivo/wdth.css";
import "@fontsource/noto-nastaliq-urdu/arabic-400.css";
import "@fontsource/noto-nastaliq-urdu/arabic-700.css";
import "karobar-core/ui/styles.css";
import "./clinic.css";
import { App, DrawerScreen, type Page, ReportsScreen, SalesScreen } from "karobar-core/ui";
import { createRoot } from "react-dom/client";
import { AdmissionsScreen } from "./admissions.tsx";
import { DisplayScreen } from "./display.tsx";
import { guarded, guardWriting, signOutSafely } from "./guard.tsx";
import { LabScreen } from "./lab.tsx";
import { PatientsScreen } from "./patients.tsx";
import { QueueScreen } from "./queue.tsx";
import { ActivityPage, ServicesScreen, SettingsPage, StaffPage } from "./setup.tsx";
import { labels, urdu } from "./urdu.ts";

const pages: Page[] = [
  { id: "queue", label: "Queue", needs: "queue.read", screen: QueueScreen },
  { id: "patients", label: "Patients", needs: "patients.read", screen: PatientsScreen },
  { id: "admissions", label: "Admissions", needs: "beds.read", screen: AdmissionsScreen },
  { id: "lab", label: "Lab", needs: "lab.read", screen: LabScreen },
  { id: "display", label: "Display", needs: "display.read", screen: DisplayScreen },
  { id: "sales", label: "Sales", needs: "sales.read", screen: SalesScreen },
  { id: "services", label: "Services", needs: "items.write", screen: ServicesScreen },
  { id: "drawer", label: "Drawer", needs: "shift.use", screen: DrawerScreen },
  { id: "reports", label: "Reports", needs: "reports.read", screen: ReportsScreen },
  { id: "activity", label: "Activity", needs: "audit.read", screen: ActivityPage },
  { id: "staff", label: "Staff", needs: "staff.write", screen: StaffPage },
  { id: "settings", label: "Settings", needs: "settings.write", screen: SettingsPage },
].map((page) => ({ ...page, screen: guarded(page.screen) }));
guardWriting();

createRoot(document.getElementById("root")!).render(<App product="Karobar Clinic" pages={pages} phrases={urdu} labels={labels} signOut={signOutSafely} />);
