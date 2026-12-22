export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REJECTED' | 'CANCELLED';

export type DelayReasonCode =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_ACCEPT_DELAY'
  | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'OFFER_TIMEOUT_REASSIGNING'
  | 'RIDER_OFFLINE'
  | 'IN_TRANSIT_SLOW'
  | 'CANCELLED';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  passwordHash: string;
  createdAt: string;
}

export interface Restaurant {
  id: string;
  ownerUserId: string;
  name: string;
  lat: number;
  lng: number;
  createdAt: string;
}

export interface Rider {
  id: string;
  userId: string;
  name: string;
  capacity: number;
  activeOrdersCount: number;
  lat: number | null;
  lng: number | null;
  speedKmh: number;
  lastSeenAt: number | null; // epoch ms
  online: boolean;
  createdAt: string;
}

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface Order {
  id: string;
  customerId: string;
  restaurantId: string;
  riderId: string | null;
  batchId: string | null;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  items: OrderItem[];
  subtotal: number;
  surgeMultiplier: number;
  deliveryFee: number;
  total: number;
  deliveryLat: number;
  deliveryLng: number;
  restaurantLat: number;
  restaurantLng: number;
  cancellationReason?: string | null;
  createdAt: string;
  updatedAt: string;
  acceptedAt?: string | null;
  readyAt?: string | null;
  assignedAt?: string | null;
  pickedUpAt?: string | null;
  deliveredAt?: string | null;
  cancelledAt?: string | null;
}

export interface DispatchOffer {
  offerId: string;
  orderId: string;
  riderId: string;
  status: OfferStatus;
  attempt: number;
  distanceKm: number;
  isBatched: boolean;
  createdAt: string;
  expiresAt: string;
  respondedAt?: string | null;
}

export interface OrderEvent {
  id: string;
  orderId: string;
  type: string;
  actorRole: Role | 'system' | 'payment';
  actorId: string;
  fromStatus?: OrderStatus | null;
  toStatus?: OrderStatus | null;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface IdempotencyRecord {
  key: string;
  userId: string;
  requestHash: string;
  statusCode: number;
  responseBody: unknown;
  createdAt: string;
}

export interface WebhookEventRecord {
  id: string;
  type: string;
  orderId: string;
  processedAt: string;
}

export interface TrackingSnapshot {
  event: 'snapshot' | 'status_changed' | 'rider_assigned' | 'location_updated';
  order_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  rider_online: boolean;
  rider_location: LatLng | null;
  restaurant_location: LatLng;
  delivery_location: LatLng;
  distance_km: number | null;
  eta_seconds: number | null;
  eta_minutes: number | null;
  surge_multiplier: number;
  batch_id: string | null;
  updated_at: string;
}
