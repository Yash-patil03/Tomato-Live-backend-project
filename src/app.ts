import cors from 'cors';
import express, { Request } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { openApiSpec } from './docs/openapi';
import { requestIdMiddleware } from './middleware/requestId';
import authRoutes from './routes/authRoutes';
import evalRoutes from './routes/evalRoutes';
import orderRoutes from './routes/orderRoutes';
import paymentRoutes from './routes/paymentRoutes';
import riderRoutes from './routes/riderRoutes';
import supportRoutes from './routes/supportRoutes';
import { store } from './store/dataStore';
import { errorHandler, notFoundHandler } from './utils/errors';

export function createApp() {
  const app = express();

  app.use(
    helmet({
      contentSecurityPolicy: false, // Allow Swagger UI inline scripts/styles on /docs
    })
  );
  app.use(cors());
  app.use(requestIdMiddleware);

  // Capture raw request bytes for exact HMAC-SHA256 webhook signature verification
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );

  app.get('/', (_req, res) => {
    res.json({
      service: 'Tomato Live Dispatch & Tracking API',
      status: 'running',
      docs: '/docs',
      openapi: '/openapi.json',
      health: '/health',
    });
  });

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      uptime_seconds: Math.round(process.uptime()),
      postgres: Boolean(store.pgPool),
      redis: Boolean(store.redis),
      orders_count: store.orders.size,
      riders_count: store.riders.size,
    });
  });

  app.get('/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/auth', authRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/riders', riderRoutes);
  app.use('/api/payments', paymentRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/eval', evalRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
