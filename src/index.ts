import fastify, { LogController } from 'fastify';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import helmet from '@fastify/helmet';
// import rateLimit from '@fastify/rate-limit';
import * as puppeteer from 'puppeteer';
import * as genericPool from 'generic-pool';
import cors from '@fastify/cors';

import './config';
import trace from './trace';
import auth from './auth';
import {
  scrape,
  scrapeIcon,
  scrapeRssLink,
  scrapeSiteName,
  scrapeDescription,
  scrapeText,
  readRssFeed,
  RSS,
} from './scrape';
import { Pdf, PdfType, Screenshot, ScreenshotType } from './types';
import {
  assertAllowedUrl,
  BlockedDestinationError,
  GuardPageOptions,
  newGuardedPage,
} from './ssrf';

// Serialized by fastify's own fast-json-stringify compiler.
const healthCheck = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
    },
  },
};
const healthCheckSchema = { response: { 200: healthCheck, 503: healthCheck } };

/**
 * Fastify 3's `disableRequestLogging` dropped only the per-request access
 * lines. Fastify 5's also drops the error, 404 and stream logs, so silence just
 * the access lines and keep the rest.
 */
class AccessLogController extends LogController {
  incomingRequest(): void {
    // Not logged.
  }

  requestCompleted(): void {
    // Not logged.
  }
}

interface ScrapeSourceWebsite {
  type: 'website';
  website?: string;
  rss: RSS[];
  logo?: string;
  name?: string;
  description?: string;
  text?: string;
}

interface ScrapeSourceRSS {
  type: 'rss';
  rss: string;
  website: string;
}

interface ScrapeSourceUnavailable {
  type: 'unavailable';
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
type ScrapeSourceResult = ScrapeSourceWebsite | ScrapeSourceUnavailable;
type ScrapeMediumVoters = { voters?: number; failed?: boolean; error?: string };

const scrapeSource = async (
  page: puppeteer.Page,
): Promise<ScrapeSourceWebsite> => {
  const [logo, rss, name, description, text] = await Promise.all([
    scrapeIcon(page),
    scrapeRssLink(page),
    scrapeSiteName(page),
    scrapeDescription(page),
    scrapeText(page),
  ]);
  return {
    type: 'website',
    website: page.url(),
    logo,
    rss,
    name,
    description,
    text,
  };
};

const scrapeMediumVoters = async (
  page: puppeteer.Page,
  res: puppeteer.HTTPResponse,
): Promise<ScrapeMediumVoters> => {
  const status = res.status();
  if (status !== 200) {
    if (status >= 400 && status < 500) {
      return { failed: true, error: '4xx' };
    }
    return { failed: true };
  }
  const state = await page.evaluate(() => window['__APOLLO_STATE__']);
  if (state) {
    const postKeys = Object.keys(state).filter((key) =>
      key.startsWith('Post:'),
    );
    const voters = postKeys
      .map((key) => state[key].clapCount)
      .find((voters) => voters >= 0);
    if (voters >= 0) {
      return {
        voters,
      };
    }
  }
  return { failed: true };
};

const pptrPool = genericPool.createPool(
  {
    create: () =>
      puppeteer.launch({
        headless: true,
        args: ['--disable-dev-shm-usage', '--disable-gpu', '--no-sandbox'],
        // Puppeteer turns Chrome's popup blocker off by default. Popups open
        // in new pages that the SSRF request guard is not attached to, and
        // nothing here needs them, so keep the blocker on.
        ignoreDefaultArgs: ['--disable-popup-blocking'],
      }),
    destroy: (client) => client.close(),
  },
  {
    min: 5,
    max: 15,
    evictionRunIntervalMillis: 1000 * 60,
    acquireTimeoutMillis: 1000 * 10,
    softIdleTimeoutMillis: 1000 * 60 * 5,
  },
);

// Chromium's RSS grows monotonically the longer a browser process lives, even
// when every page is closed. Pooling long-lived browsers (min: 5, never evicted
// below min) therefore leaks memory until the pod is OOMKilled. Recycle each
// browser after a bounded number of uses so a fresh process replaces it before
// it bloats.
const maxBrowserUses = parseInt(process.env.BROWSER_MAX_USES ?? '50', 10);
const browserUses = new WeakMap<puppeteer.Browser, number>();

const acquireAndRelease = async <T>(
  callback: (browser: puppeteer.Browser) => Promise<T>,
): Promise<T> => {
  const browser = await pptrPool.acquire();
  try {
    const result = await callback(browser);
    const uses = (browserUses.get(browser) ?? 0) + 1;
    if (uses >= maxBrowserUses) {
      browserUses.delete(browser);
      // Permanently remove this browser; the pool recreates one to keep `min`.
      await pptrPool.destroy(browser).catch(() => undefined);
    } else {
      browserUses.set(browser, uses);
      await pptrPool.release(browser);
    }
    return result;
  } catch (err) {
    // On failure the browser may be in a bad state — discard it (matches the
    // previous pool.use() behavior) so a fresh process replaces it.
    browserUses.delete(browser);
    await pptrPool.destroy(browser).catch(() => undefined);
    throw err;
  }
};

export interface AppOptions {
  /**
   * Lets the browser reach private and loopback destinations. Tests only (the
   * fixtures are served from localhost); never set in production.
   */
  allowPrivateDestinations?: boolean;
}

export default function app({
  allowPrivateDestinations: allowPrivate = false,
}: AppOptions = {}): FastifyInstance {
  const isProd = process.env.NODE_ENV === 'production';

  const guardFor = (req: FastifyRequest): GuardPageOptions => ({
    allowPrivate,
    onBlocked: (url, reason) =>
      req.log.warn({ url, reason }, 'blocked browser request'),
  });

  /**
   * Rejects the incoming URL with 400 when it points somewhere the scraper
   * must not go. Returns true when the request was rejected. DNS failures are
   * left to the browser (which fails the same way, and the page guard aborts
   * unresolvable hosts anyway) to keep the previous "unavailable" responses.
   */
  const rejectBlockedUrl = async (
    req: FastifyRequest,
    res: FastifyReply,
    url: string,
  ): Promise<boolean> => {
    try {
      await assertAllowedUrl(url, { allowPrivate });
      return false;
    } catch (err) {
      if (err instanceof BlockedDestinationError) {
        req.log.warn({ url, reason: err.reason }, 'rejected url');
        res
          .status(400)
          .send({ error: 'url is not allowed', reason: err.reason });
        return true;
      }
      return false;
    }
  };

  const app = fastify({
    logger: true,
    logController: new AccessLogController(),
    // Fastify 3 took the request id from this header; 5 ignores it by default.
    requestIdHeader: 'request-id',
    trustProxy: isProd,
    // Fastify 4+ adds a HEAD route for every GET by default. Fastify 3 did
    // not, and a HEAD on /scrape/* would run a full browser scrape.
    exposeHeadRoutes: false,
  });
  app.server.keepAliveTimeout = 650 * 1000;

  pptrPool.on('factoryCreateError', (err) => {
    app.log.fatal({ err }, 'failed to create a puppeteer instance');
  });

  pptrPool.on('factoryDestroyError', (err) => {
    app.log.fatal({ err }, 'failed to destroy a puppeteer instance');
  });

  // Pinned to the headers fastify-helmet 5 (helmet 4) sent. Later helmet
  // majors add cross-origin and origin-agent-cluster headers, a form-action
  // CSP directive and a longer HSTS max-age by default.
  app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        blockAllMixedContent: [],
        fontSrc: ["'self'", 'https:', 'data:'],
        frameAncestors: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", 'https:', "'unsafe-inline'"],
        upgradeInsecureRequests: [],
      },
    },
    crossOriginOpenerPolicy: false,
    crossOriginResourcePolicy: false,
    originAgentCluster: false,
    strictTransportSecurity: { maxAge: 15552000, includeSubDomains: true },
  });
  app.register(cors, {
    origin: isProd ? /^(?:https:\/\/)?(?:[\w-]+\.)*daily\.dev$/ : true,
    credentials: true,
    // @fastify/cors 7 allowed these by default; current majors only GET,HEAD,POST.
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
  });
  app.register(trace, { enabled: isProd });
  app.register(auth, { secret: process.env.ACCESS_SECRET });

  app.addHook('onClose', async () => {
    await pptrPool.drain();
    await pptrPool.clear();
  });

  app.get('/health', { schema: healthCheckSchema }, (req, res) => {
    res.type('application/health+json');
    res.send({ status: 'ok' });
  });

  app.get('/ready', { schema: healthCheckSchema }, (req, res) => {
    const isBusy = pptrPool.available === 0;
    res.type('application/health+json');
    if (isBusy) {
      res.status(503).send({ status: 'no available resources' });
    } else {
      res.send({ status: 'ok' });
    }
  });

  // if (process.env.NODE_ENV !== 'test') {
  //   app.register(rateLimit, {
  //     max: 5,
  //     timeWindow: '1 minute',
  //     prefix: '/scrape',
  //   });
  // }

  app.get<{ Querystring: { url?: string } }>(
    '/scrape/source',
    async (req, res) => {
      const { url } = req.query;
      if (!url || !url.length) {
        return res.status(400).send();
      }
      if (await rejectBlockedUrl(req, res, url)) {
        return;
      }
      req.log.info({ url }, 'starting to scrape source');
      try {
        await acquireAndRelease(async (browser) => {
          let data = await scrape(
            url,
            browser,
            async (
              page,
              res,
            ): Promise<ScrapeSourceWebsite | ScrapeSourceRSS> => {
              if (res.status() >= 400) {
                throw new Error('unexpected response');
              }

              page.on('error', (msg) => {
                throw msg;
              });

              const [source, rss] = await Promise.all([
                scrapeSource(page),
                readRssFeed(page, res).catch(() => null),
              ]);
              if (rss) {
                return {
                  type: 'rss',
                  rss: page.url(),
                  website: rss?.meta?.link,
                };
              }
              return source;
            },
            'load',
            guardFor(req),
          );
          if (data.type === 'rss') {
            const url = data.rss;
            try {
              data = await scrape(
                data.website?.split('?')?.[0],
                browser,
                scrapeSource,
                'domcontentloaded',
                guardFor(req),
              );
            } catch (err) {
              data = { type: 'website', rss: [] };
            }
            data.rss = [{ title: 'RSS', url }];
          }
          if (!data.logo) {
            data.logo =
              'https://res.cloudinary.com/daily-now/image/upload/logos/placeholder.jpg';
          }
          res.status(200).send(data);
        });
      } catch (err) {
        req.log.warn({ err, url }, 'failed to scrape');
        res.status(200).send({ type: 'unavailable' });
      }
    },
  );

  app.get<{ Querystring: { url?: string } }>(
    '/scrape/mediumVoters',
    async (req, res) => {
      const { url } = req.query;
      if (!url || !url.length) {
        return res.status(400).send();
      }
      if (await rejectBlockedUrl(req, res, url)) {
        return;
      }
      await acquireAndRelease(async (browser) => {
        const data = await scrape(
          url,
          browser,
          scrapeMediumVoters,
          'load',
          guardFor(req),
        );
        res.status(200).send(data);
      });
    },
  );

  app.post<{ Body: ScreenshotType }>(
    '/screenshot',
    {
      schema: {
        body: Screenshot,
      },
    },
    async (req, res) => {
      if (req.body.url && (await rejectBlockedUrl(req, res, req.body.url))) {
        return;
      }
      await acquireAndRelease(async (browser) => {
        const page = await newGuardedPage(browser, guardFor(req));
        try {
          const {
            width = 1280,
            height = 768,
            deviceScaleFactor = 2,
            imageType = 'png',
            quality,
            keepFonts = false,
          } = req.body;

          if (req.body.url) {
            await page.setViewport({ width, height, deviceScaleFactor });
            await page.goto(req.body.url, {
              waitUntil: 'networkidle0',
              timeout: 10000,
            });
            await page.evaluate((keep) => {
              document.documentElement.style.background = 'transparent';
              if (!keep) {
                document.documentElement.style.fontFamily = "'Roboto'";
              }
            }, keepFonts);
          } else {
            await page.setContent(req.body.content, {
              waitUntil: 'load',
              timeout: 10000,
            });
          }

          const element = await page.$(req.body.selector);
          const buffer = await element.screenshot({
            type: imageType,
            encoding: 'binary',
            // JPEG has no alpha, and asking to omit a background it cannot
            // represent makes Chrome render the transparent areas black.
            omitBackground: imageType === 'png',
            ...(imageType === 'jpeg' && { quality: quality ?? 85 }),
          });
          res.type(`image/${imageType}`).send(Buffer.from(buffer));
        } finally {
          await page.close();
        }
      });
    },
  );

  app.post<{ Body: PdfType }>(
    '/pdf',
    {
      schema: {
        body: Pdf,
      },
    },
    async (req, res) => {
      if (req.body.url && (await rejectBlockedUrl(req, res, req.body.url))) {
        return;
      }
      await acquireAndRelease(async (browser) => {
        const page = await newGuardedPage(browser, guardFor(req));
        try {
          if (req.body.url) {
            await page.setViewport({
              width: 2480,
              height: 1395,
              deviceScaleFactor: 2,
            });
            await page.goto(req.body.url, {
              waitUntil: 'networkidle2',
              timeout: 10000,
            });
          } else {
            await page.setContent(req.body.content, {
              waitUntil: 'load',
              timeout: 10000,
            });
          }

          const buffer = await page.pdf({
            scale: 2,
            timeout: 10000,
            width: 2480,
            height: 3508,
          });
          res.type('application/pdf').send(Buffer.from(buffer));
        } finally {
          await page.close();
        }
      });
    },
  );

  return app;
}
