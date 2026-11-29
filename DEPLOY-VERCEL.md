# Deploying to Vercel with Turso (SQLite-compatible)

## 1. One-time database setup (from your machine)

1. `npm install`
2. Create a local `.env` (never commit it) with:

   ```
   DB_KIND=libsql
   TURSO_DATABASE_URL=libsql://<your-db>.turso.io
   TURSO_AUTH_TOKEN=<your token>
   INITIAL_ADMIN_USER=admin
   INITIAL_ADMIN_PASSWORD=<10+ chars, letters and digits, must not contain the username>
   ```

3. `npm run db:init`. This creates the tables, the default scoring config and the first admin. It is safe to run again.
4. Optional sanity check: `npm run check:db`.

Re-run `npm run db:init` after any update that changes `sql/schema.*.sql`, because production runs with `SKIP_SCHEMA=true`.

## 2. Vercel project

1. Push the repo to GitHub (`.env` is git-ignored) and import it in Vercel. Framework preset: **Other**. No build command.
2. Environment variables (Production and Preview):

   | Name | Value |
   |---|---|
   | `DB_KIND` | `libsql` |
   | `TURSO_DATABASE_URL` | from Turso |
   | `TURSO_AUTH_TOKEN` | from Turso |
   | `SKIP_SCHEMA` | `true` |
   | `ANTHROPIC_API_KEY` | optional, enables PDF reading |
   | `MAX_DOC_MB` | optional, default 4 on Vercel |

   Do **not** set `INITIAL_ADMIN_PASSWORD` on Vercel. On Vercel, secure cookies, HSTS and client-IP handling turn on automatically.
3. `vercel.json` pins the function to `dub1` (Dublin, same AWS region as an `aws-eu-west-1` Turso database). Change it if your database is elsewhere.
4. Deploy, open the URL, log in as the admin and set a new password.

## 3. After the first deploy

- Monitor `https://<your-domain>/api/health?db=1` (returns `{"ok":true,"db":true}`).
- Check Settings > Audit: login rows should show real client IPs.
- Upload a small bank statement and an I-Score PDF.
- Rotate the Turso token if it was ever pasted anywhere outside Vercel and your `.env`.

## Troubleshooting

- **`Invalid export found in module "/var/task/server.cjs"`**: Vercel auto-detects `server.js`, `app.js` and `index.js` (also under `src/`) in the project root as the app entry point. This project's only entry is `api/index.js`, and the Node server lives in `main.js` for that reason. Don't add or rename a file to one of those names at the root.
- **Wrong region**: check the deployment's Functions tab. If it isn't `dub1`, set Function Region in Project Settings > Functions.

## Known limits on Vercel

- Uploads are capped at 4 MB by default because the platform body limit is 4.5 MB. A larger limit needs Vercel's large request body beta (Pro plan, 4 GB function memory, `VERCEL_SUPPORT_LARGE_REQUEST_BODY=1`); then raise `MAX_DOC_MB`.
- The user-admin mutex (`locked()`) is per instance. The "last active admin" protection could be raced by two admins acting in the same second from different instances. The risk is low for an internal tool with a handful of admins.
- Every request makes several sequential database calls over the network, so keep the function and database in the same region.
