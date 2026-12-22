import { Response } from 'express';
import { store } from '../store/dataStore';
import { Order, TrackingSnapshot } from '../types/domain';
import { computeEta, haversineDistanceKm } from '../utils/geo';

interface SseClient {
  res: Response;
  heartbeatTimer: NodeJS.Timeout;
}

class TrackingService {
  private readonly subscribers = new Map<string, Set<SseClient>>();

  public buildSnapshot(
    order: Order,
    event: TrackingSnapshot['event'] = 'snapshot'
  ): TrackingSnapshot {
    const rider = order.riderId ? store.riders.get(order.riderId) : undefined;
    const riderOnline = rider ? store.isRiderOnline(rider) : false;
    const riderLocation =
      rider && rider.lat !== null && rider.lng !== null
        ? { lat: rider.lat, lng: rider.lng }
        : null;

    let distanceKm: number | null = null;
    let etaSeconds: number | null = null;
    let etaMinutes: number | null = null;

    if (order.status === 'DELIVERED') {
      distanceKm = 0;
      etaSeconds = 0;
      etaMinutes = 0;
    } else if (order.status === 'CANCELLED') {
      distanceKm = null;
      etaSeconds = null;
      etaMinutes = null;
    } else {
      const restLoc = { lat: order.restaurantLat, lng: order.restaurantLng };
      const dropLoc = { lat: order.deliveryLat, lng: order.deliveryLng };
      const restToDropKm = haversineDistanceKm(restLoc, dropLoc);
      const speed = rider?.speedKmh ?? 25;

      if (order.status === 'PICKED_UP' && riderLocation) {
        distanceKm = Number(haversineDistanceKm(riderLocation, dropLoc).toFixed(3));
        const eta = computeEta(distanceKm, speed, 0);
        etaSeconds = eta.etaSeconds;
        etaMinutes = eta.etaMinutes;
      } else if (riderLocation) {
        const riderToRestKm = haversineDistanceKm(riderLocation, restLoc);
        distanceKm = Number((riderToRestKm + restToDropKm).toFixed(3));
        const prepBuffer = order.status === 'READY' ? 60 : 300;
        const eta = computeEta(distanceKm, speed, prepBuffer);
        etaSeconds = eta.etaSeconds;
        etaMinutes = eta.etaMinutes;
      } else {
        distanceKm = Number(restToDropKm.toFixed(3));
        const prepBuffer = order.status === 'READY' ? 240 : 600;
        const eta = computeEta(distanceKm, 25, prepBuffer);
        etaSeconds = eta.etaSeconds;
        etaMinutes = eta.etaMinutes;
      }
    }

    return {
      event,
      order_id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      rider_id: order.riderId,
      rider_online: riderOnline,
      rider_location: riderLocation,
      restaurant_location: { lat: order.restaurantLat, lng: order.restaurantLng },
      delivery_location: { lat: order.deliveryLat, lng: order.deliveryLng },
      distance_km: distanceKm,
      eta_seconds: etaSeconds,
      eta_minutes: etaMinutes,
      surge_multiplier: order.surgeMultiplier,
      batch_id: order.batchId,
      updated_at: new Date().toISOString(),
    };
  }

  public subscribe(order: Order, res: Response): () => void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const heartbeatTimer = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 15000);
    heartbeatTimer.unref?.();

    const client: SseClient = { res, heartbeatTimer };
    const set = this.subscribers.get(order.id) || new Set<SseClient>();
    set.add(client);
    this.subscribers.set(order.id, set);

    // Push initial snapshot immediately
    this.sendToClient(client, this.buildSnapshot(order, 'snapshot'));

    return () => {
      clearInterval(client.heartbeatTimer);
      const current = this.subscribers.get(order.id);
      if (current) {
        current.delete(client);
        if (current.size === 0) {
          this.subscribers.delete(order.id);
        }
      }
    };
  }

  public publishOrderUpdate(
    order: Order,
    event: TrackingSnapshot['event']
  ): void {
    const clients = this.subscribers.get(order.id);
    if (!clients || clients.size === 0) return;

    const payload = this.buildSnapshot(order, event);
    for (const client of clients) {
      this.sendToClient(client, payload);
    }
  }

  public publishRiderLocationUpdate(riderId: string): void {
    for (const order of store.orders.values()) {
      if (
        order.riderId === riderId &&
        order.status !== 'DELIVERED' &&
        order.status !== 'CANCELLED'
      ) {
        this.publishOrderUpdate(order, 'location_updated');
      }
    }
  }

  private sendToClient(client: SseClient, snapshot: TrackingSnapshot): void {
    if (client.res.writableEnded) return;
    client.res.write(`event: ${snapshot.event}\n`);
    client.res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  }
}

export const trackingService = new TrackingService();
