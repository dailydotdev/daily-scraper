import * as puppeteer from 'puppeteer';

export interface LoadedPage {
  /** HTTP status of the page, if it answered. */
  status?: number;
  /** False when the page was still loading pictures at the time limit. */
  complete: boolean;
}

/**
 * Opens a page and waits until it stops loading. A page that only has pictures
 * left to load at the time limit counts as opened: one very large picture
 * would otherwise fail it on every attempt. Anything else still loading, such
 * as the page's data, is an error.
 */
export const loadPage = async (
  page: puppeteer.Page,
  url: string,
  timeout: number,
): Promise<LoadedPage> => {
  const pending = new Set<puppeteer.HTTPRequest>();
  let status: number | undefined;
  const onRequest = (req: puppeteer.HTTPRequest) => pending.add(req);
  const onDone = (req: puppeteer.HTTPRequest) => pending.delete(req);
  const onResponse = (res: puppeteer.HTTPResponse) => {
    const req = res.request();
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
      status = res.status();
    }
  };
  page.on('request', onRequest);
  page.on('requestfinished', onDone);
  page.on('requestfailed', onDone);
  page.on('response', onResponse);
  try {
    const res = await page.goto(url, { waitUntil: 'networkidle0', timeout });
    return { status: res?.status(), complete: true };
  } catch (err) {
    const onlyPictures =
      pending.size > 0 &&
      [...pending].every((req) => req.resourceType() === 'image');
    if (err instanceof puppeteer.TimeoutError && onlyPictures) {
      return { status, complete: false };
    }
    throw err;
  } finally {
    page.off('request', onRequest);
    page.off('requestfinished', onDone);
    page.off('requestfailed', onDone);
    page.off('response', onResponse);
  }
};
