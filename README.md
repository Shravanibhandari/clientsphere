# ClientSphere CRM (starter, ports 7100-7102)

## Run (Docker Desktop chahiye)
1. `docker compose up --build`
2. Web http://localhost:7100 | API http://localhost:7101/health | Intelligence http://localhost:7102/docs
Ports: web 7100, api 7101, ai 7102, postgres 5435, redis 6382.
Admin: sign up with ADMIN_EMAIL (.env). Admin promotes users to Manager from Insights tab.

## Capstone proof
`cd api && npm install && npm run test:capstone` (API running). Python: `cd ai-service && pip install -r requirements.txt && pytest`.

## Design decisions
- Contacts<->Companies is many-to-many via `contact_companies` (composite PK; ON DELETE CASCADE removes links only, never contacts).
- Visibility is enforced in SQL (not UI): rep = own records + deals they collaborate on; manager = own team; admin = all.
- Collaborators in `opportunity_team`; only owner / team manager / admin can add them.
- Stage changes follow an explicit transition map; `version` column = optimistic locking (concurrent edits -> 409).
- Dedup: unique index on lower(email); imports are idempotent and report created/duplicate/invalid.
- Automation: rule fires once per (rule, opportunity) via PK on automation_runs; actions only create tasks, so no loops.
- Audit log: stage changes, role changes, collaborator adds, imports, contact views. Support role never sees deal amounts.
- FastAPI owns no data: Express sends it the numbers; timeouts + degraded fallback.

## NOT done yet (honest limitations)
Lead entity separate from contacts, custom fields, delayed/retried automations (Redis/BullMQ), email/calendar/telephony/lead-capture
integrations + consent storage, refresh tokens, multi-tenant orgs, field-level sharing rules beyond amount hiding, Jest/Playwright suites,
OpenAPI/Postman, GitHub Actions, HTTPS deploy, backups, monitoring, incident RCA.
