import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import * as puppeteer from 'puppeteer';
import { loadPage } from '../src/loadPage';

let browser: puppeteer.Browser;
let server: Server;
let origin: string;

const pages: Record<string, string> = {
  '/done': '<p>done</p>',
  '/picture': '<p>text</p><img src="/never.gif">',
  '/data': '<img src="/never.gif"><script>fetch("/never.json")</script>',
};

beforeAll(async () => {
  browser = await puppeteer.launch({ args: ['--no-sandbox'] });
  server = createServer((req, res) => {
    const path = req.url as string;
    if (path.startsWith('/never')) {
      return; // Never answers.
    }
    res
      .writeHead(pages[path] ? 200 : 404, { 'content-type': 'text/html' })
      .end(pages[path] ?? '<img src="/never.gif">');
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const load = async (path: string) => {
  const page = await browser.newPage();
  try {
    return await loadPage(page, `${origin}${path}`, 1500);
  } finally {
    await page.close();
  }
};

it('should load a page', async () => {
  expect(await load('/done')).toEqual({ status: 200, complete: true });
});

it('should accept a page that only waits for a picture', async () => {
  expect(await load('/picture')).toEqual({ status: 200, complete: false });
});

it('should keep the status of a page that waits for a picture', async () => {
  expect(await load('/missing')).toEqual({ status: 404, complete: false });
});

it('should fail when the page still waits for its data', async () => {
  await expect(load('/data')).rejects.toThrow('Navigation timeout');
});
