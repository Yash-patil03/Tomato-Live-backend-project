import { createApp } from './app';
import { env } from './config/env';
import { dispatchWorker } from './services/dispatchWorker';
import { store } from './store/dataStore';

async function bootstrap() {
  await store.init();
  dispatchWorker.start();

  const app = createApp();
  const server = app.listen(env.port, '0.0.0.0', () => {
    console.log(`[Tomato Live] Listening on http://0.0.0.0:${env.port}`);
    console.log(`[Tomato Live] OpenAPI docs at http://localhost:${env.port}/docs`);
    console.log(
      `[Tomato Live] Store mode: pg=${Boolean(store.pgPool)}, redis=${Boolean(store.redis)}, evalHooks=${env.enableEvalHooks}`
    );
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  const shutdown = async () => {
    console.log('[Tomato Live] Shutting down gracefully...');
    dispatchWorker.stop();
    server.close(async () => {
      await store.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('[Tomato Live] Fatal startup error:', err);
  process.exit(1);
});
