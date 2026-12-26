/**
 * G2 Simulator: Spawns 100 moving riders and creates 200+ (default 200, configurable via ORDERS_COUNT)
 * orders against either BASE_URL (live deployment) or an embedded local server.
 *
 * Usage:
 *   npm run simulate
 *   BASE_URL=https://your-live-url.onrender.com ORDERS_COUNT=300 npm run simulate
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { createApp } from '../src/app';
import { env } from '../src/config/env';
import { dispatchWorker } from '../src/services/dispatchWorker';
import { store } from '../src/store/dataStore';
import { signWebhookPayload } from '../src/utils/crypto';

function readCliNumber(flag: string): number | undefined {
  const arg = process.argv.find((a) => a.startsWith(`--${flag}=`));
  if (!arg) return undefined;
  const val = Number(arg.split('=')[1]);
  return Number.isFinite(val) && val > 0 ? val : undefined;
}

const ORDERS_COUNT = readCliNumber('orders') ?? Number(process.env.ORDERS_COUNT || 200);
const RIDERS_COUNT = readCliNumber('riders') ?? Number(process.env.RIDERS_COUNT || 100);
const RESTAURANTS_COUNT = Number(process.env.RESTAURANTS_COUNT || 10);
const CUSTOMERS_COUNT = Number(process.env.CUSTOMERS_COUNT || 40);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY || 2);
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiJson<T>(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {}
): Promise<{ status: number; data: T }> {
  const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${baseUrl}${path}`, {
        method: opts.method || 'GET',
        headers: {
          Connection: 'close',
          ...(rawBody ? { 'Content-Type': 'application/json' } : {}),
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.headers || {}),
        },
        body: rawBody,
      });
      const data = (await res.json()) as T;
      return { status: res.status, data };
    } catch (err) {
      lastErr = err;
      await sleep(25 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function runInBatches<T>(
  items: T[],
  batchSize: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    await Promise.all(items.slice(i, i + batchSize).map(worker));
  }
}

async function run() {
  let localServer: http.Server | null = null;
  let baseUrl = process.env.BASE_URL?.replace(/\/$/, '') || '';

  if (!baseUrl) {
    await store.init();
    dispatchWorker.start();
    const app = createApp();
    localServer = http.createServer(app);
    await new Promise<void>((resolve) => {
      localServer!.listen(0, '127.0.0.1', () => {
        const addr = localServer!.address();
        const port = typeof addr === 'object' && addr ? addr.port : 3000;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  }

  console.log(`[Simulator] Target: ${baseUrl}`);
  console.log(
    `[Simulator] Spawning ${RIDERS_COUNT} riders (cap=${RIDER_CAPACITY}), ${RESTAURANTS_COUNT} restaurants, ${CUSTOMERS_COUNT} customers, ${ORDERS_COUNT} orders`
  );

  const startedAt = Date.now();
  const center = { lat: 12.9716, lng: 77.5946 };

  const actorsRes = await apiJson<{
    riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }>;
    restaurants: Array<{ id: string; token: string; lat: number; lng: number }>;
    customers: Array<{ id: string; token: string }>;
  }>(baseUrl, '/api/eval/actors', {
    method: 'POST',
    body: {
      riders: RIDERS_COUNT,
      restaurants: RESTAURANTS_COUNT,
      customers: CUSTOMERS_COUNT,
      near: center,
      rider_capacity: RIDER_CAPACITY,
    },
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to create eval actors: ${JSON.stringify(actorsRes.data)}`);
  }

  const { riders, restaurants, customers } = actorsRes.data;

  // Send initial location pings for all 100 riders
  await Promise.all(
    riders.map((r) =>
      apiJson(baseUrl, `/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: {
          lat: r.lat ?? center.lat + (Math.random() - 0.5) * 0.02,
          lng: r.lng ?? center.lng + (Math.random() - 0.5) * 0.02,
          speed_kmh: 30,
        },
      })
    )
  );

  interface SimOrder {
    id: string;
    total: number;
    customerToken: string;
    restaurantToken: string;
    riderId?: string;
    riderToken?: string;
    status: string;
  }

  const simOrders: SimOrder[] = [];

  // Create, pay, and mark READY in concurrent batches of 25
  for (let offset = 0; offset < ORDERS_COUNT; offset += 25) {
    const batchSize = Math.min(25, ORDERS_COUNT - offset);
    const createdBatch = await Promise.all(
      Array.from({ length: batchSize }).map(async (_, idx) => {
        const orderIndex = offset + idx;
        const customer = customers[orderIndex % customers.length];
        const restaurant = restaurants[orderIndex % restaurants.length];

        const createRes = await apiJson<{ id: string; total: number; status: string }>(
          baseUrl,
          '/api/orders',
          {
            method: 'POST',
            token: customer.token,
            headers: { 'Idempotency-Key': `sim-${startedAt}-${orderIndex}` },
            body: {
              restaurant_id: restaurant.id,
              items: [{ name: 'Paneer Tikka Bowl', quantity: 1, price: 240 }],
              delivery_location: {
                lat: center.lat + (Math.random() - 0.5) * 0.03,
                lng: center.lng + (Math.random() - 0.5) * 0.03,
              },
            },
          }
        );

        if (createRes.status !== 201) {
          throw new Error(`Order create failed (${createRes.status}): ${JSON.stringify(createRes.data)}`);
        }

        const whPayload = {
          id: `evt_sim_${startedAt}_${orderIndex}`,
          type: 'payment.succeeded',
          data: { order_id: createRes.data.id, amount: createRes.data.total },
        };
        const rawWh = JSON.stringify(whPayload);
        const sig = signWebhookPayload(WEBHOOK_SECRET, Math.floor(Date.now() / 1000), rawWh);
        const whRes = await apiJson(baseUrl, '/api/payments/webhook', {
          method: 'POST',
          headers: { 'X-Signature': sig },
          body: whPayload,
        });
        if (whRes.status !== 200) {
          throw new Error(`Webhook failed: ${JSON.stringify(whRes.data)}`);
        }

        const readyRes = await apiJson<{ status: string }>(
          baseUrl,
          `/api/orders/${createRes.data.id}/status`,
          {
            method: 'POST',
            token: restaurant.token,
            body: { status: 'READY' },
          }
        );
        if (readyRes.status !== 200) {
          throw new Error(`READY transition failed: ${JSON.stringify(readyRes.data)}`);
        }

        return {
          id: createRes.data.id,
          total: createRes.data.total,
          customerToken: customer.token,
          restaurantToken: restaurant.token,
          status: readyRes.data.status,
        } as SimOrder;
      })
    );
    simOrders.push(...createdBatch);
  }

  console.log(`[Simulator] ${simOrders.length} orders placed, paid, and marked READY.`);

  const riderById = new Map(riders.map((r) => [r.id, r]));
  const orderById = new Map(simOrders.map((o) => [o.id, o]));
  const riderAssignedOrders = new Map<string, Set<string>>();
  const orderAssignedRiders = new Map<string, Set<string>>();

  let deliveredCount = 0;
  let round = 0;

  while (deliveredCount < ORDERS_COUNT && round < 40) {
    round += 1;

    // 1) Move all riders slightly and ping location
    await runInBatches(riders, 25, async (r) => {
      r.lat = (r.lat ?? center.lat) + (Math.random() - 0.5) * 0.002;
      r.lng = (r.lng ?? center.lng) + (Math.random() - 0.5) * 0.002;
      await apiJson(baseUrl, `/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: { lat: r.lat, lng: r.lng, speed_kmh: 30 },
      });
    });

    // 2) Poll offers for all riders and accept concurrently
    await runInBatches(riders, 25, async (r) => {
      const offersRes = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        baseUrl,
        `/api/riders/${r.id}/offers`,
        { token: r.token }
      );
      for (const off of offersRes.data.offers || []) {
        const accRes = await apiJson<{ accepted?: boolean }>(
          baseUrl,
          `/api/riders/${r.id}/offers/${off.offer_id}/accept`,
          { method: 'POST', token: r.token }
        );
        if (accRes.status === 200 && accRes.data.accepted) {
          const ord = orderById.get(off.order_id);
          if (ord) {
            ord.riderId = r.id;
            ord.riderToken = r.token;
          }
          const rSet = riderAssignedOrders.get(r.id) || new Set<string>();
          rSet.add(off.order_id);
          riderAssignedOrders.set(r.id, rSet);

          const oSet = orderAssignedRiders.get(off.order_id) || new Set<string>();
          oSet.add(r.id);
          orderAssignedRiders.set(off.order_id, oSet);
        }
      }
    });

    // 3) Advance assigned READY -> PICKED_UP -> DELIVERED
    const readyAssigned = simOrders.filter((o) => o.status === 'READY' && o.riderToken);
    await runInBatches(readyAssigned, 25, async (o) => {
      const res = await apiJson<{ status: string }>(baseUrl, `/api/orders/${o.id}/status`, {
        method: 'POST',
        token: o.riderToken,
        body: { status: 'PICKED_UP' },
      });
      if (res.status === 200) o.status = 'PICKED_UP';
    });

    const pickedUp = simOrders.filter((o) => o.status === 'PICKED_UP' && o.riderToken);
    await runInBatches(pickedUp, 25, async (o) => {
      const res = await apiJson<{ status: string }>(baseUrl, `/api/orders/${o.id}/status`, {
        method: 'POST',
        token: o.riderToken,
        body: { status: 'DELIVERED' },
      });
      if (res.status === 200) {
        o.status = 'DELIVERED';
        deliveredCount += 1;
        if (o.riderId) {
          riderAssignedOrders.get(o.riderId)?.delete(o.id);
        }
      }
    });

    await sleep(180);
  }

  const metricsRes = await apiJson<{
    total_orders: number;
    online_riders: number;
    capacity_violations: number;
    surge_multiplier: number;
  }>(baseUrl, '/api/eval/metrics');

  const doubleAssignments = Array.from(orderAssignedRiders.values()).filter(
    (s) => s.size > 1
  ).length;

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log('================ SIMULATOR REPORT ================');
  console.log(`Elapsed time:        ${elapsedSec}s`);
  console.log(`Orders created:      ${simOrders.length}`);
  console.log(`Orders delivered:    ${deliveredCount}`);
  console.log(`Double assignments:  ${doubleAssignments}`);
  console.log(`Capacity violations: ${metricsRes.data.capacity_violations}`);
  console.log(`Online riders:       ${metricsRes.data.online_riders}`);
  console.log(`Surge multiplier:    ${metricsRes.data.surge_multiplier}x`);
  console.log('==================================================');

  if (localServer) {
    dispatchWorker.stop();
    localServer.close();
    await store.close();
  }

  if (doubleAssignments > 0 || metricsRes.data.capacity_violations > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('[Simulator Error]', err);
  process.exit(1);
});
