import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import { computeCurrentSurgeMultiplier } from '../services/orderService';
import { store } from '../store/dataStore';
import { signJwt } from '../utils/crypto';
import { AppError } from '../utils/errors';

const router = Router();

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(env.defaultRiderCapacity),
});

router.post('/actors', async (req, res, next) => {
  try {
    if (!env.enableEvalHooks) {
      throw new AppError(403, 'EVAL_HOOKS_DISABLED', 'Eval hooks are disabled on this server');
    }

    const body = evalActorsSchema.parse(req.body);
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    const passHash = bcrypt.hashSync('eval_password_123', 4);

    const riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> = [];
    const restaurants: Array<{ id: string; token: string; lat: number; lng: number }> = [];
    const customers: Array<{ id: string; token: string }> = [];

    for (let i = 0; i < body.riders; i++) {
      const uid = `usr_eval_r_${crypto.randomUUID().slice(0, 8)}`;
      const riderId = `rider_eval_${crypto.randomUUID().slice(0, 8)}`;
      // Offset slightly within ~1km around `near`
      const lat = body.near.lat + (Math.random() - 0.5) * 0.015;
      const lng = body.near.lng + (Math.random() - 0.5) * 0.015;
      const email = `${riderId}@eval.tomato.live`;

      await store.saveUser({
        id: uid,
        email,
        name: `Eval Rider ${i + 1}`,
        role: 'rider',
        passwordHash: passHash,
        createdAt: nowIso,
      });
      await store.saveRider({
        id: riderId,
        userId: uid,
        name: `Eval Rider ${i + 1}`,
        capacity: body.rider_capacity,
        activeOrdersCount: 0,
        lat,
        lng,
        speedKmh: env.defaultRiderSpeedKmh,
        lastSeenAt: nowMs,
        online: true,
        createdAt: nowIso,
      });

      const token = signJwt({ sub: uid, role: 'rider', email, actorId: riderId });
      riders.push({ id: riderId, token, capacity: body.rider_capacity, lat, lng });
    }

    for (let i = 0; i < body.restaurants; i++) {
      const uid = `usr_eval_rest_${crypto.randomUUID().slice(0, 8)}`;
      const restId = `rest_eval_${crypto.randomUUID().slice(0, 8)}`;
      const lat = body.near.lat + (Math.random() - 0.5) * 0.01;
      const lng = body.near.lng + (Math.random() - 0.5) * 0.01;
      const email = `${restId}@eval.tomato.live`;

      await store.saveUser({
        id: uid,
        email,
        name: `Eval Restaurant ${i + 1}`,
        role: 'restaurant',
        passwordHash: passHash,
        createdAt: nowIso,
      });
      await store.saveRestaurant({
        id: restId,
        ownerUserId: uid,
        name: `Eval Restaurant ${i + 1}`,
        lat,
        lng,
        createdAt: nowIso,
      });

      const token = signJwt({ sub: uid, role: 'restaurant', email, actorId: restId });
      restaurants.push({ id: restId, token, lat, lng });
    }

    for (let i = 0; i < body.customers; i++) {
      const uid = `usr_eval_c_${crypto.randomUUID().slice(0, 8)}`;
      const email = `${uid}@eval.tomato.live`;
      await store.saveUser({
        id: uid,
        email,
        name: `Eval Customer ${i + 1}`,
        role: 'customer',
        passwordHash: passHash,
        createdAt: nowIso,
      });

      const token = signJwt({ sub: uid, role: 'customer', email });
      customers.push({ id: uid, token });
    }

    res.status(201).json({ riders, restaurants, customers });
  } catch (err) {
    next(err);
  }
});

router.get('/metrics', (_req, res, next) => {
  try {
    if (!env.enableEvalHooks) {
      throw new AppError(403, 'EVAL_HOOKS_DISABLED', 'Eval hooks are disabled on this server');
    }

    const nowMs = Date.now();
    const onlineRiders = Array.from(store.riders.values()).filter((r) =>
      store.isRiderOnline(r, nowMs)
    ).length;

    const statusCounts: Record<string, number> = {};
    for (const order of store.orders.values()) {
      statusCounts[order.status] = (statusCounts[order.status] || 0) + 1;
    }

    const capacityViolations = Array.from(store.riders.values()).filter(
      (r) => r.activeOrdersCount > r.capacity
    ).length;

    res.json({
      total_orders: store.orders.size,
      total_riders: store.riders.size,
      online_riders: onlineRiders,
      pending_offers: Array.from(store.offers.values()).filter((o) => o.status === 'PENDING').length,
      surge_multiplier: computeCurrentSurgeMultiplier(),
      capacity_violations: capacityViolations,
      status_counts: statusCounts,
    });
  } catch (err) {
    next(err);
  }
});

export default router;
