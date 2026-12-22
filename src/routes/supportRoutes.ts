import { Router } from 'express';
import { z } from 'zod';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { askSupportAssistant } from '../services/supportService';
import { store } from '../store/dataStore';
import { AppError } from '../utils/errors';

const router = Router();

const supportAskSchema = z.object({
  order_id: z.string().min(1).optional(),
  orderId: z.string().min(1).optional(),
  question: z.string().min(1).max(1000).optional(),
  message: z.string().min(1).max(1000).optional(),
});

router.post(
  '/ask',
  authenticate,
  rateLimit({ bucket: 'support_ask', maxRequests: 60, windowMs: 60_000 }),
  async (req: AuthenticatedRequest, res, next) => {
    try {
      const body = supportAskSchema.parse(req.body);
      const orderId = body.order_id || body.orderId;
      const question = body.question || body.message;
      if (!orderId || !question) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'Both order_id and question are required'
        );
      }

      const order = store.orders.get(orderId);
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
      }

      if (req.user!.role === 'customer' && order.customerId !== req.user!.sub) {
        throw new AppError(403, 'FORBIDDEN', 'You can only ask support about your own orders');
      }

      const result = await askSupportAssistant({ orderId, question });
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
