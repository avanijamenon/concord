# Concord demo app

A tiny shop backend used to replay the scenarios in the Concord design doc. The code is
intentionally minimal; it exists so agent sessions have realistic files and contracts to touch.

- `src/reports/` — report pages; `export.ts` is Ben's merged "download report as spreadsheet"
- `src/auth/` — JWT auth (Ben may be replacing it with server sessions)
- `src/orders/` — the `Order` schema (`Order.total`)
- `src/billing/`, `src/checkout/` (with a flaky test), `src/shared/`, `src/mobile/`
