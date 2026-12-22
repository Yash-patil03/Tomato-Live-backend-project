import { env } from '../config/env';
import { store } from '../store/dataStore';
import { DelayReasonCode } from '../types/domain';
import { AppError } from '../utils/errors';
import { trackingService } from './trackingService';

export interface SupportToolCallRecord {
  tool: string;
  arguments: Record<string, unknown>;
  result: unknown;
}

export interface DelayClassification {
  code: DelayReasonCode;
  severity: 'none' | 'low' | 'medium' | 'high';
  summary: string;
  metrics: {
    age_seconds: number;
    since_ready_seconds: number | null;
    since_pickup_seconds: number | null;
    expired_offers_count: number;
    no_rider_events_count: number;
    rider_online: boolean | null;
  };
}

export const supportTools = {
  get_order_details(orderId: string) {
    const order = store.orders.get(orderId);
    if (!order) return { found: false, order_id: orderId };
    return {
      found: true,
      id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      total: order.total,
      rider_id: order.riderId,
      restaurant_id: order.restaurantId,
      batch_id: order.batchId,
      surge_multiplier: order.surgeMultiplier,
      created_at: order.createdAt,
      accepted_at: order.acceptedAt ?? null,
      ready_at: order.readyAt ?? null,
      assigned_at: order.assignedAt ?? null,
      picked_up_at: order.pickedUpAt ?? null,
      delivered_at: order.deliveredAt ?? null,
      cancelled_at: order.cancelledAt ?? null,
      cancellation_reason: order.cancellationReason ?? null,
    };
  },

  get_rider_tracking(orderId: string) {
    const order = store.orders.get(orderId);
    if (!order) return { found: false, order_id: orderId };
    const snapshot = trackingService.buildSnapshot(order, 'snapshot');
    const rider = order.riderId ? store.riders.get(order.riderId) : undefined;
    return {
      found: true,
      order_id: order.id,
      rider_id: order.riderId,
      rider_name: rider?.name ?? null,
      rider_online: snapshot.rider_online,
      rider_last_seen_at: rider?.lastSeenAt ? new Date(rider.lastSeenAt).toISOString() : null,
      rider_location: snapshot.rider_location,
      distance_km: snapshot.distance_km,
      eta_seconds: snapshot.eta_seconds,
      eta_minutes: snapshot.eta_minutes,
    };
  },

  get_dispatch_history(orderId: string) {
    const offers = Array.from(store.offers.values())
      .filter((o) => o.orderId === orderId)
      .map((o) => ({
        offer_id: o.offerId,
        rider_id: o.riderId,
        status: o.status,
        attempt: o.attempt,
        distance_km: o.distanceKm,
        is_batched: o.isBatched,
        created_at: o.createdAt,
        expires_at: o.expiresAt,
      }));
    const events = (store.orderEvents.get(orderId) || []).map((e) => ({
      type: e.type,
      from_status: e.fromStatus ?? null,
      to_status: e.toStatus ?? null,
      created_at: e.createdAt,
      metadata: e.metadata ?? null,
    }));
    return {
      order_id: orderId,
      offers,
      events,
    };
  },

  classify_delay_reason(orderId: string): DelayClassification {
    const order = store.orders.get(orderId);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    const nowMs = Date.now();
    const createdMs = new Date(order.createdAt).getTime();
    const readyMs = order.readyAt ? new Date(order.readyAt).getTime() : null;
    const pickupMs = order.pickedUpAt ? new Date(order.pickedUpAt).getTime() : null;
    const ageSeconds = Math.max(0, Math.round((nowMs - createdMs) / 1000));
    const sinceReadySeconds = readyMs !== null ? Math.max(0, Math.round((nowMs - readyMs) / 1000)) : null;
    const sincePickupSeconds =
      pickupMs !== null ? Math.max(0, Math.round((nowMs - pickupMs) / 1000)) : null;

    const offers = Array.from(store.offers.values()).filter((o) => o.orderId === orderId);
    const expiredOffersCount = offers.filter((o) => o.status === 'EXPIRED').length;
    const events = store.orderEvents.get(orderId) || [];
    const noRiderEventsCount = events.filter((e) => e.type === 'dispatch_no_rider_found').length;

    const rider = order.riderId ? store.riders.get(order.riderId) : undefined;
    const riderOnline = rider ? store.isRiderOnline(rider, nowMs) : null;

    const metrics = {
      age_seconds: ageSeconds,
      since_ready_seconds: sinceReadySeconds,
      since_pickup_seconds: sincePickupSeconds,
      expired_offers_count: expiredOffersCount,
      no_rider_events_count: noRiderEventsCount,
      rider_online: riderOnline,
    };

    if (order.status === 'CANCELLED') {
      return {
        code: 'CANCELLED',
        severity: 'none',
        summary: `Order was cancelled (${order.cancellationReason || 'no reason recorded'}).`,
        metrics,
      };
    }

    if (order.status === 'DELIVERED') {
      return {
        code: 'ON_TIME',
        severity: 'none',
        summary: 'Order has been delivered.',
        metrics,
      };
    }

    if (order.status === 'PLACED' && order.paymentStatus !== 'PAID') {
      return {
        code: 'PAYMENT_PENDING',
        severity: ageSeconds > 60 ? 'medium' : 'low',
        summary: 'Order is still PLACED awaiting successful payment confirmation webhook.',
        metrics,
      };
    }

    if (order.status === 'PLACED') {
      return {
        code: 'RESTAURANT_ACCEPT_DELAY',
        severity: ageSeconds > 180 ? 'high' : 'low',
        summary: 'Payment succeeded, awaiting restaurant acceptance.',
        metrics,
      };
    }

    if (order.status === 'ACCEPTED') {
      const sinceAcceptSec = order.acceptedAt
        ? Math.round((nowMs - new Date(order.acceptedAt).getTime()) / 1000)
        : ageSeconds;
      if (sinceAcceptSec > 900) {
        return {
          code: 'KITCHEN_PREP_DELAY',
          severity: 'high',
          summary: `Restaurant accepted ${Math.round(sinceAcceptSec / 60)}m ago and food is still being prepared.`,
          metrics,
        };
      }
      return {
        code: 'ON_TIME',
        severity: 'none',
        summary: 'Restaurant is actively preparing the order.',
        metrics,
      };
    }

    if (order.status === 'READY' && !order.riderId) {
      if (expiredOffersCount > 0) {
        return {
          code: 'OFFER_TIMEOUT_REASSIGNING',
          severity: 'high',
          summary: `${expiredOffersCount} rider offer(s) expired without acceptance; dispatch is reassigning to the next nearest rider.`,
          metrics,
        };
      }
      if (noRiderEventsCount > 0 || (sinceReadySeconds !== null && sinceReadySeconds > 30)) {
        return {
          code: 'NO_RIDER_AVAILABLE',
          severity: 'high',
          summary: 'Order is READY at the restaurant, waiting for an available online rider within capacity.',
          metrics,
        };
      }
      return {
        code: 'ON_TIME',
        severity: 'low',
        summary: 'Order just became READY and dispatch is offering it to nearby riders.',
        metrics,
      };
    }

    if (rider && !riderOnline) {
      return {
        code: 'RIDER_OFFLINE',
        severity: 'high',
        summary: `Assigned rider ${rider.id} has not sent a location ping in over 60 seconds and is marked offline.`,
        metrics,
      };
    }

    if (order.status === 'PICKED_UP' && sincePickupSeconds !== null && sincePickupSeconds > 1200) {
      return {
        code: 'IN_TRANSIT_SLOW',
        severity: 'medium',
        summary: `Rider picked up order ${Math.round(sincePickupSeconds / 60)}m ago; delivery transit is taking longer than expected.`,
        metrics,
      };
    }

    return {
      code: 'ON_TIME',
      severity: 'none',
      summary:
        order.status === 'PICKED_UP'
          ? 'Rider has picked up the order and is en route to delivery.'
          : 'Rider is assigned and heading to the restaurant for pickup.',
      metrics,
    };
  },
};

export async function askSupportAssistant(params: {
  orderId: string;
  question: string;
}): Promise<{
  order_id: string;
  answer: string;
  delay_classification: DelayClassification;
  grounded: true;
  provider: 'gemini' | 'openai' | 'deterministic-tool-agent';
  tool_calls: SupportToolCallRecord[];
}> {
  const order = store.orders.get(params.orderId);
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${params.orderId} not found`);
  }

  // Always execute grounded read tools against real state
  const orderDetails = supportTools.get_order_details(params.orderId);
  const riderTracking = supportTools.get_rider_tracking(params.orderId);
  const dispatchHistory = supportTools.get_dispatch_history(params.orderId);
  const delayClassification = supportTools.classify_delay_reason(params.orderId);

  const toolCalls: SupportToolCallRecord[] = [
    { tool: 'get_order_details', arguments: { order_id: params.orderId }, result: orderDetails },
    { tool: 'get_rider_tracking', arguments: { order_id: params.orderId }, result: riderTracking },
    { tool: 'get_dispatch_history', arguments: { order_id: params.orderId }, result: dispatchHistory },
    {
      tool: 'classify_delay_reason',
      arguments: { order_id: params.orderId },
      result: delayClassification,
    },
  ];

  // Optional LLM synthesis strictly grounded in tool outputs
  if (env.openaiApiKey) {
    const llmAnswer = await tryOpenAiGroundedAnswer(params.question, toolCalls);
    if (llmAnswer) {
      return {
        order_id: params.orderId,
        answer: llmAnswer,
        delay_classification: delayClassification,
        grounded: true,
        provider: 'openai',
        tool_calls: toolCalls,
      };
    }
  }

  if (env.geminiApiKey) {
    const llmAnswer = await tryGeminiGroundedAnswer(params.question, toolCalls);
    if (llmAnswer) {
      return {
        order_id: params.orderId,
        answer: llmAnswer,
        delay_classification: delayClassification,
        grounded: true,
        provider: 'gemini',
        tool_calls: toolCalls,
      };
    }
  }

  // Deterministic grounded synthesizer built purely from tool outputs
  const answer = synthesizeGroundedAnswer(
    params.question,
    orderDetails,
    riderTracking,
    delayClassification
  );

  return {
    order_id: params.orderId,
    answer,
    delay_classification: delayClassification,
    grounded: true,
    provider: 'deterministic-tool-agent',
    tool_calls: toolCalls,
  };
}

function synthesizeGroundedAnswer(
  question: string,
  orderDetails: ReturnType<typeof supportTools.get_order_details>,
  riderTracking: ReturnType<typeof supportTools.get_rider_tracking>,
  delay: DelayClassification
): string {
  const status = (orderDetails as { status: string }).status;
  const paymentStatus = (orderDetails as { payment_status: string }).payment_status;
  const etaMinutes = riderTracking.eta_minutes;
  const riderId = riderTracking.rider_id;
  const riderLoc = riderTracking.rider_location;

  const statusLine = `Order ${riderTracking.order_id} is currently ${status} (payment: ${paymentStatus}).`;
  const riderLine = riderId
    ? riderLoc
      ? `Assigned rider ${riderId} is ${riderTracking.rider_online ? 'online' : 'offline'} at (${riderLoc.lat.toFixed(4)}, ${riderLoc.lng.toFixed(4)}), estimated ETA: ${etaMinutes ?? 'unavailable'} min.`
      : `Assigned rider ${riderId} is ${riderTracking.rider_online ? 'online' : 'offline'}; estimated ETA: ${etaMinutes ?? 'unavailable'} min.`
    : 'No rider is assigned yet.';

  const lowerQ = question.toLowerCase();
  if (lowerQ.includes('late') || lowerQ.includes('delay') || lowerQ.includes('why')) {
    return `${statusLine} Delay reason [${delay.code}]: ${delay.summary} ${riderLine}`;
  }

  return `${statusLine} ${riderLine} Status assessment [${delay.code}]: ${delay.summary}`;
}

async function tryOpenAiGroundedAnswer(
  question: string,
  toolCalls: SupportToolCallRecord[]
): Promise<string | null> {
  try {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0,
        messages: [
          {
            role: 'system',
            content:
              'You are Tomato Live support. Answer ONLY using facts from the provided tool call outputs. Never invent order status, rider IDs, locations, or ETAs.',
          },
          {
            role: 'user',
            content: `Customer question: ${question}\n\nTool call outputs:\n${JSON.stringify(toolCalls)}`,
          },
        ],
      }),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  }
}

async function tryGeminiGroundedAnswer(
  question: string,
  toolCalls: SupportToolCallRecord[]
): Promise<string | null> {
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(env.geminiApiKey)}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: `You are Tomato Live support. Answer ONLY using facts from the provided tool call outputs. Never invent order status, rider IDs, locations, or ETAs.\n\nCustomer question: ${question}\n\nTool call outputs:\n${JSON.stringify(toolCalls)}`,
              },
            ],
          },
        ],
      }),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || null;
  } catch {
    return null;
  }
}
