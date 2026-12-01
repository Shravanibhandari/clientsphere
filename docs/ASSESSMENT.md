# Assessment verification guide
Run docker compose up -d --build, docker compose ps, docker compose exec api npm run test:capstone, docker compose exec ai pytest -q. Run capstone on a disposable database or use a fresh test admin; it assumes its known test password. Do not reset the existing database.

New lead and integration tables are created on API startup without deleting existing data. Leads are owner-scoped (admin can see all). Integration events are local sandbox records, not external provider delivery. Analytics conversion uses won / closed; average open age is not sales velocity.

API examples: authenticated GET/POST /api/v1/leads (name,email,consent boolean); PATCH /api/v1/leads/:id (status); GET/POST /api/v1/integrations (kind email/calendar/telephony, detail); GET /api/v1/analytics. FastAPI OpenAPI at http://localhost:7102/docs. Use Bearer token from /api/v1/auth/login.

Incident drill (local only): stop ai with docker compose stop ai; request forecast and verify degraded response; restore with docker compose start ai; verify forecast and record timestamps, actual logs, impact, cause and recovery. Do not claim evidence before running.

Remaining: complete CRUD/custom fields, configurable CSV scoring, true sales velocity, delayed workflow retries, provider/webhook integrations, full OpenAPI/Postman, security scanning, Git collaboration evidence, production HTTPS/backups/monitoring, and captured test results. CI workflow supplied but not executed here.
