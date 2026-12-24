import { DbService } from './db.service';

/** A database whose reads run `query`, whichever way they are built. */
const serviceWith = (query: jest.Mock) => {
  const select = { from: () => select, innerJoin: () => select } as Record<
    string,
    unknown
  >;
  select.where = () => ({ limit: query });
  return new DbService({
    select: () => select,
    query: { projectVariables: { findMany: query } },
  } as never);
};

describe.each([
  [
    'getTestById',
    (service: DbService) => service.getTestById('test-1', 'monitor-1'),
    { id: 'test-1' },
  ],
  [
    'getProjectVariables',
    (service: DbService) => service.getProjectVariables('project-1'),
    [{ id: 'test-1' }],
  ],
])('DbService.%s', (_name, read, found) => {
  const rows = [{ id: 'test-1' }];

  it('reads again after a dropped connection', async () => {
    const query = jest
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('closed'), { code: 'CONNECTION_CLOSED' }),
      )
      .mockResolvedValue(rows);
    await expect(read(serviceWith(query))).resolves.toEqual(found);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('throws when the read fails, instead of answering that there is nothing', async () => {
    const query = jest.fn().mockRejectedValue(new Error('too many clients'));
    await expect(read(serviceWith(query))).rejects.toThrow('too many clients');
  });
});

it('answers null for a test that does not exist', async () => {
  const query = jest.fn().mockResolvedValue([]);
  await expect(
    serviceWith(query).getTestById('test-1', 'monitor-1'),
  ).resolves.toBeNull();
});
