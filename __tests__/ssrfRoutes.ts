import { FastifyInstance } from 'fastify';
import * as request from 'supertest';
import appFunc from '../src';

let app: FastifyInstance;

beforeAll(async () => {
  app = appFunc();
  return app.ready();
});

afterAll(() => app.close());

const blockedUrls = [
  'http://169.254.169.254/computeMetadata/v1/',
  'http://metadata.google.internal/computeMetadata/v1/',
  'http://localhost:6789/',
  'http://[::ffff:127.0.0.1]/',
  'http://2852039166/',
  'http://daily-api.default.svc.cluster.local/',
  'file:///etc/passwd',
];

describe.each(['/scrape/source', '/scrape/mediumVoters'])('GET %s', (path) => {
  it.each(blockedUrls)('should reject %s with 400', async (url) => {
    const res = await request(app.server).get(path).query({ url }).expect(400);
    expect(res.body).toMatchObject({ error: 'url is not allowed' });
    expect(res.body.reason).toEqual(expect.any(String));
  });
});

describe.each(['/screenshot', '/pdf'])('POST %s', (path) => {
  it.each(blockedUrls)('should reject %s with 400', async (url) => {
    const res = await request(app.server)
      .post(path)
      .send({ url, selector: 'body' })
      .expect(400);
    expect(res.body).toMatchObject({ error: 'url is not allowed' });
  });
});
