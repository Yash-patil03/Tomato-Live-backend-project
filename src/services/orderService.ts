import crypto from 'node:crypto';
import { store } from '../store/dataStore';
import { Order, OrderItem, OrderStatus, Role } from '../types/domain';
import { sha256Hex } from '../utils/crypto';
import { AppError } from '../utils/errors';
import { haversineDistanceKm } from '../utils/geo';
import { trackingService } from './trackingService';

const LEGAL_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export interface CreateOrderInput {
  restaurantId: string;
  items: OrderItem[];
  deliveryLat: number;
  deliveryLng: number;
}

export function computeCurrentSurgeMultiplier(): number {
  const nowMs = Date.now();
  let activeDemand = 0;
  for (const order of store.orders.values()) {
    if (order.status === 'PLACED' || order.status === 'ACCEPTED' || order.status === 'READY') {
      activeDemand += 1;
    }
  }

  let availableSlots = 0;
  for (const rider of store.riders.values()) {
    if (store.isRiderOnline(rider, nowMs)) {
      availableSlots += Math.max(0, rider.capacity - rider.activeOrdersCount);
    }
  }

  if (availableSlots === 0) {
    return activeDemand > 0 ? 1.75 : 1.0;
  }
  const ratio = activeDemand / availableSlots;
  if (ratio <= 0.7) return 1.0;
  if (ratio <= 1.2) return 1.25;
  if (ratio <= 2.0) return 1.5;
  return 1.8;
}

export async function createOrderWithIdempotency(params: {
  customerId: string;
  idempotencyKey: string | undefined;
  input: CreateOrderInput;
}): Promise<{ statusCode: number; order: Order; replayed: boolean }> {
  const key = params.idempotencyKey?.trim();
  if (!key) {
    throw new AppError(
      400,
      'MISSING_IDEMPOTENCY_KEY',
      'Idempotency-Key header is required when creating an order'
    );
  }

  const requestHash = sha256Hex(JSON.stringify(params.input));
  const existing = await store.getIdempotency(params.customerId, key);
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new AppError(
        409,
        'IDEMPOTENCY_KEY_CONFLICT',
        'Idempotency-Key was already used with a different request payload'
      );
    }
    return {
      statusCode: existing.statusCode,
      order: existing.responseBody as Order,
      replayed: true,
    };
  }

  const restaurant = store.restaurants.get(params.input.restaurantId);
  if (!restaurant) {
    throw new AppError(
      404,
      'RESTAURANT_NOT_FOUND',
      `Restaurant ${params.input.restaurantId} not found`
    );
  }

  const subtotal = Number(
    params.input.items.reduce((sum, item) => sum + item.price * item.quantity, 0).toFixed(2)
  );
  const distanceKm = haversineDistanceKm(
    { lat: restaurant.lat, lng: restaurant.lng },
    { lat: params.input.deliveryLat, lng: params.input.deliveryLng }
  );
  const surgeMultiplier = computeCurrentSurgeMultiplier();
  const baseDeliveryFee = Math.max(20, Math.round((15 + distanceKm * 8) * 100) / 100);
  const deliveryFee = Number((baseDeliveryFee * surgeMultiplier).toFixed(2));
  const total = Number((subtotal + deliveryFee).toFixed(2));

  const nowIso = new Date().toISOString();
  const order: Order = {
    id: `ord_${crypto.randomUUID().slice(0, 12)}`,
    customerId: params.customerId,
    restaurantId: restaurant.id,
    riderId: null,
    batchId: null,
    status: 'PLACED',
    paymentStatus: 'PENDING',
    items: params.input.items,
    subtotal,
    surgeMultiplier,
    deliveryFee,
    total,
    deliveryLat: params.input.deliveryLat,
    deliveryLng: params.input.deliveryLng,
    restaurantLat: restaurant.lat,
    restaurantLng: restaurant.lng,
    cancellationReason: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  await store.saveOrder(order);
  await store.appendOrderEvent({
    orderId: order.id,
    type: 'order_placed',
    actorRole: 'customer',
    actorId: params.customerId,
    fromStatus: null,
    toStatus: 'PLACED',
    metadata: { total, surgeMultiplier },
  });

  await store.saveIdempotency({
    key,
    userId: params.customerId,
    requestHash,
    statusCode: 201,
    responseBody: order,
    createdAt: nowIso,
  });

  return { statusCode: 201, order, replayed: false };
}

export async function transitionOrderStatus(params: {
  orderId: string;
  targetStatus: OrderStatus;
  actorRole: Role;
  actorId: string;
  actorEntityId?: string; // riderId or restaurantId from JWT
  reason?: string;
}): Promise<Order> {
  return store.runInOrderLock(async () => {
    const order = store.orders.get(params.orderId);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${params.orderId} not found`);
    }

    // Idempotent ACCEPT when payment webhook already moved PLACED -> ACCEPTED
    if (
      order.status === 'ACCEPTED' &&
      params.targetStatus === 'ACCEPTED' &&
      order.paymentStatus === 'PAID' &&
      (params.actorRole === 'restaurant' || params.actorRole === 'admin')
    ) {
      assertActorAuthorizedForOrder(order, params.actorRole, params.actorId, params.actorEntityId);
      return order;
    }

    const allowed = LEGAL_TRANSITIONS[order.status];
    if (!allowed.includes(params.targetStatus)) {
      throw new AppError(
        409,
        'ILLEGAL_STATE_TRANSITION',
        `Cannot transition order from ${order.status} to ${params.targetStatus}`
      );
    }

    assertActorAuthorizedForTransition(
      order,
      params.targetStatus,
      params.actorRole,
      params.actorId,
      params.actorEntityId
    );

    if (params.targetStatus === 'ACCEPTED' && order.paymentStatus !== 'PAID') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted until payment has succeeded'
      );
    }

    if (params.targetStatus === 'PICKED_UP' && !order.riderId) {
      throw new AppError(
        409,
        'RIDER_NOT_ASSIGNED',
        'Order cannot be picked up before a rider is assigned'
      );
    }

    const prevStatus = order.status;
    const nowIso = new Date().toISOString();
    order.status = params.targetStatus;
    order.updatedAt = nowIso;

    if (params.targetStatus === 'ACCEPTED') order.acceptedAt = nowIso;
    if (params.targetStatus === 'READY') order.readyAt = nowIso;
    if (params.targetStatus === 'PICKED_UP') order.pickedUpAt = nowIso;
    if (params.targetStatus === 'DELIVERED') {
      order.deliveredAt = nowIso;
      if (order.riderId) {
        const rider = store.riders.get(order.riderId);
        if (rider && rider.activeOrdersCount > 0) {
          rider.activeOrdersCount -= 1;
          await store.saveRider(rider);
        }
      }
    }
    if (params.targetStatus === 'CANCELLED') {
      order.cancelledAt = nowIso;
      order.cancellationReason = params.reason || 'Cancelled by user';
      if (order.riderId) {
        const rider = store.riders.get(order.riderId);
        if (rider && rider.activeOrdersCount > 0) {
          rider.activeOrdersCount -= 1;
          await store.saveRider(rider);
        }
      }
      for (const offer of store.offers.values()) {
        if (offer.orderId === order.id && offer.status === 'PENDING') {
          offer.status = 'CANCELLED';
          offer.respondedAt = nowIso;
          await store.saveOffer(offer);
        }
      }
    }

    await store.saveOrder(order);
    await store.appendOrderEvent({
      orderId: order.id,
      type: `status_${params.targetStatus.toLowerCase()}`,
      actorRole: params.actorRole,
      actorId: params.actorId,
      fromStatus: prevStatus,
      toStatus: params.targetStatus,
      metadata: params.reason ? { reason: params.reason } : undefined,
    });

    if (params.targetStatus === 'READY') {
      // Async queue dispatch — never runs inside the HTTP request!
      await store.enqueueDispatch(order.id);
    }

    trackingService.publishOrderUpdate(order, 'status_changed');
    return order;
  });
}

function assertActorAuthorizedForOrder(
  order: Order,
  role: Role,
  actorId: string,
  actorEntityId?: string
): void {
  if (role === 'admin') return;
  if (role === 'customer' && order.customerId === actorId) return;
  if (role === 'restaurant') {
    const rest = store.restaurants.get(order.restaurantId);
    if (rest && (rest.ownerUserId === actorId || rest.id === actorEntityId)) return;
  }
  if (role === 'rider' && order.riderId && (order.riderId === actorEntityId || order.riderId === actorId)) {
    return;
  }
  throw new AppError(403, 'FORBIDDEN', 'You are not authorized to access or modify this order');
}

function assertActorAuthorizedForTransition(
  order: Order,
  targetStatus: OrderStatus,
  role: Role,
  actorId: string,
  actorEntityId?: string
): void {
  if (role === 'admin') return;

  if (targetStatus === 'CANCELLED') {
    if (role === 'customer') {
      if (order.customerId !== actorId) {
        throw new AppError(403, 'FORBIDDEN', 'Cannot cancel another customer order');
      }
      if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
        throw new AppError(
          409,
          'CANCELLATION_NOT_ALLOWED',
          `Customer cannot cancel order in ${order.status} state`
        );
      }
      return;
    }
    if (role === 'restaurant') {
      const rest = store.restaurants.get(order.restaurantId);
      if (!rest || (rest.ownerUserId !== actorId && rest.id !== actorEntityId)) {
        throw new AppError(403, 'FORBIDDEN', 'Restaurant does not own this order');
      }
      return;
    }
    throw new AppError(403, 'FORBIDDEN', `Role '${role}' cannot cancel orders`);
  }

  if (targetStatus === 'ACCEPTED' || targetStatus === 'READY') {
    if (role !== 'restaurant') {
      throw new AppError(403, 'FORBIDDEN', `Only restaurant or admin can mark order ${targetStatus}`);
    }
    const rest = store.restaurants.get(order.restaurantId);
    if (!rest || (rest.ownerUserId !== actorId && rest.id !== actorEntityId)) {
      throw new AppError(403, 'FORBIDDEN', 'Restaurant does not own this order');
    }
    return;
  }

  if (targetStatus === 'PICKED_UP' || targetStatus === 'DELIVERED') {
    if (role !== 'rider') {
      throw new AppError(403, 'FORBIDDEN', `Only assigned rider or admin can mark order ${targetStatus}`);
    }
    if (!order.riderId || (order.riderId !== actorEntityId && order.riderId !== actorId)) {
      throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can update delivery progress');
    }
    return;
  }
}

export function serializeOrderResponse(order: Order) {
  const snapshot = trackingService.buildSnapshot(order, 'snapshot');
  return {
    id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    total: order.total,
    subtotal: order.subtotal,
    delivery_fee: order.deliveryFee,
    surge_multiplier: order.surgeMultiplier,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    rider_id: order.riderId,
    batch_id: order.batchId,
    items: order.items,
    restaurant_location: { lat: order.restaurantLat, lng: order.restaurantLng },
    delivery_location: { lat: order.deliveryLat, lng: order.deliveryLng },
    rider_location: snapshot.rider_location,
    eta_seconds: snapshot.eta_seconds,
    eta_minutes: snapshot.eta_minutes,
    cancellation_reason: order.cancellationReason ?? null,
    created_at: order.createdAt,
    updated_at: order.updatedAt,
    accepted_at: order.acceptedAt ?? null,
    ready_at: order.readyAt ?? null,
    assigned_at: order.assignedAt ?? null,
    picked_up_at: order.pickedUpAt ?? null,
    delivered_at: order.deliveredAt ?? null,
    cancelled_at: order.cancelledAt ?? null,
  };
}
