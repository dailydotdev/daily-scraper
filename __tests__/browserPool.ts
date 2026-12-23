import { EventEmitter } from 'events';
import * as puppeteer from 'puppeteer';
import { BrowserPool, BrowserPoolOptions } from '../src/browserPool';

class FakeBrowser extends EventEmitter {
  close = jest.fn(async () => {
    this.emit('disconnected');
  });
}

const setup = (opts: Partial<BrowserPoolOptions> = {}) => {
  const browsers: FakeBrowser[] = [];
  const launch = jest.fn(async () => {
    const browser = new FakeBrowser();
    browsers.push(browser);
    return browser as unknown as puppeteer.Browser;
  });
  const pool = new BrowserPool({
    launch,
    maxConcurrency: 2,
    acquireTimeoutMillis: 50,
    maxUses: 100,
    isBrowserError: (err) => (err as Error).message === 'failed',
    maxConsecutiveFailures: 3,
    ...opts,
  });
  return { pool, browsers, launch };
};

const deferred = () => {
  let resolve: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const noop = async () => undefined;
const fail = async () => {
  throw new Error('failed');
};

it('should share one browser between concurrent requests', async () => {
  const { pool, launch } = setup();
  const seen = await Promise.all([
    pool.use(async (browser) => browser),
    pool.use(async (browser) => browser),
  ]);
  expect(seen[0]).toBe(seen[1]);
  expect(launch).toHaveBeenCalledTimes(1);
});

it('should queue requests above the concurrency limit', async () => {
  const { pool } = setup({ maxConcurrency: 1, acquireTimeoutMillis: 1000 });
  const first = deferred();
  const order: string[] = [];
  const a = pool.use(async () => {
    await first.promise;
    order.push('a');
  });
  const b = pool.use(async () => order.push('b'));
  await tick();
  expect(pool.saturated).toBe(true);
  first.resolve();
  await Promise.all([a, b]);
  expect(order).toEqual(['a', 'b']);
  expect(pool.saturated).toBe(false);
});

it('should fail a request that waits too long and keep its slot count', async () => {
  const { pool } = setup({ maxConcurrency: 1 });
  const first = deferred();
  const a = pool.use(() => first.promise);
  await expect(pool.use(noop)).rejects.toThrow('timed out waiting');
  first.resolve();
  await a;
  await expect(pool.use(async () => 'ok')).resolves.toEqual('ok');
});

it('should recycle a browser only after its last request finishes', async () => {
  const { pool, browsers, launch } = setup({ maxUses: 2 });
  const slow = deferred();
  const a = pool.use(() => slow.promise);
  await pool.use(noop);
  await tick();
  // The next browser is already up while the old one still serves a request.
  expect(launch).toHaveBeenCalledTimes(2);
  expect(browsers[0].close).not.toHaveBeenCalled();
  await expect(pool.use(async (browser) => browser)).resolves.toBe(browsers[1]);
  slow.resolve();
  await a;
  await tick();
  expect(browsers[0].close).toHaveBeenCalledTimes(1);
  expect(browsers[1].close).not.toHaveBeenCalled();
});

it('should replace the browser after failures in a row', async () => {
  const { pool, browsers } = setup();
  await expect(pool.use(fail)).rejects.toThrow('failed');
  await expect(pool.use(fail)).rejects.toThrow('failed');
  await pool.use(noop);
  await expect(pool.use(fail)).rejects.toThrow('failed');
  await expect(pool.use(fail)).rejects.toThrow('failed');
  expect(browsers).toHaveLength(1);
  await expect(pool.use(fail)).rejects.toThrow('failed');
  await tick();
  expect(browsers).toHaveLength(2);
  expect(browsers[0].close).toHaveBeenCalledTimes(1);
});

it('should keep the browser when pages fail on their own', async () => {
  const { pool, browsers } = setup();
  for (let i = 0; i < 5; i += 1) {
    await expect(
      pool.use(async () => {
        throw new Error('navigation timeout');
      }),
    ).rejects.toThrow('navigation timeout');
  }
  expect(browsers).toHaveLength(1);
});

it('should launch a new browser after a crash', async () => {
  const { pool, browsers } = setup();
  await pool.use(noop);
  browsers[0].emit('disconnected');
  const next = await pool.use(async (browser) => browser);
  expect(browsers).toHaveLength(2);
  expect(next).toBe(browsers[1]);
});

it('should recover from a failed launch', async () => {
  const { pool, launch } = setup();
  launch.mockRejectedValueOnce(new Error('no chrome'));
  await expect(pool.use(noop)).rejects.toThrow('no chrome');
  await expect(pool.use(async () => 'ok')).resolves.toEqual('ok');
});

it('should close every browser', async () => {
  const { pool, browsers } = setup();
  await pool.use(noop);
  await pool.close();
  expect(browsers[0].close).toHaveBeenCalledTimes(1);
});
