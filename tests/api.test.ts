import http from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { dispatchWorker } from '../src/services/dispatchWorker';
import { store } from '../src/store/dataStore';
import { signWebhookPayload } from '../src/utils/crypto';

const app = createApp();

async function createTestActors(opts?: { riders?: number; restaurants?: number; customers?: number; riderCapacity?: number }) {
  const res = await request(app)
    .post('/api/eval/actors')
    .send({
      riders: opts?.riders ?? 2,
      restaurants: opts?.restaurants ?? 1,
      customers: opts?.customers ?? 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: opts?.riderCapacity ?? 2,
    });
  expect(res.status).toBe(201);
  return res.body as {
    riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }>;
    restaurants: Array<{ id: string; token: string; lat: number; lng: number }>;
    customers: Array<{ id: string; token: string }>;
  };
}

async function placeAndPayOrder(customerToken: string, restaurantId: string, idemKey: string) {
  const createRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', idemKey)
    .send({
      restaurant_id: restaurantId,
      items: [{ name: 'Masala Dosa', quantity: 2, price: 120 }],
      delivery_location: { lat: 12.981, lng: 77.604 },
    });
  expect(createRes.status).toBe(201);

  const payload = {
    id: `evt_${idemKey}`,
    type: 'payment.succeeded',
    data: { order_id: createRes.body.id, amount: createRes.body.total },
  };
  const raw = JSON.stringify(payload);
  const sig = signWebhookPayload(env.webhookSecret, Math.floor(Date.now() / 1000), raw);

  const whRes = await request(app)
    .post('/api/payments/webhook')
    .set('X-Signature', sig)
    .set('Content-Type', 'application/json')
    .send(raw);
  expect(whRes.status).toBe(200);
  expect(whRes.body.status).toBe('ACCEPTED');
  return createRes.body as { id: string; status: string; total: number };
}

describe('Tomato Live Backend Integration & Dispatch Race Suite', () => {
  beforeAll(async () => {
    await store.init();
  });

  beforeEach(async () => {
    dispatchWorker.stop();
    dispatchWorker.clearExclusions();
    store.resetInMemory();
    await store.seedDefaultUsers();
  });

  afterAll(async () => {
    dispatchWorker.stop();
    await store.close();
  });

  it('M1: Auth, RBAC, validation, consistent error format, and /docs', async () => {
    const rootRes = await request(app).get('/');
    expect(rootRes.status).toBe(200);
    expect(rootRes.body).toMatchObject({
      status: 'running',
      docs: '/docs',
      openapi: '/openapi.json',
      health: '/health',
    });

    const healthRes = await request(app).get('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.status).toBe('ok');

    const docsRes = await request(app).get('/openapi.json');
    expect(docsRes.status).toBe(200);
    expect(docsRes.body.openapi).toBe('3.0.3');

    const uiDocs = await request(app).get('/docs/');
    expect(uiDocs.status).toBe(200);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'customer@tomato.live', password: 'Password123!' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.token).toBeTruthy();

    // Unauthenticated call returns consistent error format
    const unauthRes = await request(app).post('/api/orders').send({});
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.body.error).toMatchObject({
      code: 'UNAUTHORIZED',
      message: expect.any(String),
      request_id: expect.any(String),
    });

    // Validation error returns 400 consistent error format
    const badBody = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${loginRes.body.token}`)
      .set('Idempotency-Key', 'bad-1')
      .send({ restaurant_id: 'rest_demo_1', items: [] });
    expect(badBody.status).toBe(400);
    expect(badBody.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('M2: Idempotent order creation & strict state machine transitions', async () => {
    const actors = await createTestActors({ riders: 1, restaurants: 1, customers: 1 });
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    // Missing Idempotency-Key rejected
    const missingKey = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Idli', quantity: 1, price: 60 }],
        delivery_location: { lat: 12.975, lng: 77.599 },
      });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('MISSING_IDEMPOTENCY_KEY');

    // Same Idempotency-Key + same body returns exact same order
    const first = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', 'idem-order-1')
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Idli', quantity: 1, price: 60 }],
        delivery_location: { lat: 12.975, lng: 77.599 },
      });
    const second = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', 'idem-order-1')
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Idli', quantity: 1, price: 60 }],
        delivery_location: { lat: 12.975, lng: 77.599 },
      });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);

    // Same Idempotency-Key + DIFFERENT body -> 409 conflict
    const conflict = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', 'idem-order-1')
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Biryani', quantity: 2, price: 250 }],
        delivery_location: { lat: 12.975, lng: 77.599 },
      });
    expect(conflict.status).toBe(409);

    // Illegal transition PLACED -> DELIVERED rejected
    const illegal = await request(app)
      .post(`/api/orders/${first.body.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'DELIVERED' });
    expect(illegal.status).toBe(409);
    expect(illegal.body.error.code).toBe('ILLEGAL_STATE_TRANSITION');

    // Cannot accept before payment succeeds (M6)
    const unpaidAccept = await request(app)
      .post(`/api/orders/${first.body.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);
    expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');

    // Customer can cancel in PLACED state
    const cancelRes = await request(app)
      .post(`/api/orders/${first.body.id}/status`)
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ status: 'CANCELLED', reason: 'Changed mind' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.status).toBe('CANCELLED');
  });

  it('M6: Payment webhook rejects forged & replayed timestamps and processes idempotently', async () => {
    const actors = await createTestActors();
    const cust = actors.customers[0];
    const rest = actors.restaurants[0];

    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cust.token}`)
      .set('Idempotency-Key', 'pay-order-1')
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Biryani', quantity: 1, price: 300 }],
        delivery_location: { lat: 12.975, lng: 77.599 },
      });
    expect(createRes.status).toBe(201);

    const payload = {
      id: 'evt_pay_100',
      type: 'payment.succeeded',
      data: { order_id: createRes.body.id, amount: createRes.body.total },
    };
    const raw = JSON.stringify(payload);

    // Forged signature rejected
    const forged = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'a'.repeat(64)}`)
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(forged.status).toBe(401);

    // Stale replay timestamp (> 300s ago) rejected
    const staleTs = Math.floor(Date.now() / 1000) - 600;
    const staleSig = signWebhookPayload(env.webhookSecret, staleTs, raw);
    const replayedTs = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', staleSig)
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(replayedTs.status).toBe(401);

    // Valid signature accepted and transitions PLACED -> ACCEPTED
    const validSig = signWebhookPayload(env.webhookSecret, Math.floor(Date.now() / 1000), raw);
    const ok1 = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', validSig)
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(ok1.status).toBe(200);
    expect(ok1.body.duplicate).toBe(false);
    expect(ok1.body.status).toBe('ACCEPTED');

    // Duplicate event.id handled idempotently
    const ok2 = await request(app)
      .post('/api/payments/webhook')
      .set('X-Signature', validSig)
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(ok2.status).toBe(200);
    expect(ok2.body.duplicate).toBe(true);
  });

  it('M3 & M4: Silent riders (>60s) go offline; expired offers move to next nearest rider', async () => {
    const actors = await createTestActors({ riders: 2, restaurants: 1, customers: 1, riderCapacity: 2 });
    const [r1, r2] = actors.riders;
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    // Place r1 right next to restaurant, r2 slightly further
    await request(app)
      .post(`/api/riders/${r1.id}/location`)
      .set('Authorization', `Bearer ${r1.token}`)
      .send({ lat: rest.lat + 0.0005, lng: rest.lng + 0.0005 });
    await request(app)
      .post(`/api/riders/${r2.id}/location`)
      .set('Authorization', `Bearer ${r2.token}`)
      .send({ lat: rest.lat + 0.005, lng: rest.lng + 0.005 });

    const order = await placeAndPayOrder(cust.token, rest.id, 'timeout-test-1');

    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });

    // Run one worker tick -> r1 (nearest) gets the offer
    await dispatchWorker.tick();

    const r1Offers = await request(app)
      .get(`/api/riders/${r1.id}/offers`)
      .set('Authorization', `Bearer ${r1.token}`);
    expect(r1Offers.body.offers).toHaveLength(1);
    const expiredOfferId = r1Offers.body.offers[0].offer_id;

    // Simulate 31 seconds passing -> offer expires and r1 cannot accept after timeout!
    const futureMs = Date.now() + 31_000;
    // Keep r2 fresh at futureMs, while r1 goes silent (>60s later test too)
    store.riders.get(r2.id)!.lastSeenAt = futureMs;
    store.riders.get(r1.id)!.lastSeenAt = futureMs - 5_000;

    await dispatchWorker.tick(futureMs);

    // Accepting expired offer fails
    const lateAccept = await request(app)
      .post(`/api/riders/${r1.id}/offers/${expiredOfferId}/accept`)
      .set('Authorization', `Bearer ${r1.token}`);
    expect(lateAccept.status).toBe(409);
    expect(lateAccept.body.error.code).toBe('OFFER_EXPIRED');

    // Offer moved to r2!
    const r2Offers = await request(app)
      .get(`/api/riders/${r2.id}/offers`)
      .set('Authorization', `Bearer ${r2.token}`);
    expect(r2Offers.body.offers).toHaveLength(1);
    expect(r2Offers.body.offers[0].order_id).toBe(order.id);

    // Test 60s silent offline detection: make r2 silent for 65s
    await store.pruneOfflineRiders(futureMs + 65_000);
    expect(store.riders.get(r2.id)!.online).toBe(false);
  });

  it('G1 Dispatch Race: 20 concurrent accepts on same offer -> exactly 1 succeeds; capacity never exceeded', async () => {
    const actors = await createTestActors({ riders: 1, restaurants: 1, customers: 1, riderCapacity: 1 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: rest.lat, lng: rest.lng });

    const order1 = await placeAndPayOrder(cust.token, rest.id, 'race-ord-1');
    await request(app)
      .post(`/api/orders/${order1.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });

    await dispatchWorker.tick();
    const offersRes = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    const offerId = offersRes.body.offers[0].offer_id;

    // 20 simultaneous accept calls
    const results = await Promise.all(
      Array.from({ length: 20 }).map(() =>
        request(app)
          .post(`/api/riders/${rider.id}/offers/${offerId}/accept`)
          .set('Authorization', `Bearer ${rider.token}`)
      )
    );

    const successes = results.filter((r) => r.status === 200);
    const failures = results.filter((r) => r.status === 409);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(19);
    expect(store.riders.get(rider.id)!.activeOrdersCount).toBe(1);
  });

  it('M5 & M7: Live SSE tracking updates ETA + AI Support uses grounded tools & classifies delays', async () => {
    const actors = await createTestActors({ riders: 1, restaurants: 1, customers: 1, riderCapacity: 2 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: rest.lat + 0.02, lng: rest.lng + 0.02 });

    const order = await placeAndPayOrder(cust.token, rest.id, 'track-sup-1');
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    await dispatchWorker.tick();

    const offers = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${offers.body.offers[0].offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);

    // Spin up ephemeral HTTP server to verify real SSE stream
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };

    const receivedChunks: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${addr.port}/api/orders/${order.id}/track?token=${cust.token}`,
        (res) => {
          expect(res.statusCode).toBe(200);
          expect(res.headers['content-type']).toContain('text/event-stream');

          res.on('data', async (chunk) => {
            receivedChunks.push(chunk.toString('utf8'));
            const combined = receivedChunks.join('');
            if (combined.includes('event: snapshot') && !combined.includes('event: location_updated')) {
              // Trigger rider location update while SSE stream is open
              await request(app)
                .post(`/api/riders/${rider.id}/location`)
                .set('Authorization', `Bearer ${rider.token}`)
                .send({ lat: rest.lat + 0.005, lng: rest.lng + 0.005 });
            }
            if (combined.includes('event: location_updated')) {
              req.destroy();
              resolve();
            }
          });
        }
      );
      req.on('error', reject);
      setTimeout(() => reject(new Error('SSE timeout')), 4000);
    });
    server.close();

    const sseText = receivedChunks.join('');
    expect(sseText).toContain('event: snapshot');
    expect(sseText).toContain('event: location_updated');
    expect(sseText).toContain('"eta_seconds"');

    // M7: AI Support grounded tool-calling
    const askWhere = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: order.id, question: 'Where is my order?' });
    expect(askWhere.status).toBe(200);
    expect(askWhere.body.grounded).toBe(true);
    expect(askWhere.body.answer).toContain('READY');
    expect(askWhere.body.tool_calls.map((t: { tool: string }) => t.tool)).toEqual([
      'get_order_details',
      'get_rider_tracking',
      'get_dispatch_history',
      'classify_delay_reason',
    ]);

    // Make rider offline (>60s) and verify AI Support classifies RIDER_OFFLINE accurately
    store.riders.get(rider.id)!.lastSeenAt = Date.now() - 120_000;
    const askLate = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ order_id: order.id, question: 'Why is it late?' });
    expect(askLate.status).toBe(200);
    expect(askLate.body.delay_classification.code).toBe('RIDER_OFFLINE');
  });

  it('Bonus: Route batching (2 orders on 1 route), surge pricing, and rate limiting', async () => {
    const actors = await createTestActors({ riders: 1, restaurants: 1, customers: 2, riderCapacity: 2 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const [c1, c2] = actors.customers;

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: rest.lat, lng: rest.lng });

    // Order 1
    const o1 = await placeAndPayOrder(c1.token, rest.id, 'batch-1');
    await request(app)
      .post(`/api/orders/${o1.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    await dispatchWorker.tick();

    const off1 = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${off1.body.offers[0].offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);

    // Order 2 in same direction -> batched onto same rider!
    const o2 = await placeAndPayOrder(c2.token, rest.id, 'batch-2');
    await request(app)
      .post(`/api/orders/${o2.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    await dispatchWorker.tick();

    const off2 = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(off2.body.offers).toHaveLength(1);
    expect(off2.body.offers[0].is_batched).toBe(true);

    const accept2 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${off2.body.offers[0].offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(accept2.status).toBe(200);
    expect(accept2.body.order.batch_id).toBeTruthy();

    // Surge pricing increases when demand exceeds available slots
    const surgeOrder = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${c1.token}`)
      .set('Idempotency-Key', 'surge-check-1')
      .send({
        restaurant_id: rest.id,
        items: [{ name: 'Thali', quantity: 1, price: 200 }],
        delivery_location: { lat: 12.981, lng: 77.604 },
      });
    expect(surgeOrder.body.surge_multiplier).toBeGreaterThan(1.0);

    // Rate limiting returns 429 RATE_LIMIT_EXCEEDED after bucket threshold
    let rateLimitedResponse: request.Response | null = null;
    for (let i = 0; i < 32; i++) {
      const res = await request(app).post('/api/auth/register').send({
        email: `rl_${i}@tomato.live`,
        password: 'Password123!',
        name: 'Rate Limit User',
        role: 'customer',
      });
      if (res.status === 429) {
        rateLimitedResponse = res;
        break;
      }
    }
    expect(rateLimitedResponse).not.toBeNull();
    expect(rateLimitedResponse!.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(rateLimitedResponse!.headers['x-ratelimit-limit']).toBe('30');
  });

  it('M2 & M4: Full delivery lifecycle frees rider capacity and blocks post-pickup cancellation', async () => {
    const actors = await createTestActors({ riders: 1, restaurants: 1, customers: 1, riderCapacity: 1 });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: rest.lat, lng: rest.lng });

    // Place and dispatch Order 1
    const o1 = await placeAndPayOrder(cust.token, rest.id, 'lifecycle-1');
    await request(app)
      .post(`/api/orders/${o1.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    await dispatchWorker.tick();

    const off1 = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(off1.body.offers).toHaveLength(1);

    const acc1 = await request(app)
      .post(`/api/riders/${rider.id}/offers/${off1.body.offers[0].offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(acc1.status).toBe(200);
    expect(store.riders.get(rider.id)!.activeOrdersCount).toBe(1);

    // Order 2 becomes READY while single rider is at max capacity (1/1) -> must NOT exceed capacity
    const o2 = await placeAndPayOrder(cust.token, rest.id, 'lifecycle-2');
    await request(app)
      .post(`/api/orders/${o2.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'READY' });
    await dispatchWorker.tick();

    const offersWhileFull = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(offersWhileFull.body.offers).toHaveLength(0);

    // Rider picks up Order 1 -> customer cannot cancel after PICKED_UP
    const pickupRes = await request(app)
      .post(`/api/orders/${o1.id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'PICKED_UP' });
    expect(pickupRes.status).toBe(200);

    const postPickupCancel = await request(app)
      .post(`/api/orders/${o1.id}/status`)
      .set('Authorization', `Bearer ${cust.token}`)
      .send({ status: 'CANCELLED' });
    expect(postPickupCancel.status).toBe(409);
    expect(postPickupCancel.body.error.code).toBe('ILLEGAL_STATE_TRANSITION');

    // Rider delivers Order 1 -> capacity freed (activeOrdersCount === 0), DELIVERED cannot cancel
    const deliverRes = await request(app)
      .post(`/api/orders/${o1.id}/status`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ status: 'DELIVERED' });
    expect(deliverRes.status).toBe(200);
    expect(store.riders.get(rider.id)!.activeOrdersCount).toBe(0);

    const postDeliverCancel = await request(app)
      .post(`/api/orders/${o1.id}/status`)
      .set('Authorization', `Bearer ${rest.token}`)
      .send({ status: 'CANCELLED' });
    expect(postDeliverCancel.status).toBe(409);
    expect(postDeliverCancel.body.error.code).toBe('ILLEGAL_STATE_TRANSITION');

    // Now freed rider gets Order 2 on next dispatch tick
    await store.enqueueDispatch(o2.id);
    await dispatchWorker.tick();
    const offersAfterDelivery = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(offersAfterDelivery.body.offers).toHaveLength(1);
    expect(offersAfterDelivery.body.offers[0].order_id).toBe(o2.id);
  });
});
