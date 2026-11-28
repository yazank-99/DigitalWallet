# Wallet API Demo

A learning/testing playground that simulates a Jordanian e-wallet. It runs **three**
Node.js + Express servers and uses **MongoDB Atlas** for persistent data (users,
transactions, money requests).

- **Gateway API (JSON)** — `http://localhost:3000` — auth, profile, balance, send money,
  request money, transaction history. Also serves the testing UI at `/index.html`.
- **Internal Service (XML)** — `http://localhost:4000` — intentionally **unauthenticated**
  account lookup (a security teaching demo).
- **Buggy API + Server Simulation** — `http://localhost:5000` — a deliberately flaky
  catalog/orders API with controllable failure modes (maintenance, rate limit, load, chaos).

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
INTERNAL_PORT=4000
ADMIN_USERNAME=<your-admin-username>
ADMIN_PASSWORD=<your-admin-password>
XML_API_USERNAME=<your-xml-api-username>
XML_API_PASSWORD=<your-xml-api-password>
INTERNAL_XML_URL=http://127.0.0.1:4000
```

> See `.env.example` for the full list of placeholders. For deployment on a single
> Render Free Tier Web Service, use `npm run start:prod` (runs `render-start.js`,
> which launches the internal XML service on `INTERNAL_PORT` and the public gateway
> on Render's injected `PORT`).

| Variable | Required | Purpose |
|----------|----------|---------|
| `MONGODB_URI` | **Yes** | MongoDB Atlas connection string (include the `wallet-demo` db name). The gateway, internal service, and seeder all read this. |
| `JWT_SECRET` | Yes | Secret used to sign/verify the **Bearer** login token (valid 1 hour). |
| `PUBLIC_TOKEN_SECRET` | Yes | Secret used to sign/verify the **Public** token (valid 10 minutes). |
| `PORT` | No | Gateway port (default `3000`). The internal service (`4000`) and buggy API (`5000`) use fixed ports. |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Yes | Credentials for the admin outage endpoints (`/admin/*`). Separate from everything else. |
| `XML_API_USERNAME` / `XML_API_PASSWORD` | Yes | Credentials for the protected XML Send Money API (`POST /internal/money/send`), sent only inside the XML `<auth>` block. **Separate from the admin credentials.** |
| `INTERNAL_XML_URL` | No | Base URL the gateway uses for the Send Money JSON→XML bridge (default `http://localhost:4000`). |

> `.env` is git-ignored. Never commit real credentials.

---

## 4. Quick start

```bash
npm install     # install dependencies
npm run seed    # wipe & reseed the 3 demo users (clears transactions & money requests)
npm start       # start all 3 servers (gateway + internal + buggy)
```

Then open the UI at <http://localhost:3000/index.html>.

Handy scripts:

| Command | What it does |
|---------|--------------|
| `npm start` | Runs `start.js` — spawns all three servers together. |
| `npm run seed` | Resets the database to a known clean state. Run this before a test run. |
| `npm run gateway` | Runs only the gateway (port 3000). |
| `npm run internal` | Runs only the internal XML service (port 4000). |

### Demo users (after seeding)

| Username | Password | Phone | Balance |
|----------|----------|-------|---------|
| yazan | pass123 | 0791234567 | 1500 JOD |
| ahmad | pass456 | 0797654321 | 800 JOD |
| sara | pass789 | 0781112233 | 2200 JOD |

---

## 5. Ports overview

| Port | Service | Auth | Format |
|------|---------|------|--------|
| `3000` | Gateway API | Public token → OTP → Login → Bearer | JSON |
| `4000` | Internal Service | **None** (security demo) | XML |
| `5000` | Buggy API + Server Simulation | None | JSON |

---

## 6. Documentation

See **[API-DOCS.md](API-DOCS.md)** for every endpoint: the full auth flow, profile,
balance, **Send Money**, **Request Money** (create/list/get/pay/reject/cancel),
**Transaction History**, the internal XML service, and the buggy API + simulation controls,
with request/response examples and all error codes.

---

## 7. Postman collection

A ready-to-import collection lives at **[postman-collection.json](postman-collection.json)**
(Postman Collection v2.1) with all endpoints organized into 8 folders.

**Import:**
1. Open Postman → **Import** (top-left) → **Files** → select `postman-collection.json`
   (or drag-and-drop the file into Postman).
2. The collection **Wallet API Demo** appears in the sidebar.

**Use:**
1. Make sure the servers are running (`npm start`) and the DB is seeded (`npm run seed`).
2. Open the collection → **Variables** tab. The base URLs default to `http://localhost:3000`
   (gateway), `:4000` (XML), `:5000` (buggy). Adjust if you changed `PORT`.
3. Run the **1. Auth Flow** folder **first** — `Get Public Token` and `Login` have test
   scripts that auto-save `publicToken` and `bearerToken` into collection variables, so every
   other request is authenticated automatically. (`Create Request` auto-saves `requestId` the
   same way.)
4. Then run any folder: **Account, Send Money, Request Money, Transactions, Internal XML,
   Buggy API, Server Simulation** — bodies and headers are pre-filled, including negative/edge
   cases (amount > 500, Idempotency-Key replay, IDOR `403`, expired request `409`).

**Collection variables:** `gatewayUrl`, `xmlUrl`, `buggyUrl`, `publicToken`, `bearerToken`,
`requestId`, `idempotencyKey`, `adminUsername`, `adminPassword`, `xmlApiUsername`, `xmlApiPassword`.

> **Before running the Send Money (XML) requests in folder 6:** fill `xmlApiUsername` and
> `xmlApiPassword` (collection Variables) with your `.env` `XML_API_USERNAME` /
> `XML_API_PASSWORD`. They are left empty so credentials are never shipped in the collection.

> **Before running folder "9. Server Outage Simulation & Admin":** open the collection's
> **Variables** tab and fill in `adminUsername` and `adminPassword` with the values from your
> `.env` (`ADMIN_USERNAME` / `ADMIN_PASSWORD`). They are intentionally left empty so credentials
> are never shipped inside the collection.

---

## 8. Suggested training sequence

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
   - Use the internal XML service (port 4000) to practice XML assertions, and the buggy
     API (port 5000) to practice resilience/retry and failure-mode testing.

---

## 9. Server outage simulation & Admin API

The project runs a **3-port architecture** — `3000` (gateway), `4000` (internal XML),
`5000` (buggy) — and ships a two-level outage simulation so you can practice resilience and
negative testing. Every outage response includes explicit database bits:

- `dbConnectedBit`: `1` = DB connected, `0` = disconnected.
- `dbDisconnectedBit`: the inverse (`1` = disconnected, `0` = connected).

### Level 1 — Per-User shutdown (any logged-in user)

Blocks **only your own user** across all three ports while the real database stays connected
for everyone else:

| Port | How your user is identified |
|------|-----------------------------|
| 3000 | your **Bearer token** (protected routes → `503 USER_SERVER_SHUTDOWN`) |
| 4000 | your **`<phone>`** in the XML body |
| 5000 | the **`X-Username`** request header |

- `POST /api/server/shutdown` (Bearer) — shut down your session.
- `POST /api/server/restart` (Bearer) — recover your session.

### Level 2 — Admin global shutdown (protected by `.env` credentials)

Blocks **all** requests on all three ports and **genuinely disconnects MongoDB** on 3000 & 4000.
Credentials come from `.env` (`ADMIN_USERNAME` / `ADMIN_PASSWORD`) and are **never** passed in
URL query params — use the JSON body or `X-Admin-Username` / `X-Admin-Password` headers.

- `POST /admin/shutdown` — global shutdown + MongoDB disconnect.
- `POST /admin/restart` — reconnect MongoDB + restore all ports.
- `GET /admin/users` (headers only) — list users without passwords; returns
  `503 DATABASE_DISCONNECTED` if called during an admin shutdown.

### Health checks

`GET /api/server/health` is available on **all three ports** and returns `503` during an admin
shutdown, otherwise `200` (with `dbConnectedBit` / `dbDisconnectedBit`). Port 5000's health
reports `centralShutdown: true` during an admin shutdown.

Shutdown flags live in `.server-shutdown.json` (git-ignored) so the three processes stay in
sync; `npm start` resets it on every launch. Full request/response examples are in
[API-DOCS.md](API-DOCS.md).

---

## 10. Send Money: Dual-mode JSON-to-XML bridge

**Send Money is the only endpoint that uses XML internally.** Request Money, Transaction
History, Account, and Auth are all JSON-only.

- **JSON mode (Port 3000):** `POST /api/money/send` and `POST /api/account/transfer` behave
  exactly as before from the caller's perspective (same JSON request/response). Under the hood
  the gateway authenticates the request, then forwards it as a protected `<sendMoneyRequest>`
  XML document to Port `4000` and maps the XML response back to the same JSON shape. If Port
  `4000` is unreachable or times out (5s), the gateway returns `502 XML_BRIDGE_UNAVAILABLE`.
- **Standalone XML mode (Port 4000):** `POST /internal/money/send` runs the identical money
  logic directly from XML. It is protected by an XML `<auth>` block (`XML_API_USERNAME` /
  `XML_API_PASSWORD` from `.env`, **never** HTTP headers, and separate from the admin creds),
  validates an `<actor>` (username + phone, optional case-insensitive name), and executes the
  `<transfer>`. Text fields like `note` are XML-escaped on the wire and stored as plain text.

Both paths share one implementation (`services/moneyService.js`), so limits, wallet cap,
idempotency, and error codes are identical. See [API-DOCS.md](API-DOCS.md) for XML examples
and the full error list.

---

## 11. Port 5000 Buggy Financial API (QA Bug Hunt Challenge)

Port 5000 also hosts a set of **intentionally defective** financial endpoints built for QA
training:

- `POST /api/buggy/money/send`, `POST /api/buggy/money/request`,
  `POST /api/buggy/money/request/:id/accept`, `POST /api/buggy/money/request/:id/reject`,
  `GET /api/buggy/money/history`, `GET /api/buggy/money/balance`.

They identify the caller by the **`X-Username`** header (no Bearer token). Port 5000 holds
**no database at all** — every call is bridged over **XML to the clean Port 4000 endpoints**
(section 14 of the docs), which are the real, correct implementation backed by MongoDB.

The integration layer contains **11 intentional bugs** (floating-point corruption, dropped
idempotency, silent fake successes, swapped requester/payer, stale cached balance, and more).
The challenge: call these endpoints and find the defects by **cross-checking** their responses
against Port 3000 (JSON), Port 4000 (XML), and MongoDB — never trust Port 5000's own output.

- **Trainees:** start from the "Buggy Financial API (Port 5000 — QA Bug Hunt)" section in
  [API-DOCS.md](API-DOCS.md) (expected contract, no spoilers), or Postman folder
  **"10. Buggy Financial API (5000)"**.
- **Trainers:** the full defect key is in [QA-BUG-HUNT-ANSWERS.md](QA-BUG-HUNT-ANSWERS.md)
  (do not share with trainees).

---

## 12. E-Voucher API

Buy digital gift cards (PUBG, Free Fire, PlayStation, Roblox, iTunes, Google Play, Netflix,
Shahid) from the wallet. It uses the same **dual-mode architecture** as Send Money:

```
Client → JSON (Port 3000) → XML bridge → Port 4000 (clean) → MongoDB
```

- **User endpoints (Bearer, Port 3000):** `GET /api/evouchers`, `GET /api/evouchers/:id`,
  `POST /api/evouchers/purchase`, `GET /api/evouchers/my-vouchers`,
  `GET /api/evouchers/my-vouchers/:purchaseId`. If Port 4000 is down → `502 XML_BRIDGE_UNAVAILABLE`.
- **Admin endpoints (`X-Admin-*` headers, Port 3000):** `GET/POST /admin/evouchers`,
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
requests are in Postman folders **"6. Internal XML (4000)"** and **"11. E-Vouchers (3000)"**.
