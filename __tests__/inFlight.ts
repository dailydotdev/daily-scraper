import { InFlight } from '../src/inFlight';

it('should share a failure and then start fresh', async () => {
  const inFlight = new InFlight<string>();
  const start = jest
    .fn<Promise<string>, []>()
    .mockRejectedValueOnce(new Error('failed'))
    .mockResolvedValue('ok');
  const results = await Promise.allSettled([
    inFlight.run('a', start),
    inFlight.run('a', start),
  ]);
  expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  expect(start).toHaveBeenCalledTimes(1);
  await expect(inFlight.run('a', start)).resolves.toEqual('ok');
});

it('should run different keys separately', async () => {
  const inFlight = new InFlight<string>();
  await expect(
    Promise.all(['a', 'b'].map((key) => inFlight.run(key, async () => key))),
  ).resolves.toEqual(['a', 'b']);
});
