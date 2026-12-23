import { promises as dns } from 'dns';
import * as ipaddr from 'ipaddr.js';
import * as puppeteer from 'puppeteer';

/**
 * Server-side request forgery guard.
 *
 * The scrape endpoints take a user supplied URL and load it in a headless
 * browser that runs inside our network. Without a check, that URL (or anything
 * the page loads, redirects to or embeds) can point at the cloud metadata
 * server, cluster services or anything else only reachable from the pod.
 */

export class BlockedDestinationError extends Error {
  constructor(public readonly url: string, public readonly reason: string) {
    super(`destination not allowed: ${reason}`);
    this.name = 'BlockedDestinationError';
  }
}

export type LookupFn = (
  hostname: string,
) => Promise<{ address: string; family: number }[]>;

export interface DestinationOptions {
  /**
   * Skips the hostname and IP checks (the scheme check still applies). Only
   * meant for tests that scrape fixtures served from localhost.
   */
  allowPrivate?: boolean;
  /** DNS lookup, injectable for tests. Defaults to dns.lookup (all records). */
  lookup?: LookupFn;
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

// Schemes the browser resolves locally without touching the network.
const LOCAL_SCHEMES = new Set(['data:', 'blob:', 'about:']);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.internal',
  '.local',
  '.svc',
  '.cluster.local',
];

const defaultLookup: LookupFn = (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true });

const IPV6_GLOBAL_UNICAST = ipaddr.IPv6.parseCIDR('2000::/3');

/**
 * Returns the reason an IP address is not allowed, or undefined when it is a
 * public unicast address. Anything that is not plain public unicast (loopback,
 * private, link-local, CGNAT, multicast, reserved, ...) is rejected.
 */
export const getBlockedIpReason = (ip: string): string | undefined => {
  let addr: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    addr = ipaddr.parse(ip.replace(/^\[|\]$/g, ''));
  } catch {
    return 'invalid IP address';
  }

  if (addr.kind() === 'ipv6') {
    const v6 = addr as ipaddr.IPv6;
    if (v6.isIPv4MappedAddress()) {
      addr = v6.toIPv4Address();
    } else {
      const range = v6.range();
      if (range !== 'unicast') {
        return `IPv6 ${range} address`;
      }
      // Covers what ipaddr.js labels unicast but is not globally routable,
      // e.g. the deprecated IPv4-compatible ::a.b.c.d form.
      if (!v6.match(IPV6_GLOBAL_UNICAST)) {
        return 'IPv6 address outside global unicast';
      }
      return undefined;
    }
  }

  const range = (addr as ipaddr.IPv4).range();
  if (range !== 'unicast') {
    return `IPv4 ${range} address`;
  }
  return undefined;
};

/**
 * Returns the reason a hostname is not allowed by name alone, or undefined.
 */
export const getBlockedHostnameReason = (
  hostname: string,
): string | undefined => {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) {
    return 'empty hostname';
  }
  if (BLOCKED_HOSTNAMES.has(host)) {
    return `hostname ${host}`;
  }
  const suffix = BLOCKED_HOSTNAME_SUFFIXES.find((s) => host.endsWith(s));
  if (suffix) {
    return `hostname suffix ${suffix}`;
  }
  // Single label names (e.g. "scraper", "redis") only resolve through the
  // cluster's search domains, never to a public site.
  if (!host.includes('.')) {
    return 'single label hostname';
  }
  return undefined;
};

const parseUrl = (url: string): URL => {
  try {
    return new URL(url);
  } catch {
    throw new BlockedDestinationError(url, 'invalid URL');
  }
};

const isIpLiteral = (hostname: string): boolean =>
  ipaddr.isValid(hostname.replace(/^\[|\]$/g, ''));

/**
 * Checks a hostname: by name, as an IP literal, and by every A/AAAA record it
 * resolves to. Throws BlockedDestinationError when not allowed. DNS failures
 * are thrown as-is so callers can decide how to treat them.
 */
export const assertAllowedHost = async (
  url: string,
  hostname: string,
  { allowPrivate = false, lookup = defaultLookup }: DestinationOptions = {},
): Promise<void> => {
  if (allowPrivate) {
    return;
  }
  // The WHATWG URL parser already normalised decimal, octal and hex IPv4
  // forms (e.g. http://2130706433/, http://0x7f.1/) into dotted decimal.
  if (isIpLiteral(hostname)) {
    const reason = getBlockedIpReason(hostname);
    if (reason) {
      throw new BlockedDestinationError(url, reason);
    }
    return;
  }

  const hostnameReason = getBlockedHostnameReason(hostname);
  if (hostnameReason) {
    throw new BlockedDestinationError(url, hostnameReason);
  }

  const records = await lookup(hostname);
  if (!records.length) {
    throw new Error(`no DNS records for ${hostname}`);
  }
  for (const { address } of records) {
    const reason = getBlockedIpReason(address);
    if (reason) {
      throw new BlockedDestinationError(url, `resolves to ${reason}`);
    }
  }
};

/**
 * Validates a URL the browser is about to be pointed at: http(s) only, and the
 * host must be public. Throws BlockedDestinationError when not allowed.
 */
export const assertAllowedUrl = async (
  url: string,
  opts: DestinationOptions = {},
): Promise<void> => {
  const parsed = parseUrl(url);
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new BlockedDestinationError(url, `scheme ${parsed.protocol}`);
  }
  await assertAllowedHost(url, parsed.hostname, opts);
};

/**
 * Decides whether a single request made by the browser may go out. Fails
 * closed: DNS errors and unexpected errors abort the request too.
 */
export const handleInterceptedRequest = async (
  request: puppeteer.HTTPRequest,
  checkHost: (url: string, hostname: string) => Promise<void>,
  onBlocked?: (url: string, reason: string) => void,
): Promise<void> => {
  const url = request.url();
  let allowed = false;
  try {
    const parsed = parseUrl(url);
    if (LOCAL_SCHEMES.has(parsed.protocol)) {
      allowed = true;
    } else if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
      throw new BlockedDestinationError(url, `scheme ${parsed.protocol}`);
    } else {
      await checkHost(url, parsed.hostname);
      allowed = true;
    }
  } catch (err) {
    // DNS failures (dead trackers and the like) are aborted quietly; only
    // policy blocks are reported.
    if (err instanceof BlockedDestinationError) {
      onBlocked?.(url, err.reason);
    }
  }

  // The page may already be closed by the time the check finishes, in which
  // case Puppeteer throws; there is nothing left to do then.
  if (!allowed) {
    await request.abort('blockedbyclient').catch(() => undefined);
  } else {
    await request.continue().catch(() => undefined);
  }
};

export interface GuardPageOptions extends DestinationOptions {
  onBlocked?: (url: string, reason: string) => void;
}

/**
 * Turns on request interception so every request the page makes (navigations,
 * redirect hops, iframes, subresources) is checked before it is sent.
 * Must be called before the first navigation.
 */
export const guardPage = async (
  page: puppeteer.Page,
  opts: GuardPageOptions = {},
): Promise<void> => {
  // Resolve each hostname once per page rather than once per request.
  const checks = new Map<string, Promise<void>>();
  const checkHost = (url: string, hostname: string): Promise<void> => {
    let check = checks.get(hostname);
    if (!check) {
      check = assertAllowedHost(url, hostname, opts);
      checks.set(hostname, check);
    }
    return check;
  };

  // Requests handled by a service worker would skip interception.
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    void handleInterceptedRequest(request, checkHost, opts.onBlocked);
  });
};

/**
 * Opens a new page with the SSRF guard applied.
 */
export const newGuardedPage = async (
  browser: puppeteer.Browser,
  opts: GuardPageOptions = {},
): Promise<puppeteer.Page> => {
  // Requests share a browser. Tabs of the same window hide each other, and
  // Chrome pauses rendering in hidden tabs, which stalls screenshots for many
  // seconds. A window per page keeps every page visible.
  const page = await browser.newPage({ type: 'window' });
  // Calls to a crashed page hang until they time out. Closing it fails them
  // right away.
  page.on('error', () => void page.close().catch(() => undefined));
  try {
    await guardPage(page, opts);
  } catch (err) {
    await page.close().catch(() => undefined);
    throw err;
  }
  return page;
};
