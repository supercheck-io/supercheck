import { UnrecoverableError } from 'bullmq';
import { DbService } from './db.service';

describe('DbService.claimRunExecution tenant scope', () => {
  function build(owner: Record<string, string | null> | undefined) {
    const builder: Record<string, jest.Mock> = {};
    for (const m of ['from', 'leftJoin', 'where'])
      builder[m] = jest.fn(() => builder);
    builder.limit = jest.fn().mockResolvedValue(owner ? [owner] : []);
    const db = { select: jest.fn(() => builder) };
    const service = new DbService(db as never, {} as never);
    const fail = jest
      .spyOn(service, 'failRunUnlessCancelled')
      .mockResolvedValue(true);
    const cancelPending = jest
      .spyOn(service as never, 'cancelRunOfPendingTenant')
      .mockResolvedValue(undefined as never);
    return { service, fail, cancelPending, db };
  }

  it.each([
    ['project', { projectId: 'p2' }],
    ['organization', { organizationId: 'o2' }],
  ])('fails the job without writing on %s mismatch', async (_n, scope) => {
    const { service, fail, cancelPending } = build({
      projectId: 'p1',
      organizationId: 'o1',
    });
    await expect(service.claimRunExecution('r1', scope)).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(fail).not.toHaveBeenCalled();
    expect(cancelPending).not.toHaveBeenCalled();
  });

  it('skips the check for a run with no stored project and when no scope is given', async () => {
    const legacy = build({ projectId: null, organizationId: null });
    await legacy.service
      .claimRunExecution('r1', { projectId: 'p2' })
      .catch(() => undefined);
    expect(legacy.fail).not.toHaveBeenCalled();
    expect(legacy.cancelPending).toHaveBeenCalled();

    const none = build({ projectId: 'p1', organizationId: 'o1' });
    await none.service.claimRunExecution('r1').catch(() => undefined);
    expect(none.db.select).not.toHaveBeenCalled();
  });
});
