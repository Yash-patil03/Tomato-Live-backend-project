import { Router } from 'express';
import { z } from 'zod';
import { authenticate, AuthenticatedRequest, requireRoles } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import {
  createOrderWithIdempotency,
  serializeOrderResponse,
  transitionOrderStatus,
} from '../services/orderService';
import { trackingService } from '../services/trackingService';
import { store } from '../store/dataStore';
import { OrderStatus } from '../types/domain';
import { AppError } from '../utils/errors';

const router = Router();

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        quantity: z.number().int().min(1).max(50),
        price: z.number().nonnegative(),
      })
    )
    .min(1),
  delivery_location: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

router.post(
  '/',
  authenticate,
  requireRoles('customer', 'admin'),
  rateLimit({ bucket: 'orders_create', maxRequests: 500, windowMs: 60_000 }),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const body = createOrderSchema.parse(req.body);
      const lat = body.delivery_location?.lat ?? body.delivery_lat;
      const lng = body.delivery_location?.lng ?? body.delivery_lng;
      if (lat === undefined || lng === undefined) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'Delivery coordinates (delivery_location.lat/lng or delivery_lat/delivery_lng) are required'
        );
      }

      const idempotencyKey = req.header('idempotency-key');
      const result = await createOrderWithIdempotency({
        customerId: req.user!.sub,
        idempotencyKey,
        input: {
          restaurantId: body.restaurant_id,
          items: body.items,
          deliveryLat: lat,
          deliveryLng: lng,
        },
      });

      const responsePayload =
        result.replayed
          ? serializeOrderResponse(result.order)
          : serializeOrderResponse(result.order);

      res.status(result.statusCode).json(responsePayload);
    } catch (err) {
      next(err);
    }
  }
);

router.get('/', authenticate, (req: AuthenticatedRequest, res) => {
  const user = req.user!;
  const orders = Array.from(store.orders.values()).filter((o) => {
    if (user.role === 'admin') return true;
    if (user.role === 'customer') return o.customerId === user.sub;
    if (user.role === 'restaurant') {
      const rest = store.restaurants.get(o.restaurantId);
      return rest?.ownerUserId === user.sub || o.restaurantId === user.actorId;
    }
    if (user.role === 'rider') {
      return o.riderId === user.actorId || o.riderId === user.sub;
    }
    return false;
  });
  res.json({ orders: orders.map(serializeOrderResponse) });
});

router.get('/:id', authenticate, (req: AuthenticatedRequest, res, next) => {
  try {
    const orderId = String(req.params.id);
    const order = store.orders.get(orderId);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }
    assertCanViewOrder(order.customerId, order.restaurantId, order.riderId, req.user!);
    res.json(serializeOrderResponse(order));
  } catch (err) {
    next(err);
  }
});

router.post(
  '/:id/status',
  authenticate,
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const body = statusUpdateSchema.parse(req.body);
      const updated = await transitionOrderStatus({
        orderId: String(req.params.id),
        targetStatus: body.status as OrderStatus,
        actorRole: req.user!.role,
        actorId: req.user!.sub,
        actorEntityId: req.user!.actorId,
        reason: body.reason,
      });
      res.json(serializeOrderResponse(updated));
    } catch (err) {
      next(err);
    }
  }
);

router.get('/:id/track', authenticate, (req: AuthenticatedRequest, res, next) => {
  try {
    const orderId = String(req.params.id);
    const order = store.orders.get(orderId);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }
    assertCanViewOrder(order.customerId, order.restaurantId, order.riderId, req.user!);

    const unsubscribe = trackingService.subscribe(order, res);
    req.on('close', () => {
      unsubscribe();
    });
  } catch (err) {
    next(err);
  }
});

function assertCanViewOrder(
  customerId: string,
  restaurantId: string,
  riderId: string | null,
  user: NonNullable<AuthenticatedRequest['user']>
): void {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && customerId === user.sub) return;
  if (user.role === 'restaurant') {
    const rest = store.restaurants.get(restaurantId);
    if (rest && (rest.ownerUserId === user.sub || rest.id === user.actorId)) return;
  }
  if (user.role === 'rider' && riderId && (riderId === user.actorId || riderId === user.sub)) {
    return;
  }
  throw new AppError(403, 'FORBIDDEN', 'You are not authorized to view this order');
}

export default router;
