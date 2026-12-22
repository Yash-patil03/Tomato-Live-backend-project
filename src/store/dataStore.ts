import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { env } from '../config/env';
import {
  DispatchOffer,
  IdempotencyRecord,
  Order,
  OrderEvent,
  OrderStatus,
  PaymentStatus,
  Restaurant,
  Rider,
  Role,
  User,
  WebhookEventRecord,
} from '../types/domain';
import { AppError } from '../utils/errors';
import { haversineDistanceKm } from '../utils/geo';

export interface NearbyRiderCandidate {
  rider: Rider;
  distanceKm: number;
  pendingOffersCount: number;
}

class AsyncMutex {
  private queue: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.queue;
    this.queue = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/**
 * Unified DataStore supporting:
 * 1) PostgreSQL + Redis (GEO + ZSET + List queue + Rate limiting) when DATABASE_URL / REDIS_URL are set.
 * 2) Zero-dependency high-speed in-memory engine (matching exact Redis GEO & atomic TX semantics) for tests & single-node deployments.
 */
export class DataStore {
  public readonly users = new Map<string, User>();
  public readonly usersByEmail = new Map<string, User>();
  public readonly restaurants = new Map<string, Restaurant>();
  public readonly riders = new Map<string, Rider>();
  public readonly orders = new Map<string, Order>();
  public readonly offers = new Map<string, DispatchOffer>();
  public readonly orderEvents = new Map<string, OrderEvent[]>();
  public readonly idempotency = new Map<string, IdempotencyRecord>();
  public readonly webhookEvents = new Map<string, WebhookEventRecord>();
  public readonly dispatchQueue: string[] = [];
  public readonly rateLimitWindows = new Map<string, number[]>();

  private readonly txMutex = new AsyncMutex();
  public pgPool: Pool | null = null;
  public redis: Redis | null = null;

  public async init(): Promise<void> {
    if (env.databaseUrl) {
      this.pgPool = new Pool({
        connectionString: env.databaseUrl,
        ssl: env.databaseUrl.includes('localhost') ? false : { rejectUnauthorized: false },
      });
      await this.migratePostgres();
      await this.hydrateFromPostgres();
    }

    if (env.redisUrl) {
      this.redis = new Redis(env.redisUrl, {
        maxRetriesPerRequest: 2,
        enableReadyCheck: true,
      });
      this.redis.on('error', (err) => {
        if (env.nodeEnv !== 'test') {
          console.error('[RedisError]', err.message);
        }
      });
    }

    await this.seedDefaultUsers();
  }

  public async close(): Promise<void> {
    if (this.redis) {
      await this.redis.quit().catch(() => undefined);
      this.redis = null;
    }
    if (this.pgPool) {
      await this.pgPool.end().catch(() => undefined);
      this.pgPool = null;
    }
  }

  public resetInMemory(): void {
    this.users.clear();
    this.usersByEmail.clear();
    this.restaurants.clear();
    this.riders.clear();
    this.orders.clear();
    this.offers.clear();
    this.orderEvents.clear();
    this.idempotency.clear();
    this.webhookEvents.clear();
    this.dispatchQueue.length = 0;
    this.rateLimitWindows.clear();
  }

  private async migratePostgres(): Promise<void> {
    if (!this.pgPool) return;
    await this.pgPool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS restaurants (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        lat DOUBLE PRECISION NOT NULL,
        lng DOUBLE PRECISION NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS riders (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        capacity INTEGER NOT NULL DEFAULT 2,
        active_orders_count INTEGER NOT NULL DEFAULT 0,
        lat DOUBLE PRECISION,
        lng DOUBLE PRECISION,
        speed_kmh DOUBLE PRECISION NOT NULL DEFAULT 25,
        last_seen_at BIGINT,
        online BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL,
        restaurant_id TEXT NOT NULL,
        rider_id TEXT,
        batch_id TEXT,
        status TEXT NOT NULL,
        payment_status TEXT NOT NULL,
        items JSONB NOT NULL,
        subtotal DOUBLE PRECISION NOT NULL,
        surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1,
        delivery_fee DOUBLE PRECISION NOT NULL DEFAULT 0,
        total DOUBLE PRECISION NOT NULL,
        delivery_lat DOUBLE PRECISION NOT NULL,
        delivery_lng DOUBLE PRECISION NOT NULL,
        restaurant_lat DOUBLE PRECISION NOT NULL,
        restaurant_lng DOUBLE PRECISION NOT NULL,
        cancellation_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        accepted_at TIMESTAMPTZ,
        ready_at TIMESTAMPTZ,
        assigned_at TIMESTAMPTZ,
        picked_up_at TIMESTAMPTZ,
        delivered_at TIMESTAMPTZ,
        cancelled_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS dispatch_offers (
        offer_id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        rider_id TEXT NOT NULL,
        status TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        distance_km DOUBLE PRECISION NOT NULL DEFAULT 0,
        is_batched BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        responded_at TIMESTAMPTZ
      );
      CREATE TABLE IF NOT EXISTS order_events (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        type TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT,
        metadata JSONB,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        composite_key TEXT PRIMARY KEY,
        idem_key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        response_body JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE TABLE IF NOT EXISTS webhook_events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        order_id TEXT NOT NULL,
        processed_at TIMESTAMPTZ NOT NULL
      );
    `);
  }

  private async hydrateFromPostgres(): Promise<void> {
    if (!this.pgPool) return;
    const usersRes = await this.pgPool.query('SELECT * FROM users');
    for (const r of usersRes.rows) {
      const u: User = {
        id: r.id,
        email: r.email,
        name: r.name,
        role: r.role as Role,
        passwordHash: r.password_hash,
        createdAt: new Date(r.created_at).toISOString(),
      };
      this.users.set(u.id, u);
      this.usersByEmail.set(u.email, u);
    }

    const restRes = await this.pgPool.query('SELECT * FROM restaurants');
    for (const r of restRes.rows) {
      this.restaurants.set(r.id, {
        id: r.id,
        ownerUserId: r.owner_user_id,
        name: r.name,
        lat: Number(r.lat),
        lng: Number(r.lng),
        createdAt: new Date(r.created_at).toISOString(),
      });
    }

    const riderRes = await this.pgPool.query('SELECT * FROM riders');
    for (const r of riderRes.rows) {
      this.riders.set(r.id, {
        id: r.id,
        userId: r.user_id,
        name: r.name,
        capacity: Number(r.capacity),
        activeOrdersCount: Number(r.active_orders_count),
        lat: r.lat !== null ? Number(r.lat) : null,
        lng: r.lng !== null ? Number(r.lng) : null,
        speedKmh: Number(r.speed_kmh),
        lastSeenAt: r.last_seen_at !== null ? Number(r.last_seen_at) : null,
        online: Boolean(r.online),
        createdAt: new Date(r.created_at).toISOString(),
      });
    }

    const ordersRes = await this.pgPool.query('SELECT * FROM orders');
    for (const r of ordersRes.rows) {
      this.orders.set(r.id, {
        id: r.id,
        customerId: r.customer_id,
        restaurantId: r.restaurant_id,
        riderId: r.rider_id,
        batchId: r.batch_id,
        status: r.status as OrderStatus,
        paymentStatus: r.payment_status as PaymentStatus,
        items: r.items,
        subtotal: Number(r.subtotal),
        surgeMultiplier: Number(r.surge_multiplier),
        deliveryFee: Number(r.delivery_fee),
        total: Number(r.total),
        deliveryLat: Number(r.delivery_lat),
        deliveryLng: Number(r.delivery_lng),
        restaurantLat: Number(r.restaurant_lat),
        restaurantLng: Number(r.restaurant_lng),
        cancellationReason: r.cancellation_reason,
        createdAt: new Date(r.created_at).toISOString(),
        updatedAt: new Date(r.updated_at).toISOString(),
        acceptedAt: r.accepted_at ? new Date(r.accepted_at).toISOString() : null,
        readyAt: r.ready_at ? new Date(r.ready_at).toISOString() : null,
        assignedAt: r.assigned_at ? new Date(r.assigned_at).toISOString() : null,
        pickedUpAt: r.picked_up_at ? new Date(r.picked_up_at).toISOString() : null,
        deliveredAt: r.delivered_at ? new Date(r.delivered_at).toISOString() : null,
        cancelledAt: r.cancelled_at ? new Date(r.cancelled_at).toISOString() : null,
      });
    }

    const offersRes = await this.pgPool.query('SELECT * FROM dispatch_offers');
    for (const r of offersRes.rows) {
      this.offers.set(r.offer_id, {
        offerId: r.offer_id,
        orderId: r.order_id,
        riderId: r.rider_id,
        status: r.status,
        attempt: Number(r.attempt),
        distanceKm: Number(r.distance_km),
        isBatched: Boolean(r.is_batched),
        createdAt: new Date(r.created_at).toISOString(),
        expiresAt: new Date(r.expires_at).toISOString(),
        respondedAt: r.responded_at ? new Date(r.responded_at).toISOString() : null,
      });
    }

    const whRes = await this.pgPool.query('SELECT * FROM webhook_events');
    for (const r of whRes.rows) {
      this.webhookEvents.set(r.id, {
        id: r.id,
        type: r.type,
        orderId: r.order_id,
        processedAt: new Date(r.processed_at).toISOString(),
      });
    }
  }

  public async seedDefaultUsers(): Promise<void> {
    if (this.usersByEmail.has('admin@tomato.live')) return;
    const passHash = bcrypt.hashSync('Password123!', 8);

    const defaults: Array<{ id: string; email: string; name: string; role: Role }> = [
      { id: 'usr_admin_demo', email: 'admin@tomato.live', name: 'Demo Admin', role: 'admin' },
      { id: 'usr_cust_demo', email: 'customer@tomato.live', name: 'Demo Customer', role: 'customer' },
      { id: 'usr_rest_demo', email: 'restaurant@tomato.live', name: 'Tomato Spice Kitchen', role: 'restaurant' },
      { id: 'usr_rider_demo', email: 'rider@tomato.live', name: 'Demo Rider', role: 'rider' },
    ];

    for (const d of defaults) {
      await this.saveUser({
        id: d.id,
        email: d.email,
        name: d.name,
        role: d.role,
        passwordHash: passHash,
        createdAt: new Date().toISOString(),
      });
    }

    await this.saveRestaurant({
      id: 'rest_demo_1',
      ownerUserId: 'usr_rest_demo',
      name: 'Tomato Spice Kitchen',
      lat: 12.9716,
      lng: 77.5946,
      createdAt: new Date().toISOString(),
    });

    await this.saveRider({
      id: 'rider_demo_1',
      userId: 'usr_rider_demo',
      name: 'Demo Rider',
      capacity: env.defaultRiderCapacity,
      activeOrdersCount: 0,
      lat: 12.973,
      lng: 77.596,
      speedKmh: env.defaultRiderSpeedKmh,
      lastSeenAt: null,
      online: false,
      createdAt: new Date().toISOString(),
    });
  }

  public async saveUser(user: User): Promise<void> {
    this.users.set(user.id, user);
    this.usersByEmail.set(user.email, user);
    if (this.pgPool) {
      await this.pgPool.query(
        `INSERT INTO users (id, email, name, role, password_hash, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role`,
        [user.id, user.email, user.name, user.role, user.passwordHash, user.createdAt]
      );
    }
  }

  public async saveRestaurant(restaurant: Restaurant): Promise<void> {
    this.restaurants.set(restaurant.id, restaurant);
    if (this.pgPool) {
      await this.pgPool.query(
        `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, name = EXCLUDED.name`,
        [
          restaurant.id,
          restaurant.ownerUserId,
          restaurant.name,
          restaurant.lat,
          restaurant.lng,
          restaurant.createdAt,
        ]
      );
    }
  }

  public async saveRider(rider: Rider): Promise<void> {
    this.riders.set(rider.id, rider);
    if (this.redis && rider.lat !== null && rider.lng !== null) {
      await this.redis
        .multi()
        .geoadd('riders:geo', rider.lng, rider.lat, rider.id)
        .zadd('riders:last_seen', rider.lastSeenAt ?? Date.now(), rider.id)
        .exec()
        .catch(() => undefined);
    }
    if (this.pgPool) {
      await this.pgPool.query(
        `INSERT INTO riders (id, user_id, name, capacity, active_orders_count, lat, lng, speed_kmh, last_seen_at, online, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET
           capacity = EXCLUDED.capacity,
           active_orders_count = EXCLUDED.active_orders_count,
           lat = EXCLUDED.lat,
           lng = EXCLUDED.lng,
           speed_kmh = EXCLUDED.speed_kmh,
           last_seen_at = EXCLUDED.last_seen_at,
           online = EXCLUDED.online`,
        [
          rider.id,
          rider.userId,
          rider.name,
          rider.capacity,
          rider.activeOrdersCount,
          rider.lat,
          rider.lng,
          rider.speedKmh,
          rider.lastSeenAt,
          rider.online,
          rider.createdAt,
        ]
      );
    }
  }

  /**
   * High-frequency rider location ping.
   * Uses Redis GEO + ZSET when available (avoiding heavy Postgres writes on every 5s ping),
   * and updates in-memory state immediately.
   */
  public async updateRiderLocation(
    riderId: string,
    lat: number,
    lng: number,
    speedKmh?: number,
    nowMs = Date.now()
  ): Promise<Rider> {
    const rider = this.riders.get(riderId);
    if (!rider) {
      throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
    }

    rider.lat = lat;
    rider.lng = lng;
    if (speedKmh !== undefined) {
      rider.speedKmh = speedKmh;
    }
    rider.lastSeenAt = nowMs;
    rider.online = true;

    if (this.redis) {
      await this.redis
        .multi()
        .geoadd('riders:geo', lng, lat, riderId)
        .zadd('riders:last_seen', nowMs, riderId)
        .exec()
        .catch(() => undefined);
    }

    return rider;
  }

  /**
   * Marks riders silent for > RIDER_OFFLINE_THRESHOLD_MS (60s) as offline.
   */
  public async pruneOfflineRiders(nowMs = Date.now()): Promise<string[]> {
    const cutoff = nowMs - env.riderOfflineThresholdMs;
    const wentOffline: string[] = [];

    for (const rider of this.riders.values()) {
      if (rider.online && (rider.lastSeenAt === null || rider.lastSeenAt < cutoff)) {
        rider.online = false;
        wentOffline.push(rider.id);
        if (this.redis) {
          await this.redis.zrem('riders:geo', rider.id).catch(() => undefined);
        }
      }
    }
    return wentOffline;
  }

  public isRiderOnline(rider: Rider, nowMs = Date.now()): boolean {
    if (!rider.online || rider.lastSeenAt === null) return false;
    return nowMs - rider.lastSeenAt <= env.riderOfflineThresholdMs;
  }

  public async findNearestAvailableRiders(
    lat: number,
    lng: number,
    radiusKm: number,
    excludedRiderIds: Set<string>,
    nowMs = Date.now()
  ): Promise<NearbyRiderCandidate[]> {
    await this.pruneOfflineRiders(nowMs);

    // Count pending non-expired offers per rider to avoid flooding one rider with simultaneous offers
    const pendingByRider = new Map<string, number>();
    for (const offer of this.offers.values()) {
      if (offer.status === 'PENDING' && new Date(offer.expiresAt).getTime() > nowMs) {
        pendingByRider.set(offer.riderId, (pendingByRider.get(offer.riderId) || 0) + 1);
      }
    }

    let candidateIdsWithDist: Array<{ riderId: string; distanceKm: number }> = [];

    if (this.redis) {
      try {
        const res = (await this.redis.call(
          'GEOSEARCH',
          'riders:geo',
          'FROMLONLAT',
          lng,
          lat,
          'BYRADIUS',
          radiusKm,
          'km',
          'ASC',
          'COUNT',
          100,
          'WITHDIST'
        )) as Array<[string, string]>;
        candidateIdsWithDist = res.map(([riderId, distStr]) => ({
          riderId,
          distanceKm: Number(distStr),
        }));
      } catch {
        // Fallback to in-memory spatial filter if Redis GEOSEARCH fails
        candidateIdsWithDist = [];
      }
    }

    if (candidateIdsWithDist.length === 0) {
      for (const rider of this.riders.values()) {
        if (rider.lat === null || rider.lng === null) continue;
        if (!this.isRiderOnline(rider, nowMs)) continue;
        const dist = haversineDistanceKm({ lat, lng }, { lat: rider.lat, lng: rider.lng });
        if (dist <= radiusKm) {
          candidateIdsWithDist.push({ riderId: rider.id, distanceKm: dist });
        }
      }
      candidateIdsWithDist.sort((a, b) => a.distanceKm - b.distanceKm);
    }

    const candidates: NearbyRiderCandidate[] = [];
    for (const item of candidateIdsWithDist) {
      if (excludedRiderIds.has(item.riderId)) continue;
      const rider = this.riders.get(item.riderId);
      if (!rider || !this.isRiderOnline(rider, nowMs)) continue;
      const pendingOffersCount = pendingByRider.get(rider.id) || 0;
      if (rider.activeOrdersCount + pendingOffersCount >= rider.capacity) continue;
      candidates.push({
        rider,
        distanceKm: item.distanceKm,
        pendingOffersCount,
      });
    }

    return candidates;
  }

  public async saveOrder(order: Order): Promise<void> {
    this.orders.set(order.id, order);
    if (this.pgPool) {
      await this.pgPool.query(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, rider_id, batch_id, status, payment_status,
          items, subtotal, surge_multiplier, delivery_fee, total,
          delivery_lat, delivery_lng, restaurant_lat, restaurant_lng, cancellation_reason,
          created_at, updated_at, accepted_at, ready_at, assigned_at, picked_up_at, delivered_at, cancelled_at
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25
        )
        ON CONFLICT (id) DO UPDATE SET
          rider_id = EXCLUDED.rider_id,
          batch_id = EXCLUDED.batch_id,
          status = EXCLUDED.status,
          payment_status = EXCLUDED.payment_status,
          cancellation_reason = EXCLUDED.cancellation_reason,
          updated_at = EXCLUDED.updated_at,
          accepted_at = EXCLUDED.accepted_at,
          ready_at = EXCLUDED.ready_at,
          assigned_at = EXCLUDED.assigned_at,
          picked_up_at = EXCLUDED.picked_up_at,
          delivered_at = EXCLUDED.delivered_at,
          cancelled_at = EXCLUDED.cancelled_at`,
        [
          order.id,
          order.customerId,
          order.restaurantId,
          order.riderId,
          order.batchId,
          order.status,
          order.paymentStatus,
          JSON.stringify(order.items),
          order.subtotal,
          order.surgeMultiplier,
          order.deliveryFee,
          order.total,
          order.deliveryLat,
          order.deliveryLng,
          order.restaurantLat,
          order.restaurantLng,
          order.cancellationReason ?? null,
          order.createdAt,
          order.updatedAt,
          order.acceptedAt ?? null,
          order.readyAt ?? null,
          order.assignedAt ?? null,
          order.pickedUpAt ?? null,
          order.deliveredAt ?? null,
          order.cancelledAt ?? null,
        ]
      );
    }
  }

  public async appendOrderEvent(event: Omit<OrderEvent, 'id' | 'createdAt'>): Promise<OrderEvent> {
    const full: OrderEvent = {
      ...event,
      id: `evt_${crypto.randomUUID().slice(0, 12)}`,
      createdAt: new Date().toISOString(),
    };
    const list = this.orderEvents.get(event.orderId) || [];
    list.push(full);
    this.orderEvents.set(event.orderId, list);

    if (this.pgPool) {
      await this.pgPool.query(
        `INSERT INTO order_events (id, order_id, type, actor_role, actor_id, from_status, to_status, metadata, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          full.id,
          full.orderId,
          full.type,
          full.actorRole,
          full.actorId,
          full.fromStatus ?? null,
          full.toStatus ?? null,
          full.metadata ? JSON.stringify(full.metadata) : null,
          full.createdAt,
        ]
      );
    }
    return full;
  }

  public async saveOffer(offer: DispatchOffer): Promise<void> {
    this.offers.set(offer.offerId, offer);
    if (this.pgPool) {
      await this.pgPool.query(
        `INSERT INTO dispatch_offers (offer_id, order_id, rider_id, status, attempt, distance_km, is_batched, created_at, expires_at, responded_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (offer_id) DO UPDATE SET
           status = EXCLUDED.status,
           responded_at = EXCLUDED.responded_at`,
        [
          offer.offerId,
          offer.orderId,
          offer.riderId,
          offer.status,
          offer.attempt,
          offer.distanceKm,
          offer.isBatched,
          offer.createdAt,
          offer.expiresAt,
          offer.respondedAt ?? null,
        ]
      );
    }
  }

  public async enqueueDispatch(orderId: string): Promise<void> {
    if (this.redis) {
      await this.redis.rpush('dispatch:queue', orderId).catch(() => {
        this.dispatchQueue.push(orderId);
      });
      return;
    }
    this.dispatchQueue.push(orderId);
  }

  public async dequeueDispatch(): Promise<string | null> {
    if (this.redis) {
      try {
        const val = await this.redis.lpop('dispatch:queue');
        if (val) return val;
      } catch {
        // Fallback to local queue
      }
    }
    return this.dispatchQueue.shift() ?? null;
  }

  public async saveIdempotency(rec: IdempotencyRecord): Promise<void> {
    const composite = `${rec.userId}:${rec.key}`;
    this.idempotency.set(composite, rec);
    if (this.pgPool) {
      await this.pgPool.query(
        `INSERT INTO idempotency_keys (composite_key, idem_key, user_id, request_hash, status_code, response_body, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (composite_key) DO NOTHING`,
        [
          composite,
          rec.key,
          rec.userId,
          rec.requestHash,
          rec.statusCode,
          JSON.stringify(rec.responseBody),
          rec.createdAt,
        ]
      );
    }
  }

  public async getIdempotency(userId: string, key: string): Promise<IdempotencyRecord | undefined> {
    const composite = `${userId}:${key}`;
    const cached = this.idempotency.get(composite);
    if (cached) return cached;
    if (this.pgPool) {
      const res = await this.pgPool.query(
        'SELECT * FROM idempotency_keys WHERE composite_key = $1',
        [composite]
      );
      if (res.rows.length > 0) {
        const r = res.rows[0];
        const rec: IdempotencyRecord = {
          key: r.idem_key,
          userId: r.user_id,
          requestHash: r.request_hash,
          statusCode: Number(r.status_code),
          responseBody: r.response_body,
          createdAt: new Date(r.created_at).toISOString(),
        };
        this.idempotency.set(composite, rec);
        return rec;
      }
    }
    return undefined;
  }

  /**
   * Atomically creates an offer ONLY if the order has no rider and no active pending offer,
   * and the rider still has available capacity.
   */
  public async createOfferAtomically(params: {
    orderId: string;
    riderId: string;
    attempt: number;
    distanceKm: number;
    isBatched: boolean;
    ttlMs: number;
  }): Promise<DispatchOffer | null> {
    return this.txMutex.runExclusive(async () => {
      const nowMs = Date.now();
      const order = this.orders.get(params.orderId);
      const rider = this.riders.get(params.riderId);
      if (!order || !rider) return null;
      if (order.status !== 'READY' || order.riderId !== null) return null;

      // Ensure order does not already have an active non-expired PENDING offer
      for (const existing of this.offers.values()) {
        if (
          existing.orderId === params.orderId &&
          existing.status === 'PENDING' &&
          new Date(existing.expiresAt).getTime() > nowMs
        ) {
          return null;
        }
      }

      let pendingForRider = 0;
      for (const existing of this.offers.values()) {
        if (
          existing.riderId === params.riderId &&
          existing.status === 'PENDING' &&
          new Date(existing.expiresAt).getTime() > nowMs
        ) {
          pendingForRider += 1;
        }
      }
      if (rider.activeOrdersCount + pendingForRider >= rider.capacity) {
        return null;
      }

      const offer: DispatchOffer = {
        offerId: `off_${crypto.randomUUID().slice(0, 12)}`,
        orderId: params.orderId,
        riderId: params.riderId,
        status: 'PENDING',
        attempt: params.attempt,
        distanceKm: Number(params.distanceKm.toFixed(3)),
        isBatched: params.isBatched,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + params.ttlMs).toISOString(),
        respondedAt: null,
      };
      await this.saveOffer(offer);
      return offer;
    });
  }

  /**
   * Atomically accepts a dispatch offer:
   * - Guarantees zero double-assignment (never 2 riders for 1 order)
   * - Guarantees rider capacity is never exceeded
   * - Rejects expired offers (> 30s timeout)
   */
  public async acceptOfferAtomically(
    riderId: string,
    offerId: string,
    nowMs = Date.now()
  ): Promise<{ order: Order; offer: DispatchOffer; rider: Rider }> {
    return this.txMutex.runExclusive(async () => {
      if (this.pgPool) {
        const client = await this.pgPool.connect();
        try {
          await client.query('BEGIN');
          const offRes = await client.query(
            'SELECT * FROM dispatch_offers WHERE offer_id = $1 FOR UPDATE',
            [offerId]
          );
          if (offRes.rows.length === 0) {
            throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
          }
          const offRow = offRes.rows[0];
          if (offRow.rider_id !== riderId) {
            throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
          }
          if (offRow.status !== 'PENDING') {
            throw new AppError(
              409,
              offRow.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING',
              `Offer is ${offRow.status.toLowerCase()}`
            );
          }
          if (new Date(offRow.expires_at).getTime() <= nowMs) {
            await client.query(
              `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = $1 WHERE offer_id = $2`,
              [new Date(nowMs).toISOString(), offerId]
            );
            await client.query('COMMIT');
            const memOff = this.offers.get(offerId);
            if (memOff) {
              memOff.status = 'EXPIRED';
              memOff.respondedAt = new Date(nowMs).toISOString();
            }
            throw new AppError(409, 'OFFER_EXPIRED', 'Offer expired after timeout window');
          }

          const ordRes = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
            offRow.order_id,
          ]);
          const ridRes = await client.query('SELECT * FROM riders WHERE id = $1 FOR UPDATE', [
            riderId,
          ]);

          const ordRow = ordRes.rows[0];
          const ridRow = ridRes.rows[0];

          if (!ordRow || ordRow.status !== 'READY' || ordRow.rider_id !== null) {
            throw new AppError(
              409,
              'ORDER_ALREADY_ASSIGNED',
              'Order is no longer available for assignment'
            );
          }
          if (!ridRow || Number(ridRow.active_orders_count) >= Number(ridRow.capacity)) {
            throw new AppError(
              409,
              'RIDER_AT_CAPACITY',
              'Rider has reached maximum concurrent order capacity'
            );
          }

          const nowIso = new Date(nowMs).toISOString();
          await client.query(
            `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = $1 WHERE offer_id = $2`,
            [nowIso, offerId]
          );
          await client.query(
            `UPDATE dispatch_offers SET status = 'CANCELLED' WHERE order_id = $1 AND offer_id <> $2 AND status = 'PENDING'`,
            [offRow.order_id, offerId]
          );
          await client.query(
            `UPDATE orders SET rider_id = $1, assigned_at = $2, updated_at = $2 WHERE id = $3`,
            [riderId, nowIso, offRow.order_id]
          );
          await client.query(
            `UPDATE riders SET active_orders_count = active_orders_count + 1 WHERE id = $1`,
            [riderId]
          );
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      }

      const offer = this.offers.get(offerId);
      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
      }
      if (offer.riderId !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
      }
      if (offer.status === 'EXPIRED') {
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer expired after timeout window');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
      }
      if (new Date(offer.expiresAt).getTime() <= nowMs) {
        offer.status = 'EXPIRED';
        offer.respondedAt = new Date(nowMs).toISOString();
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer expired after timeout window');
      }

      const order = this.orders.get(offer.orderId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${offer.orderId} not found`);
      }
      if (order.status !== 'READY' || order.riderId !== null) {
        throw new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          'Order is already assigned or no longer READY'
        );
      }

      const rider = this.riders.get(riderId);
      if (!rider) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
      }
      if (rider.activeOrdersCount >= rider.capacity) {
        throw new AppError(
          409,
          'RIDER_AT_CAPACITY',
          `Rider ${riderId} is at max capacity (${rider.capacity})`
        );
      }

      const nowIso = new Date(nowMs).toISOString();
      offer.status = 'ACCEPTED';
      offer.respondedAt = nowIso;
      order.riderId = riderId;
      order.assignedAt = nowIso;
      order.updatedAt = nowIso;
      if (offer.isBatched) {
        const existingActive = Array.from(this.orders.values()).find(
          (o) =>
            o.riderId === riderId &&
            o.id !== order.id &&
            (o.status === 'READY' || o.status === 'PICKED_UP')
        );
        const batchId = existingActive?.batchId || `batch_${crypto.randomUUID().slice(0, 8)}`;
        order.batchId = batchId;
        if (existingActive && !existingActive.batchId) {
          existingActive.batchId = batchId;
        }
      }
      rider.activeOrdersCount += 1;

      // Cancel any other pending offers for this order
      for (const other of this.offers.values()) {
        if (other.orderId === order.id && other.offerId !== offerId && other.status === 'PENDING') {
          other.status = 'CANCELLED';
          other.respondedAt = nowIso;
        }
      }

      return { order, offer, rider };
    });
  }

  public async recordWebhookEventIfNew(event: WebhookEventRecord): Promise<boolean> {
    if (this.webhookEvents.has(event.id)) {
      return false;
    }
    if (this.pgPool) {
      const res = await this.pgPool.query(
        `INSERT INTO webhook_events (id, type, order_id, processed_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [event.id, event.type, event.orderId, event.processedAt]
      );
      if (res.rowCount === 0) return false;
    }
    this.webhookEvents.set(event.id, event);
    return true;
  }

  public async runInOrderLock<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.txMutex.runExclusive(fn);
  }
}

export const store = new DataStore();
