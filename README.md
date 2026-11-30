# ECANTEEN

Order ahead, skip the queue. Node backend (no dependencies) + the ECANTEEN web app.

## What the backend does
- Stores the menu, orders and payment QR on the server (not in each browser).
- Students place orders; the **server** works out prices and the token number.
- Staff sign in with ID + PIN (checked on the server) to see all orders, change status, edit the menu and QR.
- Students only receive their own orders.

## Run locally
```bash
npm test          # automated tests
npm run build     # builds dist/
npm start         # http://localhost:10000
```
Needs Node 20+. Staff demo logins: `STAFF01 / 1234`, `STAFF02 / 5678`.

## Docker
```bash
docker build -t ecanteen .
docker run -p 10000:10000 ecanteen
```

## Git + GitHub (first time)
```bash
cd ecanteen-backend
git init
git add .
git commit -m "ECANTEEN backend"
git branch -M main
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin main
```
GitHub Actions (`.github/workflows/ci.yml`) then runs lint, tests, build and a Docker smoke test on every push.
Check it under the repo's **Actions** tab.

## Deploy on Render
1. Sign in at https://render.com with GitHub.
2. **New +  >  Blueprint**, pick your repo. Render reads `render.yaml` and creates the web service.
   (Or **New + > Web Service**, pick the repo, Language: **Docker**, Health Check Path: `/api/health`.)
3. Wait for the build. Your live URL looks like `https://ecanteen-xxxx.onrender.com`.
4. In the service's Settings, set **Auto-Deploy** to "After CI Checks Pass" so only green builds go live.

### Good to know (free plan)
- The service sleeps after ~15 min idle; the first visit then takes about a minute to wake.
- The free plan has no persistent disk, so orders and menu edits reset when the service restarts or redeploys.
  For permanent data, use a paid plan and uncomment the `disk:` block in `render.yaml`.
- Change the default staff PINs by setting a `STAFF_USERS` environment variable
  (`{"STAFF01":{"pw":"new-pin","name":"Lakshmi"}}`).

## API
| Method | Path | Who |
|---|---|---|
| GET | `/api/health` | anyone |
| GET | `/api/state?name=&since=` | anyone (staff token: all orders) |
| POST | `/api/orders` | anyone |
| POST | `/api/login` | staff |
| PATCH | `/api/orders/:id` | staff |
| PUT | `/api/menu`, `/api/pay` | staff |
