import { join } from 'path';
import fastify, { FastifyInstance } from 'fastify';
import fastifyStatic, { SetHeadersResponse } from '@fastify/static';
import { GuardPageOptions } from '../src/ssrf';

// The fixtures are served from localhost, which the SSRF guard blocks.
export const allowLocalhost: GuardPageOptions = { allowPrivate: true };

export const setupStaticServer = async (
  rss?: string,
  index?: string,
): Promise<FastifyInstance> => {
  const app = fastify({ logger: false });
  app.register(fastifyStatic, {
    root: join(__dirname, 'fixture'),
    prefix: '/',
    setHeaders(res: SetHeadersResponse, path: string): void {
      if (rss && path.indexOf(rss) > -1) {
        res.setHeader('content-type', 'application/rss+xml');
      }
    },
  });
  if (rss) {
    app.get('/rss.xml', (req, res) => {
      res.sendFile(rss);
    });
  }
  if (index) {
    app.get('/', (req, res) => {
      res.sendFile(index);
    });
  }
  await app.listen({ port: 6789 });
  return app;
};

// Chrome keeps speculative connections open that never send a request, and
// closing the server waits for every connection, so drop them first.
export const closeStaticServer = (app: FastifyInstance): Promise<void> => {
  app.server.closeAllConnections();
  return app.close();
};
