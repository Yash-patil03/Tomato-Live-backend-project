import { env } from '../config/env';
import { store } from '../store/dataStore';
import { DispatchOffer, Order } from '../types/domain';
import { directionCosineSimilarity, haversineDistanceKm } from '../utils/geo';
import { trackingService } from './trackingService';

const SEARCH_RADII_KM = [3, 6, 12, 25, 50];

class DispatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private processing = false;
  private readonly retryRoundExclusions = new Map<string, Set<string>>();

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, env.dispatchPollIntervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public clearExclusions(): void {
    this.retryRoundExclusions.clear();
  }

  /**
   * Executes one background cycle:
   * 1) Expires any PENDING offers past DISPATCH_OFFER_TIMEOUT_MS (30s) and re-queues those orders
   * 2) Processes queued READY orders asynchronously (never inside HTTP handler)
   */
  public async tick(nowMs = Date.now()): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      await this.expireTimedOutOffers(nowMs);
      await store.pruneOfflineRiders(nowMs);

      // Drain up to 50 queued dispatch items per tick to sustain high throughput (300+ orders/2min)
      for (let i = 0; i < 50; i++) {
        const orderId = await store.dequeueDispatch();
        if (!orderId) break;
        await this.dispatchSingleOrder(orderId, nowMs);
      }
    } catch (err) {
      if (env.nodeEnv !== 'test') {
        console.error('[DispatchWorker]', err);
      }
    } finally {
      this.processing = false;
    }
  }

  public async expireTimedOutOffers(nowMs = Date.now()): Promise<number> {
    let expiredCount = 0;
    const nowIso = new Date(nowMs).toISOString();

    for (const offer of store.offers.values()) {
      if (offer.status === 'PENDING' && new Date(offer.expiresAt).getTime() <= nowMs) {
        offer.status = 'EXPIRED';
        offer.respondedAt = nowIso;
        await store.saveOffer(offer);
        expiredCount += 1;

        const excluded = this.retryRoundExclusions.get(offer.orderId) || new Set<string>();
        excluded.add(offer.riderId);
        this.retryRoundExclusions.set(offer.orderId, excluded);

        const order = store.orders.get(offer.orderId);
        if (order && order.status === 'READY' && order.riderId === null) {
          await store.appendOrderEvent({
            orderId: order.id,
            type: 'dispatch_offer_expired',
            actorRole: 'system',
            actorId: 'dispatch-worker',
            fromStatus: order.status,
            toStatus: order.status,
            metadata: { offer_id: offer.offerId, rider_id: offer.riderId, attempt: offer.attempt },
          });
          await store.enqueueDispatch(order.id);
        }
      }
    }
    return expiredCount;
  }

  public async dispatchSingleOrder(orderId: string, nowMs = Date.now()): Promise<DispatchOffer | null> {
    const order = store.orders.get(orderId);
    if (!order || order.status !== 'READY' || order.riderId !== null) {
      return null;
    }

    // Check if there is already an active PENDING offer
    for (const existing of store.offers.values()) {
      if (
        existing.orderId === orderId &&
        existing.status === 'PENDING' &&
        new Date(existing.expiresAt).getTime() > nowMs
      ) {
        return existing;
      }
    }

    const excluded = this.retryRoundExclusions.get(orderId) || new Set<string>();
    let selectedCandidate: { riderId: string; distanceKm: number; isBatched: boolean } | null = null;

    for (const radiusKm of SEARCH_RADII_KM) {
      const candidates = await store.findNearestAvailableRiders(
        order.restaurantLat,
        order.restaurantLng,
        radiusKm,
        excluded,
        nowMs
      );
      if (candidates.length === 0) continue;

      // Score candidates: nearest distance, load balance across pending offers, + route batching bonus
      const scored = candidates.map((c) => {
        const batchMatch = this.canBatchWithActiveOrder(c.rider.id, order);
        const loadPenalty = (c.rider.activeOrdersCount + c.pendingOffersCount) * 0.6;
        const batchDiscount = batchMatch ? -1.5 : 0;
        const score = c.distanceKm + loadPenalty + batchDiscount;
        return {
          riderId: c.rider.id,
          distanceKm: c.distanceKm,
          isBatched: batchMatch,
          score,
        };
      });

      scored.sort((a, b) => a.score - b.score);
      selectedCandidate = scored[0];
      break;
    }

    if (!selectedCandidate) {
      // If we excluded riders in previous timeouts and found no one else, reset exclusion round and retry later
      if (excluded.size > 0) {
        this.retryRoundExclusions.delete(orderId);
      }
      await store.appendOrderEvent({
        orderId: order.id,
        type: 'dispatch_no_rider_found',
        actorRole: 'system',
        actorId: 'dispatch-worker',
        fromStatus: order.status,
        toStatus: order.status,
      });
      // Re-enqueue after brief delay so order is not dropped during transient capacity crunch
      setTimeout(() => {
        const current = store.orders.get(orderId);
        if (current && current.status === 'READY' && current.riderId === null) {
          void store.enqueueDispatch(orderId);
        }
      }, 400).unref?.();
      return null;
    }

    const previousAttempts = Array.from(store.offers.values()).filter(
      (o) => o.orderId === orderId
    ).length;

    const offer = await store.createOfferAtomically({
      orderId,
      riderId: selectedCandidate.riderId,
      attempt: previousAttempts + 1,
      distanceKm: selectedCandidate.distanceKm,
      isBatched: selectedCandidate.isBatched,
      ttlMs: env.dispatchOfferTimeoutMs,
    });

    if (offer) {
      await store.appendOrderEvent({
        orderId: order.id,
        type: 'dispatch_offer_created',
        actorRole: 'system',
        actorId: 'dispatch-worker',
        fromStatus: order.status,
        toStatus: order.status,
        metadata: {
          offer_id: offer.offerId,
          rider_id: offer.riderId,
          distance_km: offer.distanceKm,
          is_batched: offer.isBatched,
          attempt: offer.attempt,
        },
      });
    }

    return offer;
  }

  /**
   * Bonus: Checks whether a rider with 1 active order can efficiently batch a 2nd order on the same route.
   */
  private canBatchWithActiveOrder(riderId: string, candidateOrder: Order): boolean {
    const activeOrders = Array.from(store.orders.values()).filter(
      (o) =>
        o.riderId === riderId &&
        o.id !== candidateOrder.id &&
        (o.status === 'READY' || o.status === 'PICKED_UP')
    );
    if (activeOrders.length !== 1) return false;

    const existing = activeOrders[0];
    const pickupGapKm = haversineDistanceKm(
      { lat: existing.restaurantLat, lng: existing.restaurantLng },
      { lat: candidateOrder.restaurantLat, lng: candidateOrder.restaurantLng }
    );
    if (pickupGapKm > 2.5) return false;

    const cosSim = directionCosineSimilarity(
      { lat: existing.restaurantLat, lng: existing.restaurantLng },
      { lat: existing.deliveryLat, lng: existing.deliveryLng },
      { lat: candidateOrder.deliveryLat, lng: candidateOrder.deliveryLng }
    );
    return cosSim >= 0.45;
  }

  public async acceptOffer(riderId: string, offerId: string) {
    const result = await store.acceptOfferAtomically(riderId, offerId);
    await store.appendOrderEvent({
      orderId: result.order.id,
      type: 'dispatch_offer_accepted',
      actorRole: 'rider',
      actorId: riderId,
      fromStatus: result.order.status,
      toStatus: result.order.status,
      metadata: {
        offer_id: offerId,
        rider_id: riderId,
        batch_id: result.order.batchId,
      },
    });
    trackingService.publishOrderUpdate(result.order, 'rider_assigned');
    return result;
  }
}

export const dispatchWorker = new DispatchWorker();
