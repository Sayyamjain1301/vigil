import { App } from './app.js';
import { loadConfig } from './config.js';
import { buildServer } from './http/server.js';

async function main() {
  const config = loadConfig();
  if (!process.env.JWT_SECRET) console.warn('[vigil] JWT_SECRET not set: using an ephemeral secret, sessions will not survive restarts');
  const app = new App(config);
  const { fastify, router } = await buildServer(app);
  await fastify.listen({ port: config.port, host: config.host });
  app.scheduler.start();
  app.log.info('vigil listening', { port: config.port, db: config.dbPath, publicUrl: config.publicUrl });

  let closing = false;
  const shutdown = async (sig: string) => {
    if (closing) return;
    closing = true;
    app.log.info('shutting down', { sig });
    const force = setTimeout(() => process.exit(1), 15_000);
    force.unref();
    await fastify.close();
    router.limiter.close();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
