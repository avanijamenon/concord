// Merged by Ben: download a report as a spreadsheet (.xlsx-compatible tab-separated values).
import { getReport } from "./reports.ts";

export function reportAsSpreadsheet(id: string): string {
  const report = getReport(id);
  if (!report) throw new Error(`no report ${id}`);
  const cols = Object.keys(report.rows[0] ?? {});
  return [cols.join("\t"), ...report.rows.map((r) => cols.map((c) => r[c]).join("\t"))].join("\n");
}
