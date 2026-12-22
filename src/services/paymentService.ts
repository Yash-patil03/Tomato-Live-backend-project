import { env } from '../config/env';
import { store } from '../store/dataStore';
import { parseAndVerifyWebhookSignature } from '../utils/crypto';
import { AppError } from '../utils/errors';
import { trackingService } from './trackingService';

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount?: number;
  };
}

export async function processPaymentWebhook(params: {
  signatureHeader: string | undefined;
  rawBody: string;
  payload: PaymentWebhookPayload;
}): Promise<{ received: boolean; duplicate: boolean; order_id: string; status: string }> {
  const verification = parseAndVerifyWebhookSignature(
    params.signatureHeader,
    params.rawBody,
    env.webhookSecret,
    env.webhookToleranceSeconds
  );

  if (!verification.valid) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', verification.reason || 'Unauthorized webhook');
  }

  const eventId = params.payload.id;
  const orderId = params.payload.data?.order_id;
  if (!eventId || !orderId) {
    throw new AppError(400, 'INVALID_WEBHOOK_PAYLOAD', 'Webhook payload requires id and data.order_id');
  }

  return store.runInOrderLock(async () => {
    const order = store.orders.get(orderId);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    const isNew = await store.recordWebhookEventIfNew({
      id: eventId,
      type: params.payload.type,
      orderId,
      processedAt: new Date().toISOString(),
    });

    if (!isNew) {
      return {
        received: true,
        duplicate: true,
        order_id: order.id,
        status: order.status,
      };
    }

    if (params.payload.type === 'payment.succeeded') {
      const nowIso = new Date().toISOString();
      order.paymentStatus = 'PAID';
      order.updatedAt = nowIso;

      if (order.status === 'PLACED') {
        order.status = 'ACCEPTED';
        order.acceptedAt = nowIso;
        await store.appendOrderEvent({
          orderId: order.id,
          type: 'payment_succeeded_and_accepted',
          actorRole: 'payment',
          actorId: eventId,
          fromStatus: 'PLACED',
          toStatus: 'ACCEPTED',
          metadata: {
            webhook_id: eventId,
            amount: params.payload.data.amount ?? order.total,
          },
        });
      } else {
        await store.appendOrderEvent({
          orderId: order.id,
          type: 'payment_succeeded',
          actorRole: 'payment',
          actorId: eventId,
          fromStatus: order.status,
          toStatus: order.status,
          metadata: {
            webhook_id: eventId,
            amount: params.payload.data.amount ?? order.total,
          },
        });
      }

      await store.saveOrder(order);
      trackingService.publishOrderUpdate(order, 'status_changed');
    } else if (params.payload.type === 'payment.failed') {
      order.paymentStatus = 'FAILED';
      order.updatedAt = new Date().toISOString();
      await store.saveOrder(order);
      await store.appendOrderEvent({
        orderId: order.id,
        type: 'payment_failed',
        actorRole: 'payment',
        actorId: eventId,
        fromStatus: order.status,
        toStatus: order.status,
        metadata: { webhook_id: eventId },
      });
    }

    return {
      received: true,
      duplicate: false,
      order_id: order.id,
      status: order.status,
    };
  });
}
