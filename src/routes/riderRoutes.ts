import { Router } from 'express';
import { z } from 'zod';
import { authenticate, AuthenticatedRequest, requireRoles } from '../middleware/auth';
import { dispatchWorker } from '../services/dispatchWorker';
import { serializeOrderResponse } from '../services/orderService';
import { trackingService } from '../services/trackingService';
import { store } from '../store/dataStore';
import { AppError } from '../utils/errors';

const router = Router();

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  speed_kmh: z.number().min(1).max(150).optional(),
});

function assertRiderAccess(req: AuthenticatedRequest, riderId: string): void {
  const user = req.user!;
  if (user.role === 'admin') return;
  if (user.role === 'rider' && (user.actorId === riderId || user.sub === riderId)) return;
  const rider = store.riders.get(riderId);
  if (rider && rider.userId === user.sub) return;
  throw new AppError(403, 'FORBIDDEN', 'Not authorized to act on behalf of this rider');
}

router.post(
  '/:id/location',
  authenticate,
  requireRoles('rider', 'admin'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const riderId = String(req.params.id);
      assertRiderAccess(req, riderId);
      const body = locationSchema.parse(req.body);

      const rider = await store.updateRiderLocation(riderId, body.lat, body.lng, body.speed_kmh);
      trackingService.publishRiderLocationUpdate(rider.id);

      res.json({
        rider_id: rider.id,
        lat: rider.lat,
        lng: rider.lng,
        online: rider.online,
        last_seen_at: rider.lastSeenAt,
      });
    } catch (err) {
      next(err);
    }
  }
);

router.get(
  '/:id/offers',
  authenticate,
  requireRoles('rider', 'admin'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const riderId = String(req.params.id);
      assertRiderAccess(req, riderId);
      const rider = store.riders.get(riderId);
      if (!rider) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
      }

      // Sweep any expired offers before returning active ones
      await dispatchWorker.expireTimedOutOffers(Date.now());
      const nowMs = Date.now();
      const offers = Array.from(store.offers.values())
        .filter(
          (o) =>
            o.riderId === riderId &&
            o.status === 'PENDING' &&
            new Date(o.expiresAt).getTime() > nowMs
        )
        .map((o) => ({
          offer_id: o.offerId,
          order_id: o.orderId,
          distance_km: o.distanceKm,
          is_batched: o.isBatched,
          expires_at: o.expiresAt,
        }));

      res.json({ offers });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRoles('rider', 'admin'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const riderId = String(req.params.id);
      const offerId = String(req.params.offerId);
      assertRiderAccess(req, riderId);

      const { order, offer, rider } = await dispatchWorker.acceptOffer(riderId, offerId);
      res.json({
        accepted: true,
        offer_id: offer.offerId,
        rider_id: rider.id,
        active_orders_count: rider.activeOrdersCount,
        capacity: rider.capacity,
        order: serializeOrderResponse(order),
      });
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  requireRoles('rider', 'admin'),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const riderId = String(req.params.id);
      const offerId = String(req.params.offerId);
      assertRiderAccess(req, riderId);

      const offer = store.offers.get(offerId);
      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
      }
      if (offer.riderId !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.status}`);
      }

      offer.status = 'REJECTED';
      offer.respondedAt = new Date().toISOString();
      await store.saveOffer(offer);
      await store.enqueueDispatch(offer.orderId);

      res.json({ rejected: true, offer_id: offer.offerId, order_id: offer.orderId });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
