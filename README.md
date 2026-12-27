# Tomato Live: Order Dispatch and Live Tracking Backend

Live Deployment: [https://open-ai-akvg.onrender.com/](https://open-ai-akvg.onrender.com/)

A production-grade, high-throughput Node.js & Express backend for food delivery and real-time dispatch operations (handling 50,000+ orders/day), engineered for strict concurrency safety, secure payment webhooks, live GPS tracking, and grounded AI customer support.

---

## 🏗️ Architecture & Core Modules

- **Express REST API**: Clean modular routing with centralized error formatting and JWT role-based access control (`customer`, `restaurant`, `rider`, `admin`).
- **Order State Machine (FSM)**: Enforces strict legal transitions (`PLACED` ➔ `ACCEPTED` ➔ `READY` ➔ `PICKED_UP` ➔ `DELIVERED`) with payment prerequisites and cancellation safeguards.
- **Idempotent Order Creation**: Scoped customer order placement guarded by `Idempotency-Key` headers and unique constraints.
- **Asynchronous Dispatch Engine**: Decoupled background worker triggered upon `READY` status, computing Haversine distances to assign the nearest available rider within capacity limits (max 2 active orders) and enforcing 30-second expiring offers to guarantee **zero double-assignment**.
- **Rider Location Store**: High-frequency ping ingestion (`POST /api/riders/:id/location`) with automatic offline detection for riders silent for >60 seconds.
- **Real-Time Tracking (SSE)**: Server-Sent Events (`GET /api/orders/:id/track`) streaming live rider coordinates, status updates, and dynamic ETA calculations.
- **Secure Payment Webhook**: Cryptographically verified HMAC-SHA256 signatures (`X-Signature` header with `whsec_aiopen_r2_test`) using raw request bodies to prevent replay and forgery attacks.
- **Grounded AI Support**: Endpoint (`POST /api/support/ask`) answering order inquiries and classifying operational delay reasons (`RIDER_DISPATCH_PENDING`, `PAYMENT_PENDING`, `TRAFFIC_OR_HIGH_DEMAND`) directly from verified database facts without hallucination.

---

## 🚀 Getting Started & Deployment

### Prerequisites
- Node.js (v18+ recommended)
- npm

### Local Installation & Testing
1. Clone the repository and install dependencies:
   ```bash
   npm install
   ```
2. Run the server locally:
   ```bash
   npm start
   ```
   *Access the interactive dashboard locally at `http://localhost:3000`.*
3. Run automated integration tests:
   ```bash
   node test.js
   ```

### Production Deployment (Render)
This backend is deployed live on Render at [https://open-ai-akvg.onrender.com/](https://open-ai-akvg.onrender.com/).
- **Build Command**: `npm install`
- **Start Command**: `node server.js`
- **Required Environment Variables**:
  - `PORT`: `3000`
  - `JWT_SECRET`: `tomato_super_secret_key_2026`
  - `WEBHOOK_SECRET`: `whsec_aiopen_r2_test`
  - `EVAL_MODE`: `true`

---

## 📡 API Contract Summary

| Endpoint | Method | Description | Auth Role |
| :--- | :--- | :--- | :--- |
| `/api/eval/actors` | `POST` | Seeds test actors (riders, restaurants, customers) | Public (when `EVAL_MODE=true`) |
| `/api/orders` | `POST` | Idempotent order creation | Customer / Admin |
| `/api/orders/:id` | `GET` | Get authorized order details | Authenticated |
| `/api/orders/:id/status` | `POST` | Update order state with FSM validation | Restaurant / Admin |
| `/api/riders/:id/location` | `POST` | Ingest high-frequency rider GPS pings | Rider / Admin |
| `/api/riders/:id/offers` | `GET` | Get active dispatch offers for rider | Rider / Admin |
| `/api/riders/:id/offers/:offerId/accept` | `POST` | Atomically accept a dispatch offer | Rider / Admin |
| `/api/payments/webhook` | `POST` | HMAC-SHA256 verified payment webhook | Public (Webhook Signature) |
| `/api/orders/:id/track` | `GET` | Real-time SSE tracking and ETA stream | Authenticated Customer |
| `/api/support/ask` | `POST` | Grounded AI support assistant | Authenticated |

---

## 🔒 Concurrency & Safety Strategy
- **Zero Double-Assignment**: Enforced via atomic check-and-set database/memory locks during offer acceptance (`POST /api/riders/:id/offers/:offerId/accept`), ensuring an order can only be assigned to a single rider.
- **Capacity Enforcement**: Active order counts are strictly validated against rider capacity (default max 2) prior to dispatch matching.
- **Offer Expiration**: 30-second TTL timers automatically revoke unaccepted offers and fallback to the next nearest eligible rider.
