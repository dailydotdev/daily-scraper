import { EventEmitter } from 'events';
import * as puppeteer from 'puppeteer';
import {
  assertAllowedUrl,
  BlockedDestinationError,
  guardPage,
  handleInterceptedRequest,
  LookupFn,
} from '../src/ssrf';

const resolvesTo =
  (...addresses: string[]): LookupFn =>
  async () =>
    addresses.map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    }));

const publicLookup = resolvesTo('93.184.215.14');

const failingLookup: LookupFn = async () => {
  throw new Error('lookup should not be called');
};

const expectBlocked = async (
  url: string,
  lookup: LookupFn = failingLookup,
): Promise<void> => {
  await expect(assertAllowedUrl(url, { lookup })).rejects.toBeInstanceOf(
    BlockedDestinationError,
  );
};

describe('assertAllowedUrl', () => {
  it.each([
    'file:///etc/passwd',
    'ftp://example.com/file',
    'gopher://example.com/',
    'javascript:alert(1)',
    'data:text/html,<h1>hi</h1>',
    'chrome://settings',
    'not a url',
    '',
  ])('should block non-http(s) or invalid url %s', async (url) => {
    await expectBlocked(url);
  });

  it.each([
    'http://localhost/',
    'http://LOCALHOST./',
    'http://localhost:6789/',
    'http://foo.localhost/',
    'http://metadata/computeMetadata/v1/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://Metadata.Google.Internal./computeMetadata/v1/',
    'http://anything.internal/',
    'http://printer.local/',
    'http://daily-api.default.svc/',
    'http://daily-api.default.svc.cluster.local/',
    'http://scraper/',
  ])('should block internal hostname %s', async (url) => {
    await expectBlocked(url);
  });

  it.each([
    // loopback 127/8
    'http://127.0.0.1/',
    'http://127.1.2.3:8080/',
    // 0.0.0.0/8
    'http://0.0.0.0/',
    'http://0.1.2.3/',
    // RFC1918
    'http://10.0.0.1/',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://192.168.1.1/',
    // link-local and the metadata server
    'http://169.254.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    // CGNAT
    'http://100.64.0.1/',
    'http://100.127.255.255/',
    // multicast, broadcast, reserved
    'http://224.0.0.1/',
    'http://239.255.255.250/',
    'http://255.255.255.255/',
    'http://240.0.0.1/',
    'http://192.0.2.1/',
    'http://198.18.0.1/',
    // IPv6
    'http://[::1]/',
    'http://[::]/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://[fe80::1]/',
    'http://[ff02::1]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::a9fe:a9fe]/',
    // IPv4-mapped IPv6
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[0:0:0:0:0:ffff:c0a8:0101]/',
    // decimal, octal and hex IPv4 forms
    'http://2130706433/',
    'http://2852039166/',
    'http://0177.0.0.1/',
    'http://0251.0376.0251.0376/',
    'http://0x7f000001/',
    'http://0x7f.1/',
    'http://0xa9.0xfe.0xa9.0xfe/',
    'http://127.1/',
  ])('should block private or reserved IP %s', async (url) => {
    await expectBlocked(url);
  });

  it.each([
    ['private IPv4', ['10.1.2.3']],
    ['metadata IP', ['169.254.169.254']],
    ['loopback', ['127.0.0.1']],
    ['IPv6 loopback', ['::1']],
    ['IPv6 unique local', ['fd00::1']],
    ['IPv4-mapped metadata', ['::ffff:169.254.169.254']],
    ['one private record among public ones', ['93.184.215.14', '10.0.0.5']],
    ['a private AAAA next to a public A', ['93.184.215.14', 'fe80::1%eth0']],
  ])(
    'should block a hostname that resolves to %s',
    async (_, addresses: string[]) => {
      await expectBlocked(
        'https://rebind.example.com/',
        resolvesTo(...addresses),
      );
    },
  );

  it('should check every resolved record of the hostname', async () => {
    const lookup = jest.fn(resolvesTo('93.184.215.14', '192.168.0.10'));
    await expectBlocked('https://example.com/', lookup);
    expect(lookup).toHaveBeenCalledWith('example.com');
  });

  it('should allow a public URL', async () => {
    const lookup = jest.fn(
      resolvesTo('93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'),
    );
    await expect(
      assertAllowedUrl('https://example.com/blog?x=1', { lookup }),
    ).resolves.toBeUndefined();
    expect(lookup).toHaveBeenCalledWith('example.com');
  });

  it.each([
    'http://8.8.8.8/',
    'https://[2606:4700:4700::1111]/',
    'http://172.32.0.1/',
    'http://100.128.0.1/',
  ])('should allow public IP literal %s without a lookup', async (url) => {
    await expect(
      assertAllowedUrl(url, { lookup: failingLookup }),
    ).resolves.toBeUndefined();
  });

  it('should surface DNS failures as regular errors', async () => {
    const lookup: LookupFn = async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    };
    const promise = assertAllowedUrl('https://nope.example.com/', { lookup });
    await expect(promise).rejects.toThrow('ENOTFOUND');
    await expect(promise).rejects.not.toBeInstanceOf(BlockedDestinationError);
  });

  it('should skip host checks but keep the scheme check when private destinations are allowed', async () => {
    await expect(
      assertAllowedUrl('http://localhost:6789/', {
        allowPrivate: true,
        lookup: failingLookup,
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertAllowedUrl('file:///etc/passwd', { allowPrivate: true }),
    ).rejects.toBeInstanceOf(BlockedDestinationError);
  });
});

type MockRequest = puppeteer.HTTPRequest & {
  abort: jest.Mock;
  continue: jest.Mock;
};

const mockRequest = (url: string, redirectFrom?: string): MockRequest =>
  ({
    url: () => url,
    isNavigationRequest: () => true,
    redirectChain: () =>
      redirectFrom
        ? [{ url: () => redirectFrom } as puppeteer.HTTPRequest]
        : [],
    abort: jest.fn().mockResolvedValue(undefined),
    continue: jest.fn().mockResolvedValue(undefined),
  } as unknown as MockRequest);

const checkHostWith =
  (lookup: LookupFn) =>
  (url: string): Promise<void> =>
    assertAllowedUrl(url, { lookup });

describe('handleInterceptedRequest', () => {
  it('should abort a redirect to the metadata server', async () => {
    const onBlocked = jest.fn();
    const request = mockRequest(
      'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
      'https://attacker.example.com/redirect',
    );
    await handleInterceptedRequest(
      request,
      checkHostWith(publicLookup),
      onBlocked,
    );
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(request.continue).not.toHaveBeenCalled();
    expect(onBlocked).toHaveBeenCalledWith(
      request.url(),
      'IPv4 linkLocal address',
    );
  });

  it('should abort a redirect to metadata.google.internal', async () => {
    const request = mockRequest(
      'http://metadata.google.internal/computeMetadata/v1/',
      'https://attacker.example.com/redirect',
    );
    await handleInterceptedRequest(request, checkHostWith(publicLookup));
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(request.continue).not.toHaveBeenCalled();
  });

  it('should abort a request to a hostname that resolves to a private IP', async () => {
    const request = mockRequest('https://internal.example.com/frame.html');
    await handleInterceptedRequest(
      request,
      checkHostWith(resolvesTo('10.8.0.12')),
    );
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(request.continue).not.toHaveBeenCalled();
  });

  it('should abort non-http(s) requests', async () => {
    const request = mockRequest('file:///etc/passwd');
    await handleInterceptedRequest(request, checkHostWith(publicLookup));
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient');
  });

  it('should abort quietly when the hostname cannot be resolved', async () => {
    const onBlocked = jest.fn();
    const request = mockRequest('https://gone.example.com/pixel.gif');
    await handleInterceptedRequest(
      request,
      checkHostWith(async () => {
        throw new Error('getaddrinfo ENOTFOUND');
      }),
      onBlocked,
    );
    expect(request.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(onBlocked).not.toHaveBeenCalled();
  });

  it('should continue a public request', async () => {
    const request = mockRequest('https://example.com/style.css');
    await handleInterceptedRequest(request, checkHostWith(publicLookup));
    expect(request.continue).toHaveBeenCalled();
    expect(request.abort).not.toHaveBeenCalled();
  });

  it('should continue data urls without a lookup', async () => {
    const request = mockRequest('data:image/png;base64,AAAA');
    await handleInterceptedRequest(request, checkHostWith(failingLookup));
    expect(request.continue).toHaveBeenCalled();
  });

  it('should not throw when the page is already closed', async () => {
    const request = mockRequest('http://127.0.0.1/');
    request.abort.mockRejectedValue(new Error('Target closed'));
    await expect(
      handleInterceptedRequest(request, checkHostWith(publicLookup)),
    ).resolves.toBeUndefined();
  });
});

describe('guardPage', () => {
  const mockPage = () => {
    const emitter = new EventEmitter();
    const page = {
      setRequestInterception: jest.fn().mockResolvedValue(undefined),
      setBypassServiceWorker: jest.fn().mockResolvedValue(undefined),
      on: (event: string, handler: (...args: unknown[]) => void) =>
        emitter.on(event, handler),
    };
    return { page: page as unknown as puppeteer.Page, raw: page, emitter };
  };

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('should enable request interception and abort a redirect to metadata', async () => {
    const { page, raw, emitter } = mockPage();
    const onBlocked = jest.fn();
    await guardPage(page, { lookup: publicLookup, onBlocked });
    expect(raw.setRequestInterception).toHaveBeenCalledWith(true);
    expect(raw.setBypassServiceWorker).toHaveBeenCalledWith(true);

    const first = mockRequest('https://attacker.example.com/redirect');
    const redirected = mockRequest(
      'http://169.254.169.254/latest/meta-data/',
      'https://attacker.example.com/redirect',
    );
    emitter.emit('request', first);
    emitter.emit('request', redirected);
    await flush();

    expect(first.continue).toHaveBeenCalled();
    expect(redirected.abort).toHaveBeenCalledWith('blockedbyclient');
    expect(redirected.continue).not.toHaveBeenCalled();
    expect(onBlocked).toHaveBeenCalledTimes(1);
  });

  it('should resolve each hostname once per page', async () => {
    const { page, emitter } = mockPage();
    const lookup = jest.fn(publicLookup);
    await guardPage(page, { lookup });

    const requests = [
      mockRequest('https://example.com/'),
      mockRequest('https://example.com/app.js'),
      mockRequest('https://cdn.example.net/img.png'),
    ];
    requests.forEach((request) => emitter.emit('request', request));
    await flush();

    requests.forEach((request) => expect(request.continue).toHaveBeenCalled());
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('should let everything through over http(s) when private destinations are allowed', async () => {
    const { page, emitter } = mockPage();
    await guardPage(page, { allowPrivate: true, lookup: failingLookup });
    const request = mockRequest('http://localhost:6789/');
    emitter.emit('request', request);
    await flush();
    expect(request.continue).toHaveBeenCalled();
  });
});
