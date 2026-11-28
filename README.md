# Wallet API Demo

A learning/testing playground that simulates a Jordanian e-wallet. It runs a
**Node.js + Express** Gateway API and uses **MongoDB Atlas** for persistent data (users,
transactions, money requests).

- **Gateway API (JSON)** — `http://localhost:3000` — auth, profile, balance, send money,
  request money, transaction history, and e-vouchers. Also serves the testing UI at `/index.html`.

---

## 1. Prerequisites

- **Node.js 18+** and npm.
- A **MongoDB Atlas** account (free tier is fine).

---

## 2. MongoDB Atlas setup (required)

The app will not start without a reachable MongoDB connection string.

1. **Create a cluster**
   - Sign in at <https://cloud.mongodb.com> and create a free **M0** cluster (any cloud/region).

2. **Create a database user**
   - *Database Access → Add New Database User.*
   - Use **password** authentication and give the user the
     **Read and write to any database** role (or read/write on the `wallet-demo` database).
   - Remember the username and password — they go into the connection string.

3. **Whitelist your IP (Network Access)**
   - *Network Access → Add IP Address.*
   - Add your current IP, or `0.0.0.0/0` (allow from anywhere) for local training only.
   - If the app hangs on startup or times out connecting, this is almost always the cause.

4. **Get the connection string**
   - *Clusters → Connect → Drivers → Node.js.*
   - Copy the `mongodb+srv://...` URI and append the database name `wallet-demo`, e.g.:
     ```
     mongodb+srv://<user>:<password>@cluster0.xxxx.mongodb.net/wallet-demo
     ```

---

## 3. `.env` configuration (required)

Create a `.env` file in the project root. **`MONGODB_URI` must be set before running
anything** — `db.js` reads it on startup and exits if the connection fails.

```env
MONGODB_URI=mongodb+srv://<user>:<password>@cluster0.xxxx.mongodb.net/wallet-demo
JWT_SECRET=<your-jwt-secret>
PUBLIC_TOKEN_SECRET=<your-public-token-secret>
PORT=3000
ADMIN_USERNAME=<your-admin-username>
ADMIN_PASSWORD=<your-admin-password>
```

> See `.env.example` for the full list of placeholders. For deployment on a single
> Render Free Tier Web Service, use `npm run start:prod` (runs `render-start.js`), which
> launches the gateway on Render's injected `PORT`.

| Variable | Required | Purpose |
|----------|----------|---------|
| `MONGODB_URI` | **Yes** | MongoDB Atlas connection string (include the `wallet-demo` db name). The gateway and the seeder read this. |
| `JWT_SECRET` | Yes | Secret used to sign/verify the **Bearer** login token (valid 1 hour). |
| `PUBLIC_TOKEN_SECRET` | Yes | Secret used to sign/verify the **Public** token (valid 10 minutes). |
| `PORT` | No | Gateway port (default `3000`). |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Yes | Credentials for the admin outage endpoints (`/admin/*`). Separate from everything else. |

> `.env` is git-ignored. Never commit real credentials.

---

## 4. Quick start

```bash
npm install     # install dependencies
npm run seed    # wipe & reseed the demo users (clears transactions & money requests)
npm start       # start the gateway
```

Then open the UI at <http://localhost:3000/index.html>.

Handy scripts:

| Command | What it does |
|---------|--------------|
| `npm start` | Starts the gateway. |
| `npm run seed` | Resets the database to a known clean state. Run this before a test run. |
| `npm run gateway` | Runs the gateway (port 3000). |

### Demo users (after seeding)

| Username | Password | Phone | Balance |
|----------|----------|-------|---------|
| yazan | pass123 | 0791234567 | 1500 JOD |
| ahmad | pass456 | 0797654321 | 800 JOD |
| sara | pass789 | 0781112233 | 2200 JOD |

---

## 5. Documentation

See **[API-DOCS.md](API-DOCS.md)** for every endpoint: the full auth flow, profile,
balance, **Send Money**, **Request Money** (create/list/get/pay/reject/cancel),
**Transaction History**, and **E-Vouchers**, with request/response examples and all error codes.

---

## 6. Postman collection

A ready-to-import collection lives at **[postman-collection.json](postman-collection.json)**
(Postman Collection v2.1) with the gateway endpoints organized into folders.

**Import:**
1. Open Postman → **Import** (top-left) → **Files** → select `postman-collection.json`
   (or drag-and-drop the file into Postman).
2. The collection **Wallet API Demo** appears in the sidebar.

**Use:**
1. Make sure the gateway is running (`npm start`) and the DB is seeded (`npm run seed`).
2. Open the collection → **Variables** tab. The base URL defaults to `http://localhost:3000`.
   Adjust if you changed `PORT`.
3. Run the **1. Auth Flow** folder **first** — `Get Public Token` and `Login` have test
   scripts that auto-save `publicToken` and `bearerToken` into collection variables, so every
   other request is authenticated automatically. (`Create Request` auto-saves `requestId` the
   same way.)
4. Then run any folder: **Account, Send Money, Request Money, Transactions, E-Vouchers** —
   bodies and headers are pre-filled, including negative/edge cases (amount > 500,
   Idempotency-Key replay, IDOR `403`, expired request `409`).

**Collection variables:** `gatewayUrl`, `publicToken`, `bearerToken`, `requestId`,
`idempotencyKey`, `adminUsername`, `adminPassword`.

> **Before running the Admin folder:** open the collection's **Variables** tab and fill in
> `adminUsername` and `adminPassword` with the values from your `.env`
> (`ADMIN_USERNAME` / `ADMIN_PASSWORD`). They are intentionally left empty so credentials
> are never shipped inside the collection.

---

## 7. Suggested training sequence

This project is built for API-testing practice. Work through it in this order:

1. **Postman first.**
   - Walk the auth flow (public-token → otp/send → otp/verify → login) and save the
     Bearer token to a Postman environment variable.
   - Exercise the money endpoints: send money (happy path + each validation error),
     create/list/pay/reject/cancel money requests, and the transaction-history filters
     (`type`, `direction`, `reference`, `fromDate`/`toDate`).
   - Practice assertions on status codes, `success`, specific `error` codes, and amounts.

2. **Then Java RestAssured.**
   - Re-implement the same flows as automated tests: chain the auth tokens, assert status
     codes and JSON paths, and cover the negative cases (limits, wallet cap, idempotency,
     IDOR `403`, expiry `409`).

---

## 8. Admin API & per-user outage simulation

The gateway ships a two-level outage simulation so you can practice resilience and negative
testing.

### Level 1 — Per-user shutdown (any logged-in user)

Blocks **only your own user** — identified by your **Bearer token** — while the real database
stays connected for everyone else; protected routes return `503 USER_SERVER_SHUTDOWN`.

- `POST /api/server/shutdown` (Bearer) — shut down your session.
- `POST /api/server/restart` (Bearer) — recover your session.

### Level 2 — Admin global shutdown (protected by `.env` credentials)

Blocks **all** requests and **genuinely disconnects MongoDB**. Credentials come from `.env`
(`ADMIN_USERNAME` / `ADMIN_PASSWORD`) and are **never** passed in URL query params — use the
JSON body or `X-Admin-Username` / `X-Admin-Password` headers.

- `POST /admin/shutdown` — global shutdown + MongoDB disconnect.
- `POST /admin/restart` — reconnect MongoDB + restore service.
- `GET /admin/users` (headers only) — list users without passwords; returns
  `503 DATABASE_DISCONNECTED` if called during an admin shutdown.

### Health checks

`GET /api/server/health` returns `503` during an admin shutdown, otherwise `200`. Full
request/response examples are in [API-DOCS.md](API-DOCS.md).

---

## 9. E-Voucher API

Buy digital gift cards (PUBG, Free Fire, PlayStation, Roblox, iTunes, Google Play, Netflix,
Shahid) from the wallet.

- **User endpoints (Bearer):** `GET /api/evouchers`, `GET /api/evouchers/:id`,
  `POST /api/evouchers/purchase`, `GET /api/evouchers/my-vouchers`,
  `GET /api/evouchers/my-vouchers/:purchaseId`.
- **Admin endpoints (`X-Admin-*` headers):** `GET/POST /admin/evouchers`,
  `PATCH /admin/evouchers/:id/stock` (`stock` or `add`), `PATCH /admin/evouchers/:id`.
- **10 seeded vouchers** across `gaming` / `app_stores` / `streaming`: `ev-pubg-325`,
  `ev-pubg-660`, `ev-ff-530`, `ev-psn-20`, `ev-roblox-10` (0 stock), `ev-itunes-15`,
  `ev-itunes-25` (admin-disabled), `ev-gplay-10`, `ev-netflix-1m`, `ev-shahid-1m`. Each has an
  external **`imageUrl`** (URL only — no image files are stored on the server). Catalog filters
  `category` / `product` are **case-insensitive**.
- **Promo codes (no fees):** `SUPPORT1`–`SUPPORT50` (case-insensitive, optional space), max 50%;
  empty/whitespace = no promo; over 50 → `PROMO_DISCOUNT_EXCEEDED`; invalid → `INVALID_PROMO_CODE`.
- **Masked disable:** a disabled voucher (`isActive: false`) or one with `stock ≤ 0` shows to
  users as `out_of_stock` (never "disabled") and purchases return `409 OUT_OF_STOCK`.
- **Wallet integration:** each purchase buys exactly 1, debits the final price, **counts toward
  the daily limits** (`1000 JOD` / `10 tx`), and appears in `GET /api/money/transactions` as
  `type: "evoucher_purchase"`. Idempotency is supported via the `Idempotency-Key` header.

Full request/response details and the error table are in [API-DOCS.md](API-DOCS.md); ready-made
requests are in the Postman **E-Vouchers** folder.
