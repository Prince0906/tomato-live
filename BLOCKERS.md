# Blockers

## Admin login is not proved on the live server

- **What:** Admin login and `GET /api/ops/delays` pass in local tests. They are not proved live.
- **Why:** `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set on the host, but not in the local `.env`.
- **What you must do:** Copy both values from the Railway variables into `.env`, then run
  `npm run check:live`. The line `SKIP  admin checks` becomes `PASS  admin login` and
  `PASS  ops list classifies the order`.
