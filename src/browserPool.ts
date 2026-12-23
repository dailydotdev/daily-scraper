import * as puppeteer from 'puppeteer';

export interface BrowserPoolOptions {
  launch: () => Promise<puppeteer.Browser>;
  /** Requests served at the same time; the rest wait for a slot. */
  maxConcurrency: number;
  /** How long a request waits for a slot before it fails. */
  acquireTimeoutMillis: number;
  /** Requests a browser serves before a fresh process replaces it. */
  maxUses: number;
  /**
   * Tells a broken browser from a page that failed on its own (a slow site, a
   * missing element), which says nothing about the browser.
   */
  isBrowserError: (err: unknown) => boolean;
  /** Browser errors in a row after which the browser is replaced. */
  maxConsecutiveFailures: number;
  onError?: (err: unknown, msg: string) => void;
}

interface BrowserEntry {
  browser: Promise<puppeteer.Browser>;
  uses: number;
  active: number;
  failures: number;
}

interface Waiter {
  resolve: () => void;
  timer: NodeJS.Timeout;
}

/**
 * Serves every request from one shared Chrome, with a page per request.
 *
 * A Chrome process tree costs hundreds of MB before it does any work, while a
 * page costs a fraction of that, so one browser with many pages needs far less
 * memory than one browser per request.
 *
 * Chrome's memory grows the longer it lives, so after `maxUses` requests the
 * browser is retired: new requests go to a fresh one and the old one closes
 * when its last request finishes.
 */
export class BrowserPool {
  private current?: BrowserEntry;
  private readonly retired = new Set<BrowserEntry>();
  private readonly waiters: Waiter[] = [];
  private active = 0;

  constructor(private readonly opts: BrowserPoolOptions) {}

  /** True when a new request would have to wait behind a full queue. */
  get saturated(): boolean {
    return this.waiters.length >= this.opts.maxConcurrency;
  }

  /** Launches the browser ahead of the first request. */
  async warmUp(): Promise<void> {
    await this.getEntry().browser;
  }

  async use<T>(callback: (browser: puppeteer.Browser) => Promise<T>) {
    await this.acquireSlot();
    try {
      return await this.run(callback);
    } finally {
      this.releaseSlot();
    }
  }

  /** Closes every browser. Call once no more requests are coming in. */
  async close(): Promise<void> {
    if (this.current) {
      this.retire(this.current);
    }
    await Promise.all([...this.retired].map((entry) => this.destroy(entry)));
  }

  private async run<T>(
    callback: (browser: puppeteer.Browser) => Promise<T>,
  ): Promise<T> {
    const entry = this.getEntry();
    entry.uses += 1;
    entry.active += 1;
    if (entry.uses >= this.opts.maxUses) {
      this.replace(entry);
    }
    try {
      const result = await callback(await entry.browser);
      entry.failures = 0;
      return result;
    } catch (err) {
      if (this.opts.isBrowserError(err)) {
        entry.failures += 1;
        if (entry.failures >= this.opts.maxConsecutiveFailures) {
          this.replace(entry);
        }
      }
      throw err;
    } finally {
      entry.active -= 1;
      if (entry.active === 0 && this.retired.has(entry)) {
        void this.destroy(entry);
      }
    }
  }

  private getEntry(): BrowserEntry {
    if (!this.current) {
      const entry: BrowserEntry = {
        browser: this.opts.launch(),
        uses: 0,
        active: 0,
        failures: 0,
      };
      this.current = entry;
      entry.browser.then(
        // A crashed browser must not receive new requests.
        (browser) => browser.once('disconnected', () => this.drop(entry)),
        (err) => {
          this.drop(entry);
          this.opts.onError?.(err, 'failed to create a puppeteer instance');
        },
      );
    }
    return this.current;
  }

  /** Stops sending new requests to the browser. */
  private retire(entry: BrowserEntry): void {
    if (this.current === entry) {
      this.current = undefined;
      this.retired.add(entry);
    }
  }

  /** Retires the browser and launches the next one ahead of its first use. */
  private replace(entry: BrowserEntry): void {
    if (this.current === entry) {
      this.retire(entry);
      this.getEntry();
    }
  }

  private drop(entry: BrowserEntry): void {
    if (this.current === entry) {
      this.current = undefined;
    }
    this.retired.delete(entry);
  }

  private async destroy(entry: BrowserEntry): Promise<void> {
    this.retired.delete(entry);
    try {
      await (await entry.browser).close();
    } catch (err) {
      this.opts.onError?.(err, 'failed to destroy a puppeteer instance');
    }
  }

  private acquireSlot(): Promise<void> {
    if (this.active < this.opts.maxConcurrency) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          reject(new Error('timed out waiting for a browser slot'));
        }, this.opts.acquireTimeoutMillis),
      };
      this.waiters.push(waiter);
    });
  }

  private releaseSlot(): void {
    const next = this.waiters.shift();
    if (next) {
      // The slot passes straight to the next request, so `active` is unchanged.
      clearTimeout(next.timer);
      next.resolve();
    } else {
      this.active -= 1;
    }
  }
}
