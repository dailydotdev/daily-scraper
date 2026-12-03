import * as puppeteer from 'puppeteer';
import { PuppeteerLifeCycleEvent } from 'puppeteer';
import { GuardPageOptions, newGuardedPage } from '../ssrf';

type Scraper<T> = (
  page: puppeteer.Page,
  res: puppeteer.HTTPResponse,
) => Promise<T>;

export async function scrape<T>(
  url: string,
  browser: puppeteer.Browser,
  scraper: Scraper<T>,
  waitUntil: PuppeteerLifeCycleEvent = 'load',
  guard: GuardPageOptions = {},
): Promise<T> {
  const page = await newGuardedPage(browser, guard);
  try {
    const res = await page.goto(url, {
      waitUntil,
      timeout: 20000,
    });
    const ret = await scraper(page, res);
    await page.close();
    return ret;
  } catch (err) {
    await page.close();
    throw err;
  }
}

export * from './icon';
export * from './rss';
export * from './siteName';
export * from './description';
