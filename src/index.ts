import fastify, { LogController } from 'fastify';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import helmet from '@fastify/helmet';
// import rateLimit from '@fastify/rate-limit';
import * as puppeteer from 'puppeteer';
import cors from '@fastify/cors';

import './config';
import trace from './trace';
import auth from './auth';
import { BrowserPool } from './browserPool';
import { InFlight } from './inFlight';
import { loadPage } from './loadPage';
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

const launchBrowser = (): Promise<puppeteer.Browser> =>
  puppeteer.launch({
    headless: true,
    args: ['--disable-dev-shm-usage', '--disable-gpu', '--no-sandbox'],
    // Puppeteer turns Chrome's popup blocker off by default. Popups open
    // in new pages that the SSRF request guard is not attached to, and
    // nothing here needs them, so keep the blocker on.
    ignoreDefaultArgs: ['--disable-popup-blocking'],
    // By default Puppeteer kills the browser on these signals, which fails
    // the requests still being served. index.ts drains them first instead.
    handleSIGTERM: false,
    handleSIGINT: false,
    handleSIGHUP: false,
    // Fails calls to a stuck page or browser sooner than the default 180s, as
    // each one holds a slot.
    protocolTimeout: 60 * 1000,
  });

const maxConcurrency = parseInt(process.env.MAX_CONCURRENCY ?? '10', 10);
const maxBrowserUses = parseInt(process.env.BROWSER_MAX_USES ?? '100', 10);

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

  const pool = new BrowserPool({
    launch: launchBrowser,
    maxConcurrency,
    // Callers retry failed requests, so in a burst it is cheaper to let them wait
    // for a slot than to fail them and render again.
    acquireTimeoutMillis: 1000 * 20,
    maxUses: maxBrowserUses,
    isBrowserError: (err) => err instanceof puppeteer.ProtocolError,
    maxConsecutiveFailures: 5,
    onError: (err, msg) => app.log.fatal({ err }, msg),
  });
  const screenshots = new InFlight<
    { type: string; image: Buffer; complete: boolean } | undefined
  >();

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

  app.addHook('onReady', () => pool.warmUp());
  app.addHook('onClose', () => pool.close());

  app.get('/health', { schema: healthCheckSchema }, (req, res) => {
    res.type('application/health+json');
    res.send({ status: 'ok' });
  });

  app.get('/ready', { schema: healthCheckSchema }, (req, res) => {
    const isBusy = pool.saturated;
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
        await pool.use(async (browser) => {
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
            } catch {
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
      await pool.use(async (browser) => {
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
      // A link that is shared widely brings many requests for the same image at
      // once, before any cache has it. Render it once for all of them.
      const shot = await screenshots.run(JSON.stringify(req.body), () =>
        pool.use(async (browser) => {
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

            let pageStatus: number | undefined;
            let complete = true;
            if (req.body.url) {
              await page.setViewport({ width, height, deviceScaleFactor });
              const loaded = await loadPage(page, req.body.url, 10000);
              pageStatus = loaded.status;
              complete = loaded.complete;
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
            if (!element) {
              // The page doesn't exist, so another attempt can't succeed. Callers
              // retry a 500 but not a 404.
              if (pageStatus === 404 || pageStatus === 410) {
                return undefined;
              }
              throw new Error(
                `selector not found on page (status ${pageStatus ?? 'none'})`,
              );
            }
            const buffer = await element.screenshot({
              type: imageType,
              encoding: 'binary',
              // JPEG has no alpha, and asking to omit a background it cannot
              // represent makes Chrome render the transparent areas black.
              omitBackground: imageType === 'png',
              ...(imageType === 'jpeg' && { quality: quality ?? 85 }),
            });
            return {
              type: `image/${imageType}`,
              image: Buffer.from(buffer),
              complete,
            };
          } finally {
            await page.close();
          }
        }),
      );
      if (!shot) {
        return res.status(404).send({ error: 'page not found' });
      }
      if (!shot.complete) {
        req.log.warn({ url: req.body.url }, 'screenshot is missing pictures');
        // The picture may load next time, so callers shouldn't keep this long.
        res.header('cache-control', 'public, max-age=300, s-maxage=300');
      }
      return res.type(shot.type).send(shot.image);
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
      await pool.use(async (browser) => {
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
