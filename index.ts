import appFunc from './src';

const app = appFunc();
app
  .listen({ port: parseInt(process.env.PORT) || 3000, host: '0.0.0.0' })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
