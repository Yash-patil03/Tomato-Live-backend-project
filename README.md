# Tomato Live — Order Dispatch & Live Tracking Backend

High-concurrency food delivery dispatch, 5-second rider GPS ingestion, signed payment webhooks, real-time SSE tracking with live ETA, and grounded tool-calling AI support.

---

## Feature Status

| Area | Requirement | Status | Implementation |
| --- | --- | --- | --- |
| **M1** | Auth, RBAC (`customer`, `restaurant`, `rider`, `admin`), validation, consistent errors, `/docs` | Complete | [src/middleware/auth.ts](src/middleware/auth.ts), [src/utils/errors.ts](src/utils/errors.ts), [src/docs/openapi.ts](src/docs/openapi.ts) |
| **M2** | Legal state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + cancel rules) & idempotent `POST /api/orders` | Complete | [src/services/orderService.ts](src/services/orderService.ts) |
| **M3** | High-frequency rider pings (`GEOADD` / spatial store) + 60s silent offline detection | Complete | [src/store/dataStore.ts](src/store/dataStore.ts), [src/routes/riderRoutes.ts](src/routes/riderRoutes.ts) |
| **M4** | Async dispatch worker (queue-driven), nearest rider radius search, 30s offer timeout & failover, atomic single-assignment & capacity lock | Complete | [src/services/dispatchWorker.ts](src/services/dispatchWorker.ts), [src/store/dataStore.ts](src/store/dataStore.ts) |
| **M5** | Real-time SSE tracking (`GET /api/orders/:id/track`) with live rider location & dynamic ETA | Complete | [src/services/trackingService.ts](src/services/trackingService.ts) |
| **M6** | Signed payment webhook (`X-Signature` HMAC-SHA256), replay protection, idempotency, accept-only-after-payment | Complete | [src/services/paymentService.ts](src/services/paymentService.ts), [src/utils/crypto.ts](src/utils/crypto.ts) |
| **M7** | Grounded AI Support (`POST /api/support/ask`) with tool calls (`get_order_details`, `get_rider_tracking`, `get_dispatch_history`, `classify_delay_reason`) | Complete | [src/services/supportService.ts](src/services/supportService.ts) |
| **G1** | Dispatch race & integration test suite (`vitest`) | Complete | [tests/api.test.ts](tests/api.test.ts) |
| **G2** | 100-rider / 200+-order simulator script | Complete | [scripts/simulator.ts](scripts/simulator.ts) |
| **Bonus** | 2-order route batching, surge-aware pricing/assignment, sliding-window rate limiting | Complete | [src/services/dispatchWorker.ts](src/services/dispatchWorker.ts), [src/middleware/rateLimit.ts](src/middleware/rateLimit.ts) |

---

## Quick Setup (Local)

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env

# 3. Run development server
npm run dev

# 4. Run full integration + dispatch race tests
npm test

# 5. Run 100-rider, 200-order simulator
npm run simulate
```

OpenAPI interactive docs: `http://localhost:3000/docs`
System design, Mermaid diagram, data model, and trade-offs: [ARCHITECTURE.md](ARCHITECTURE.md)

### Render Deployment

Configured via [render.yaml](render.yaml) (`healthCheckPath: /health`, `ENABLE_EVAL_HOOKS=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`).
Opening the live Render URL in an incognito window verifies:
- `GET /` — service status JSON with links to `/docs`, `/openapi.json`, and `/health`
- `GET /health` — uptime and store readiness check
- `GET /docs` — interactive Swagger UI

---

## Environment Variables (`.env.example`)

See [.env.example](.env.example):
- `PORT` (default `3000`)
- `JWT_SECRET` (set strong secret in production)
- `WEBHOOK_SECRET` (set to `whsec_aiopen_r2_test` for evaluation tests)
- `ENABLE_EVAL_HOOKS` (`true` to enable `POST /api/eval/actors`)
- `DATABASE_URL` (optional PostgreSQL URL — auto-migrates schema on boot)
- `REDIS_URL` (optional Redis URL — enables Redis GEO, ZSET offline tracking, queue & rate limits)
- `GEMINI_API_KEY` / `OPENAI_API_KEY` (optional — uses deterministic grounded tool-calling orchestrator when unset)

---

## Seeded Test Logins

All demo accounts share password: `Password123!`

| Role | Email | Notes |
| --- | --- | --- |
| `admin` | `admin@tomato.live` | Full administrative access |
| `customer` | `customer@tomato.live` | Can place/cancel/track orders & ask support |
| `restaurant` | `restaurant@tomato.live` | Owns `rest_demo_1` |
| `rider` | `rider@tomato.live` | Linked to `rider_demo_1` (capacity `2`) |

Or generate bulk actors dynamically when `ENABLE_EVAL_HOOKS=true`:
```bash
POST /api/eval/actors
```

---

## Realtime Tracking Contract (SSE)

Connect via `GET /api/orders/:id/track` with `Authorization: Bearer <token>` header or `?token=<jwt>` query parameter (for browser `EventSource`).

Emitted SSE events:
- `snapshot`: initial order state, rider location, distance, and ETA
- `rider_assigned`: emitted immediately when a rider accepts an offer
- `status_changed`: emitted on `ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`
- `location_updated`: emitted on each `POST /api/riders/:id/location` ping with recalculated `eta_seconds` and `eta_minutes`

---

## AI Usage Log

- **Tools used**: Antigravity coding assistant for initial project scaffolding, TypeScript route/service boilerplate, test harness generation, and documentation drafting.
- **Human verification & design decisions**: Reviewed and verified all concurrency locking (`acceptOfferAtomically`, PostgreSQL `FOR UPDATE` + deterministic lock ordering), HMAC raw-body verification (`express.json` `verify` hook), 30s offer timeout & 60s offline pruning logic, and ran `npm test` + `npm run simulate` locally to confirm zero double assignments and zero capacity violations.

---

## Walkthrough Quick Reference

1. **How double assignment is prevented**:
   - Dispatch runs asynchronously in a background queue (`dispatchWorker`), never inside the `POST /api/orders/:id/status` HTTP request.
   - `createOfferAtomically` ensures at most one active `PENDING` offer per order and checks `activeOrdersCount + pendingOffers < capacity`.
   - `acceptOfferAtomically` executes inside an exclusive lock / PostgreSQL `BEGIN ... SELECT ... FOR UPDATE ... COMMIT` (locking `dispatch_offers` → `orders` → `riders` in deterministic order) verifying `order.riderId === null` and `rider.activeOrdersCount < rider.capacity`.
2. **What happens when a rider accepts after the 30s timeout**:
   - `acceptOfferAtomically` checks `expiresAt <= now`, marks the offer `EXPIRED`, and returns `409 OFFER_EXPIRED`.
   - The background sweeper expires timed-out offers, logs `dispatch_offer_expired`, excludes that rider for the round, and re-enqueues the order for the next nearest available rider.
3. **How high-frequency location writes scale**:
   - 5-second GPS pings write directly to Redis `GEOADD` + `ZADD riders:last_seen` (and in-memory spatial state) in `O(log N)` without hitting PostgreSQL on every ping.
   - Riders silent for `> 60s` are pruned from the active GEO set; SSE ETA updates are pushed only to customers currently tracking that rider's active orders.
