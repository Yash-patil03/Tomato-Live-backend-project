import { Request, Response, NextFunction, Router } from 'express';
import { z } from 'zod';
import { processPaymentWebhook } from '../services/paymentService';

const router = Router();

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative().optional(),
  }),
});

router.post(
  '/webhook',
  async (
    req: Request & { rawBody?: string },
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const parsed = webhookSchema.parse(req.body);
      const rawBody = req.rawBody ?? JSON.stringify(req.body);
      const signature = req.header('x-signature');

      const result = await processPaymentWebhook({
        signatureHeader: signature,
        rawBody,
        payload: parsed,
      });

      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

export default router;
