export interface Report { id: string; title: string; rows: Record<string, string | number>[] }

const reports: Report[] = [
  { id: "sales-q3", title: "Q3 sales", rows: [{ region: "EU", total: 1200 }, { region: "US", total: 3400 }] },
];

export function getReport(id: string): Report | undefined {
  return reports.find((r) => r.id === id);
}
