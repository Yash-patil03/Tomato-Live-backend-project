import dotenv from 'dotenv';

dotenv.config();

export const env = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  jwtSecret: process.env.JWT_SECRET || 'tomato_live_dev_jwt_secret_key_2026',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '24h',
  webhookSecret: process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  webhookToleranceSeconds: Number(process.env.WEBHOOK_TOLERANCE_SECONDS || 300),
  enableEvalHooks: (process.env.ENABLE_EVAL_HOOKS ?? 'true').toLowerCase() === 'true',
  databaseUrl: process.env.DATABASE_URL || '',
  redisUrl: process.env.REDIS_URL || '',
  dispatchOfferTimeoutMs: Number(process.env.DISPATCH_OFFER_TIMEOUT_MS || 30000),
  dispatchPollIntervalMs: Number(process.env.DISPATCH_POLL_INTERVAL_MS || 150),
  riderOfflineThresholdMs: Number(process.env.RIDER_OFFLINE_THRESHOLD_MS || 60000),
  defaultRiderCapacity: Number(process.env.DEFAULT_RIDER_CAPACITY || 2),
  defaultRiderSpeedKmh: Number(process.env.DEFAULT_RIDER_SPEED_KMH || 25),
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  openaiApiKey: process.env.OPENAI_API_KEY || '',
};
