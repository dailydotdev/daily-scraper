import appFunc from './src';

const app = appFunc();

// Finish the requests in flight before exiting, so scale-downs, deploys and
// spot evictions don't fail them.
const shutdown = async (signal: string): Promise<void> => {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'failed to shut down cleanly');
    process.exit(1);
  }
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

app
  .listen({ port: parseInt(process.env.PORT) || 3000, host: '0.0.0.0' })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
