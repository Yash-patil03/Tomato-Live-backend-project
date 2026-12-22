import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { store } from '../store/dataStore';
import { Role } from '../types/domain';
import { signJwt } from '../utils/crypto';
import { AppError } from '../utils/errors';

const router = Router();

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(2).max(100),
  role: z.enum(['customer', 'restaurant', 'rider']),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

router.post(
  '/register',
  rateLimit({ bucket: 'auth', maxRequests: 30, windowMs: 60_000 }),
  async (req, res, next) => {
    try {
      const data = registerSchema.parse(req.body);
      if (store.usersByEmail.has(data.email.toLowerCase())) {
        throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
      }

      const nowIso = new Date().toISOString();
      const userId = `usr_${crypto.randomUUID().slice(0, 12)}`;
      const user = {
        id: userId,
        email: data.email.toLowerCase(),
        name: data.name,
        role: data.role as Role,
        passwordHash: bcrypt.hashSync(data.password, 8),
        createdAt: nowIso,
      };
      await store.saveUser(user);

      let actorId: string | undefined;
      if (data.role === 'restaurant') {
        actorId = `rest_${crypto.randomUUID().slice(0, 12)}`;
        await store.saveRestaurant({
          id: actorId,
          ownerUserId: userId,
          name: data.name,
          lat: data.lat ?? 12.9716,
          lng: data.lng ?? 77.5946,
          createdAt: nowIso,
        });
      } else if (data.role === 'rider') {
        actorId = `rider_${crypto.randomUUID().slice(0, 12)}`;
        await store.saveRider({
          id: actorId,
          userId,
          name: data.name,
          capacity: data.capacity ?? env.defaultRiderCapacity,
          activeOrdersCount: 0,
          lat: data.lat ?? null,
          lng: data.lng ?? null,
          speedKmh: env.defaultRiderSpeedKmh,
          lastSeenAt: data.lat !== undefined ? Date.now() : null,
          online: data.lat !== undefined,
          createdAt: nowIso,
        });
      }

      const token = signJwt({ sub: user.id, role: user.role, email: user.email, actorId });
      res.status(201).json({
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          actor_id: actorId ?? null,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/login',
  rateLimit({ bucket: 'auth', maxRequests: 60, windowMs: 60_000 }),
  async (req, res, next) => {
    try {
      const data = loginSchema.parse(req.body);
      const user = store.usersByEmail.get(data.email.toLowerCase());
      if (!user || !bcrypt.compareSync(data.password, user.passwordHash)) {
        throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
      }

      let actorId: string | undefined;
      if (user.role === 'restaurant') {
        const rest = Array.from(store.restaurants.values()).find(
          (r) => r.ownerUserId === user.id
        );
        actorId = rest?.id;
      } else if (user.role === 'rider') {
        const rider = Array.from(store.riders.values()).find((r) => r.userId === user.id);
        actorId = rider?.id;
      }

      const token = signJwt({ sub: user.id, role: user.role, email: user.email, actorId });
      res.json({
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          actor_id: actorId ?? null,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

router.get('/me', authenticate, (req: AuthenticatedRequest, res) => {
  const user = store.users.get(req.user!.sub);
  res.json({
    id: req.user!.sub,
    email: req.user!.email,
    role: req.user!.role,
    actor_id: req.user!.actorId ?? null,
    name: user?.name ?? null,
  });
});

export default router;
