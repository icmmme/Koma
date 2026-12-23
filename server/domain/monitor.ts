import type { DatabaseSync } from "node:sqlite";
import { queryDay, queryJournal, queryOverview, type ViewMode } from "./query.ts";

type MonitorView = "overview" | "day" | "journal";
interface MonitorRoute {
  mode: ViewMode;
  view: MonitorView;
}

const routes = new Map<string, MonitorRoute>();
for (const mode of ["private", "public"] as const) {
  for (const view of ["overview", "day", "journal"] as const) {
    routes.set(`/api/${mode}/${view}`, { mode, view });
  }
}

export function monitorRoute(path: string) {
  return routes.get(path);
}

export function queryMonitor(
  db: DatabaseSync,
  { mode, view }: MonitorRoute,
  dateIso: string,
  deviceId: string | null,
  tz: string
) {
  if (view === "overview") return queryOverview(db, dateIso, mode, tz);
  const query = view === "journal" ? queryJournal : queryDay;
  return query(db, dateIso, deviceId, mode, tz);
}
