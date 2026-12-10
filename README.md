# Waterline

Waterline is an outage-alert simulator for a fictional water utility. Queue a service update, run a delivery attempt, then follow its retry and delivery history. Replaying an event reuses its original notification job.

Built with JavaScript, Node.js, Express, and PostgreSQL. The dashboard can process a job on demand. A standalone worker can also poll the queue.

## Run locally

Requires Node.js 22 or newer and PostgreSQL 17 or newer. With Docker installed, run these commands in PowerShell.

```powershell
npm.cmd ci
Copy-Item .env.example .env
docker compose up -d --wait
npm.cmd run db:migrate
npm.cmd start
```

Open [Waterline on localhost](http://127.0.0.1:3002). For an existing PostgreSQL instance, set `DATABASE_URL` in `.env` and skip the Docker command.

Run `npm.cmd run worker` in a second terminal for automatic processing. Run `npm.cmd test` for unit tests and `npm.cmd run test:integration` for API tests. Integration tests use a separate `TEST_DATABASE_URL`.
