import { resolveSetupStatus } from "~/server/services/setup/setupStatus";
import { AdminDashboard } from "./AdminDashboard";

export default function AdminPage() {
  // Read on the server per request (the layout's auth() makes this dynamic),
  // so a variable added in the host's dashboard shows after the restart it needs.
  return <AdminDashboard setupStatus={resolveSetupStatus(process.env)} />;
}
