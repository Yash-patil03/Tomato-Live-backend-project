# Tomato Live — System Architecture

## 1. High-Level Architecture

```mermaid
flowchart LR
    C["Customer / Restaurant / Rider Clients"] --> API["Express API Gateway (JWT Auth, Zod Validation, Rate Limiter)"]
    P["Mock Payment Provider"] -->|"POST /api/payments/webhook (HMAC-SHA256)"| API

    API -->|"Orders, Offers, Webhooks (ACID / Row Locks)"| PG["PostgreSQL / In-Memory Store"]
    API -->|"5s GPS Pings (GEOADD + ZSET last_seen)"| REDIS["Redis GEO & Queue / In-Memory Geo"]
    API -->|"Enqueue READY orderId"| REDIS
    API -->|"SSE /api/orders/:id/track"| SSE["Tracking Pub/Sub Service"]

    WORKER["Async Dispatch Worker (150ms poll + 30s Offer Expiry Sweeper)"] -->|"LPOP dispatch:queue"| REDIS
    WORKER -->|"GEOSEARCH nearest riders"| REDIS
    WORKER -->|"Create Offer / Expire & Re-enqueue"| PG
    WORKER -->|"Publish rider_assigned"| SSE

    API -->|"POST /api/support/ask"| AI["Grounded AI Support Agent (Tool Calls -> Real State)"]
    AI --> PG
    AI --> REDIS
```

---

## 2. Data Model

### Core Entities
- **Users (`users`)**: `id`, `email`, `name`, `role` (`customer | restaurant | rider | admin`), `password_hash`.
- **Restaurants (`restaurants`)**: `id`, `owner_user_id`, `name`, `lat`, `lng`.
- **Riders (`riders`)**: `id`, `user_id`, `capacity`, `active_orders_count`, `lat`, `lng`, `speed_kmh`, `last_seen_at`, `online`.
- **Orders (`orders`)**: `id`, `customer_id`, `restaurant_id`, `rider_id`, `batch_id`, `status` (`PLACED | ACCEPTED | READY | PICKED_UP | DELIVERED | CANCELLED`), `payment_status` (`PENDING | PAID | FAILED`), `items`, `subtotal`, `surge_multiplier`, `delivery_fee`, `total`, timestamps (`created_at`, `accepted_at`, `ready_at`, `assigned_at`, `picked_up_at`, `delivered_at`, `cancelled_at`).
- **Dispatch Offers (`dispatch_offers`)**: `offer_id`, `order_id`, `rider_id`, `status` (`PENDING | ACCEPTED | EXPIRED | REJECTED | CANCELLED`), `attempt`, `distance_km`, `is_batched`, `expires_at` (`created_at + 30s`).
- **Idempotency Keys (`idempotency_keys`)**: `(user_id, key)`, `request_hash` (SHA-256), `status_code`, `response_body`.
- **Webhook Events (`webhook_events`)**: `id` (primary key for exactly-once processing), `type`, `order_id`, `processed_at`.
- **Order Events (`order_events`)**: immutable audit trail of transitions, offer timeouts, and no-rider events (used by M7 AI Support).

### Redis Key Layout (when `REDIS_URL` is configured)
- `riders:geo` (GEO / ZSET): rider coordinates updated on every 5s ping via `GEOADD` and queried via `GEOSEARCH ... BYRADIUS ... ASC`.
- `riders:last_seen` (ZSET): epoch ms timestamp per `riderId`; riders with `now - last_seen > 60000ms` are pruned from `riders:geo` and marked offline.
- `dispatch:queue` (LIST): async FIFO queue of `READY` order IDs awaiting rider offer.
- `rl:<bucket>:<actor>` (ZSET): sliding-window rate limiter keys.

---

## 3. Critical Concurrency & Reliability Mechanisms

### A. Preventing Double Assignment & Capacity Overflow
1. **HTTP Request Decoupling**: Marking an order `READY` never assigns a rider inline. It only pushes `orderId` onto `dispatch:queue` and returns `200 OK`.
2. **Soft Reservation During Dispatch**: When counting candidate availability, the worker checks `active_orders_count + pending_offers_count < capacity` so 50 orders don't flood the same single rider simultaneously.
3. **Atomic Accept (`acceptOfferAtomically`)**:
   - In PostgreSQL mode: executes inside `BEGIN ... COMMIT` locking rows in deterministic order (`dispatch_offers` -> `orders` -> `riders` via `SELECT ... FOR UPDATE`) to eliminate deadlocks.
   - Verifies: `offer.status === 'PENDING'`, `offer.expires_at > now`, `order.status === 'READY' && order.rider_id === null`, `rider.active_orders_count < rider.capacity`.
   - Under 20 concurrent `accept` requests, strictly **1** succeeds (`200 OK`) and 19 fail deterministically (`409`).

### B. 30-Second Offer Timeout Handling
- Every offer carries `expires_at = now + 30_000ms`.
- If a rider accepts after `expires_at`, `acceptOfferAtomically` marks the offer `EXPIRED` and returns `409 OFFER_EXPIRED`.
- The background sweeper expires stale `PENDING` offers, records `dispatch_offer_expired` in `order_events`, excludes that rider for the current round, and re-enqueues `orderId` to offer to the next nearest available rider.

### C. Scaling High-Frequency Rider Location Writes (5s Pings)
- 100+ active riders pinging every 5s (~20–100+ RPS) write directly to **Redis GEO + in-memory state** (`O(log N)`), **avoiding synchronous PostgreSQL row updates on every GPS ping**.
- ETA recalculation & SSE fan-out only push to customers currently subscribed to that rider's active orders.

### D. Payment Webhook Security
- Captures the exact raw UTF-8 body in Express `verify` middleware before JSON parsing.
- Validates `X-Signature: t=<unix>,v1=<hex>` using `crypto.timingSafeEqual` over `HMAC-SHA256(WEBHOOK_SECRET, "<t>.<rawBody>")` and enforces a 300s timestamp replay window.
- Stores `event.id` in `webhook_events` inside the order transaction so duplicate deliveries return `200 { duplicate: true }` without re-applying transitions.

### E. Grounded AI Support (M7)
- `POST /api/support/ask` always executes 4 read-only inspection tools (`get_order_details`, `get_rider_tracking`, `get_dispatch_history`, `classify_delay_reason`) against live state.
- Classifies ops delay reasons deterministically (`PAYMENT_PENDING`, `KITCHEN_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `OFFER_TIMEOUT_REASSIGNING`, `RIDER_OFFLINE`, `IN_TRANSIT_SLOW`, `ON_TIME`, `CANCELLED`).
- Never hallucinates order status or ETA; optionally formats through Gemini/OpenAI with `temperature: 0` when an API key is provided, with a deterministic tool-output fallback when unconfigured.

---

## 4. Key Trade-Offs
- **SSE over WebSockets**: Server-Sent Events (`GET /api/orders/:id/track`) operate over standard HTTP/1.1 & HTTP/2, work seamlessly behind cloud reverse proxies (Render, Koyeb, Cloudflare) without sticky WebSocket upgrade issues, and support browser `EventSource` natively. Trade-off: unidirectional server-to-client, which fits read-only order tracking cleanly while rider GPS pings use `POST /api/riders/:id/location`.
- **Dual Storage Adapter (PostgreSQL+Redis with In-Memory Fallback)**: Ensures automated evaluations, local `vitest` runs, and 1-click single-instance deployments work reliably even without external Redis/PG provisioning, while scaling cleanly to multi-instance production when `DATABASE_URL` and `REDIS_URL` are supplied.
