import { FastifyInstance } from 'fastify';
import * as request from 'supertest';
import { closeStaticServer, setupStaticServer } from './helpers';
import appFunc from '../src';

let fileServer: FastifyInstance;
let app: FastifyInstance;

beforeAll(async () => {
  app = appFunc({ allowPrivateDestinations: true });
  return app.ready();
});

afterEach(() => closeStaticServer(fileServer));

afterAll(() => app.close());

it('should return bad request when url is not provided', async () => {
  fileServer = await setupStaticServer('rss.xml', 'source.html');
  await request(app.server).get('/scrape/source').expect(400);
});

it('should scrape the website for source information', async () => {
  fileServer = await setupStaticServer('rss.xml', 'source.html');
  const res = await request(app.server)
    .get('/scrape/source')
    .query({ url: 'http://localhost:6789/' })
    .expect(200);
  expect(res.body).toMatchSnapshot();
});

it('should scrape even if not all information is available', async () => {
  fileServer = await setupStaticServer('rss.xml', 'partialSource.html');
  const res = await request(app.server)
    .get('/scrape/source')
    .query({ url: 'http://localhost:6789/' })
    .expect(200);
  expect(res.body).toMatchSnapshot();
});

it('should scrape rss feed and crawl the website', async () => {
  fileServer = await setupStaticServer('rss.xml', 'multipleSources.html');
  const res = await request(app.server)
    .get('/scrape/source')
    .query({ url: 'http://localhost:6789/rss.xml' })
    .expect(200);
  expect(res.body).toMatchSnapshot();
});

it('should scrape rss feed even if website is not available', async () => {
  fileServer = await setupStaticServer('rss.xml');
  const res = await request(app.server)
    .get('/scrape/source')
    .query({ url: 'http://localhost:6789/rss.xml' })
    .expect(200);
  expect(res.body).toMatchSnapshot();
});

it('should return 200 even if website is not available', async () => {
  fileServer = await setupStaticServer();
  const res = await request(app.server)
    .get('/scrape/source')
    .query({ url: 'http://localhost:6789/notfound' })
    .expect(200);
  expect(res.body).toMatchSnapshot();
});

it('should return the number of voters', async () => {
  fileServer = await setupStaticServer();
  const res = await request(app.server)
    .get('/scrape/mediumVoters')
    .query({ url: 'http://localhost:6789/mediumVoters.html' })
    .expect(200);
  expect(res.body).toEqual({ voters: 16 });
});

it('should return failed response when cannot find the number of voters', async () => {
  fileServer = await setupStaticServer();
  const res = await request(app.server)
    .get('/scrape/mediumVoters')
    .query({ url: 'http://localhost:6789/noMediumVoters.html' })
    .expect(200);
  expect(res.body).toEqual({ failed: true });
});

it('should indicate that the medium article does not exist', async () => {
  fileServer = await setupStaticServer();
  const res = await request(app.server)
    .get('/scrape/mediumVoters')
    .query({ url: 'http://localhost:6789/notfound.html' })
    .expect(200);
  expect(res.body).toEqual({ failed: true, error: '4xx' });
});

describe('POST /screenshot', () => {
  const screenshot = (path: string, selector: string) =>
    request(app.server)
      .post('/screenshot')
      .send({ url: `http://localhost:6789${path}`, selector });

  it('should capture the element', async () => {
    fileServer = await setupStaticServer();
    await screenshot('/title.html', 'body')
      .expect(200)
      .expect('content-type', 'image/png');
  });

  it('should return 404 when the page does not exist', async () => {
    fileServer = await setupStaticServer();
    await screenshot('/notfound', '#missing').expect(404, {
      error: 'page not found',
    });
  });

  it('should capture a not found page that has the element', async () => {
    fileServer = await setupStaticServer();
    await screenshot('/notfound', 'pre').expect(200);
  });

  it('should render identical requests that overlap once', async () => {
    fileServer = await setupStaticServer();
    let loads = 0;
    fileServer.server.on('request', (req) => {
      loads += req.url === '/noMeta.html' ? 1 : 0;
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        screenshot('/noMeta.html', 'body').expect(200),
      ),
    );
    expect(loads).toEqual(1);
    results.forEach((res) => expect(res.body).toEqual(results[0].body));
    await screenshot('/noMeta.html', 'body').expect(200);
    expect(loads).toEqual(2);
  });

  it('should not mix up requests that differ', async () => {
    fileServer = await setupStaticServer();
    const [png, missing] = await Promise.all([
      screenshot('/title.html', 'body'),
      screenshot('/notfound', '#missing'),
    ]);
    expect(png.status).toEqual(200);
    expect(missing.status).toEqual(404);
  });

  // Callers retry a 500, and a page that loaded can still have failed to render.
  it('should return 500 when an existing page lacks the element', async () => {
    fileServer = await setupStaticServer();
    const res = await screenshot('/source.html', '#missing').expect(500);
    expect(res.body.message).toEqual('selector not found on page (status 200)');
  });
});
