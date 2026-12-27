# Tomato Live Backend

Modular, deployable Node.js backend for **Tomato Live** — real-time food ordering, payment webhook verification, Redis GEO rider tracking, asynchronous BullMQ dispatch, WebSocket/SSE live tracking, and grounded AI support.

## Architecture Overview

```mermaid
flowchart LR
  Client[Customer / Restaurant / Rider App] -->|REST + JWT| API[Express API Server]
  Client -->|WebSocket /ws or SSE /track| WS[Live Tracking Gateway]
  Stripe[Payment Provider] -->|HMAC Raw Webhook| API
  API --> PG[(PostgreSQL)]
  API --> RedisGeo[(Redis GEO + Heartbeats)]
  API -->|Enqueue dispatch job| BullMQ[(Redis + BullMQ)]
  BullMQ --> Worker[Separate Dispatch Worker Process]
  Worker --> PG
  Worker --> RedisGeo
  Worker -->|Pub/Sub events| RedisBus[(Redis Pub/Sub)]
  API -->|Pub/Sub events| RedisBus
  RedisBus --> WS
```

### Key Architectural Guarantees
- **HTTP requests never dispatch riders directly.** Marking an order `READY` persists the state transition in PostgreSQL and enqueues a durable BullMQ job on the `dispatch` queue.
- **Separate worker process (`src/worker.js`)** executes dispatch jobs, offer-timeout jobs (`offer-timeout` queue), and a crash-safe periodic sweeper (offline rider pruning, overdue offer expiry, orphaned `READY` order re-enqueue).
- **Cross-process live tracking:** API and worker publish state/location/offer events over Redis Pub/Sub so WebSocket (`/ws`) and SSE (`/api/orders/:id/track`) clients receive updates regardless of which process originated them.

## How Double Assignment & Capacity Violations Are Prevented

Multiple independent layers enforce correctness under parallel dispatch workers and concurrent offer acceptances:

1. **Single Pending Offer per Order (Partial Unique Index):**
   `idx_dispatch_offers_one_pending_per_order` on `dispatch_offers(order_id) WHERE status = 'PENDING'` guarantees at the database level that two parallel dispatch workers can never create two active offers for the same order.
2. **Atomic Workload Reservations (`rider_state`):**
   Before inserting a pending offer, the worker executes a conditional atomic update inside the same transaction:
   ```sql
   UPDATE rider_state
   SET reserved_load = reserved_load + 1, updated_at = NOW()
   WHERE rider_id = $1
     AND online = TRUE
     AND last_ping_at >= NOW() - ($2 * INTERVAL '1 second')
     AND (reserved_load + active_load) < capacity
   RETURNING rider_id, capacity, reserved_load, active_load;
   ```
   A database `CHECK (reserved_load + active_load <= capacity)` constraint provides a hard engine-level backstop.
3. **Authoritative Database Clock on Offer Acceptance:**
   `acceptOffer()` locks the offer row (`FOR UPDATE`) and checks `expires_at > NOW()` using PostgreSQL's clock — even if the timeout job has not yet run. Expired offers are immediately transitioned to `EXPIRED`, their reservation is released, a re-dispatch job is enqueued, and `410 OFFER_EXPIRED` is returned.
4. **Unique Assignment Table & Conditional Order Update:**
   `order_assignments` has `order_id PRIMARY KEY` and `offer_id UNIQUE`. Accepting an offer transitions `reserved_load -> active_load`, conditionally updates `dispatch_offers WHERE status = 'PENDING' AND expires_at > NOW()`, inserts into `order_assignments`, and conditionally updates `orders WHERE status = 'READY' AND assigned_rider_id IS NULL` — all inside one ACID transaction.
5. **Safe Release & Other Offers Preserved:**
   Unlike the legacy prototype, accepting one offer never wipes a rider's other valid offers. Active load is decremented on `DELIVERED` or `CANCELLED`; reserved load is decremented on `EXPIRED`, `REJECTED`, or `CANCELLED`.

## Directory Structure

```text
src/
  config/         # Centralized Zod env validation & structured JSON logger
  db/             # PostgreSQL pool & idempotent SQL migration runner
    migrations/   # 001_initial.sql (full relational schema + constraints)
  redis/          # ioredis clients, Redis GEO store, Pub/Sub event bus
  queues/         # BullMQ dispatch & offer-timeout queues
  middleware/     # JWT auth/RBAC, Zod validation, consistent JSON errors
  services/       # orderLifecycle, paymentService, dispatchService, trackingService, supportService
  routes/         # auth, restaurants, orders, riders, payments, support, eval, health, docs
  ws/             # Authenticated WebSocket live tracking gateway (/ws)
  docs/           # OpenAPI 3.0.3 specification served at /docs & /openapi.json
  app.js          # Express app factory (raw body preserved for webhook route)
  server.js       # API + WebSocket server entrypoint
  worker.js       # Separate BullMQ dispatch + timeout + sweeper worker
scripts/
  simulator.js    # Load simulator (100 riders, 200+ orders, movement, webhooks, metrics)
tests/
  helpers/        # Test harness (real Postgres via TEST_DATABASE_URL or embedded PGlite)
  integration.test.js
  dispatch-race.test.js
  run-all.js
```

## Environment Setup

Copy `.env.example` to `.env` and configure values:

```bash
cp .env.example .env
```

Required variables validated at startup by `src/config/env.js`:
- `PORT` — HTTP/WS server port (default `3000`)
- `DATABASE_URL` — PostgreSQL connection string
- `REDIS_URL` — Redis connection string
- `JWT_SECRET` — Strong secret (`>= 16` chars dev, `>= 32` chars in production; legacy hardcoded secret is rejected)
- `WEBHOOK_SECRET` — HMAC secret (`whsec_aiopen_r2_test` for deployment test)
- `EVAL_MODE` — `true` only in eval/test environments to mount `POST /api/eval/actors`
- `DISPATCH_RADIUS_KM` — Search radius in km (default `10`)
- `OFFER_TIMEOUT_SECONDS` — Offer expiry duration (default `30`)
- `RIDER_OFFLINE_SECONDS` — Heartbeat TTL before rider marked offline (default `60`)
- `MAX_RIDER_CAPACITY` — Default/cap rider concurrent capacity (default `2`)
- `LLM_API_KEY` — OpenAI-compatible API key (required when `NODE_ENV=production`)
- `LLM_MODEL` — Model name (default `gpt-4o-mini`)

Never commit `.env` to Git (excluded by `.gitignore`).

## Local Development

```bash
# 1. Start PostgreSQL and Redis (or use Docker Compose)
npm install
npm run migrate

# 2. Start API server (Terminal 1)
npm start

# 3. Start separate dispatch worker (Terminal 2)
npm run worker
```

OpenAPI interactive docs: `http://localhost:3000/docs`  
Raw OpenAPI JSON: `http://localhost:3000/openapi.json`

## Docker Deployment

```bash
# Build and launch PostgreSQL, Redis, migrations, API, and worker
docker compose up --build -d

# Check readiness
curl http://localhost:3000/ready

# View logs
docker compose logs -f api worker
```

For production deployments:
1. Set `NODE_ENV=production`, `EVAL_MODE=false`, a cryptographically random `JWT_SECRET` (`>= 32` chars), `WEBHOOK_SECRET`, strong `POSTGRES_PASSWORD`, and `LLM_API_KEY`.
2. Terminate TLS at a reverse proxy (Nginx / ALB / Caddy) forwarding HTTP and WebSocket (`Upgrade` / `Connection`) headers to `api:3000`.
3. Run `migrate` as a one-shot job before rolling out new `api` and `worker` containers.
4. Scale `api` and `worker` independently; Redis Pub/Sub keeps WebSocket/SSE clients synchronized across replicas.

## Required Endpoint Contract

| Method | Path | Auth | Notes |
|---|---|---|---|
| `POST` | `/api/orders` | Customer / Admin | Requires `Idempotency-Key`; validates totals & menu prices; returns `{ id, status, total, ... }` |
| `POST` | `/api/orders/:id/status` | Role + Ownership | `PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` & `CANCELLED`; `ACCEPTED` requires paid order; `READY` enqueues async dispatch |
| `GET` | `/api/orders/:id` | Owner / Assigned / Admin | Returns authorized order details (`id`, `status`, `total`, ...) |
| `GET` | `/api/orders/:id/track` | Owner / Assigned / Admin | SSE live tracking stream (`snapshot`, `order_status`, `rider_location`, `eta_update`) |
| `POST` | `/api/riders/:id/location` | Rider (self) / Admin | Validates coordinates/timestamp; stores in Redis GEO; publishes live location & ETA |
| `GET` | `/api/riders/:id/offers` | Rider (self) / Admin | Returns `{ offers: [{ offer_id, order_id, expires_at, ... }] }` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Rider (self) / Admin | Atomic acceptance; rejects expired offers even before timer runs |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | Rider (self) / Admin | Rejects offer, frees reservation, triggers re-dispatch |
| `POST` | `/api/payments/webhook` | HMAC `X-Signature` | Raw body HMAC-SHA256 `t=<unix>,v1=<hex>`, replay protection, amount/state validation; **no mock bypass** |
| `POST` | `/api/support/ask` | Authenticated + Order access | Explicit backend tools + LLM tool-calling; never invents facts; states `UNKNOWN` when evidence is absent |
| `POST` | `/api/eval/actors` | `EVAL_MODE=true` only | Returns `{ riders: [{ id, token, capacity }], restaurants, customers }` |

Additional utility endpoints:
- `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`
- `GET /api/restaurants`, `POST /api/restaurants`, `GET /api/restaurants/:id/menu`, `POST /api/restaurants/:id/menu`
- `GET /api/orders` (role-scoped listing)
- `GET /health`, `GET /ready`, `GET /docs`, `GET /openapi.json`

## API Examples

### 1. Place Order (Idempotent)
```bash
curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: order-key-001" \
  -H "Content-Type: application/json" \
  -d '{
    "restaurant_id": "rest_abc123",
    "items": [{"name": "Hyderabadi Biryani", "qty": 1, "unit_price": 350}],
    "total": 350,
    "delivery_location": {"lat": 12.9800, "lng": 77.6000}
  }'
```

### 2. Send Signed Payment Webhook
```bash
BODY='{"id":"evt_101","type":"payment.succeeded","data":{"order_id":"ord_xxx","amount":350}}'
TS=$(date +%s)
SIG=$(printf "%s.%s" "$TS" "$BODY" | openssl dgst -sha256 -hmac "whsec_aiopen_r2_test" -hex | awk '{print $2}')

curl -X POST http://localhost:3000/api/payments/webhook \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=${TS},v1=${SIG}" \
  -d "$BODY"
```

### 3. Rider Location Ping
```bash
curl -X POST http://localhost:3000/api/riders/$RIDER_ID/location \
  -H "Authorization: Bearer $RIDER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"lat": 12.9721, "lng": 77.5951, "timestamp": "2026-12-27T17:00:00Z"}'
```

### 4. Ask Grounded AI Support
```bash
curl -X POST http://localhost:3000/api/support/ask \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"question": "Why is my order late?", "order_id": "ord_xxx"}'
```

## Live Tracking Protocol (WebSocket & SSE)

### WebSocket (`ws://<host>:<port>/ws`)
1. **Connect** to `/ws` (optionally passing `?token=<JWT>` in query string).
2. **Authenticate** (if not passed via query string):
   ```json
   { "type": "auth", "token": "<JWT>" }
   ```
   Server responds:
   ```json
   { "type": "authenticated", "user_id": "cust_...", "role": "customer" }
   ```
3. **Subscribe to an order** (authorized customer, assigned rider, owning restaurant, or admin):
   ```json
   { "type": "subscribe", "order_id": "ord_..." }
   ```
   Server responds with `{ "type": "subscribed", "order_id": "ord_..." }` immediately followed by an authoritative tracking snapshot:
   ```json
   {
     "type": "snapshot",
     "order_id": "ord_...",
     "status": "READY",
     "payment_status": "SUCCEEDED",
     "rider_id": "rider_...",
     "rider_location": {
       "lat": 12.9721,
       "lng": 77.5951,
       "last_ping_at": "2026-12-27T17:00:00.000Z",
       "age_seconds": 3.2,
       "online": true,
       "is_stale": false,
       "source": "redis_geo"
     },
     "location_stale": false,
     "distance_km": 0.42,
     "eta_minutes": 2,
     "snapshot_at": "2026-12-27T17:00:03.200Z"
   }
   ```
4. **Live server events:**
   - `order_status` / `order_assigned` / `payment_update` — order status changes
   - `rider_location` — rider coordinate updates with `is_stale`, `distance_km`, `eta_minutes`
   - `eta_update` — updated ETA calculation
   - `new_offer` / `offer_expired` / `offer_cancelled` — sent to the target rider only
   - `pong` — reply to `{ "type": "ping" }`
5. **Unsubscribe:** `{ "type": "unsubscribe", "order_id": "ord_..." }`
6. **Reconnects & staleness:** On reconnect, re-authenticate and re-subscribe; the server immediately emits a fresh `snapshot`. If a rider misses pings for longer than `RIDER_OFFLINE_SECONDS` (default 60s), `location_stale` is `true` and `eta_minutes` is returned as `null` rather than guessing.

### SSE Alternative (`GET /api/orders/:id/track`)
Send `Authorization: Bearer <JWT>`. Streams `text/event-stream` events: `snapshot`, `order_status`, `rider_location`, and `eta_update`, with `: ping` heartbeats every 15 seconds.

## Error Format

All HTTP errors use a consistent JSON envelope:
```json
{
  "error": {
    "code": "PAYMENT_REQUIRED",
    "message": "Payment must succeed before the restaurant can accept this order"
  }
}
```

## Tests & Simulator

```bash
# Run full integration suite + 100-rider x 300-order dispatch race test
npm test

# Run individually
npm run test:integration
npm run test:race

# Against a real PostgreSQL instance:
TEST_DATABASE_URL=postgres://tomato:tomato_dev_pass@localhost:5432/tomato_live npm test

# Load simulator (100 riders, 220 orders by default; requires running API + worker with EVAL_MODE=true)
SIM_BASE_URL=http://127.0.0.1:3000 npm run simulate
```

When `TEST_DATABASE_URL` is not set, automated tests spin up an embedded real PostgreSQL engine (`@electric-sql/pglite`) executing all migrations, `CHECK` constraints, partial unique indexes, and transactions alongside the real Redis server (`REDIS_URL`).
