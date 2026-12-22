import type { Worker } from 'bullmq';
import { blockingClient, commandClient } from './bullmq-clients';

const command = { id: 'command' };
const blocking = { id: 'blocking' };

it.each([
  [
    '5',
    {
      client: Promise.resolve(command),
      blockingConnection: { client: Promise.resolve(blocking) },
    },
  ],
  [
    '6',
    {
      backend: {
        client: Promise.resolve(command),
        blockingClient: Promise.resolve(blocking),
      },
    },
  ],
])(
  'finds the command and blocking client of a BullMQ %s worker',
  async (_version, worker) => {
    await expect(commandClient(worker as unknown as Worker)).resolves.toBe(
      command,
    );
    await expect(blockingClient(worker as unknown as Worker)).resolves.toBe(
      blocking,
    );
  },
);

it.each([
  ['5', { client: Promise.resolve(command) }],
  ['6', { backend: { client: Promise.resolve(command) } }],
])(
  'returns undefined for a BullMQ %s worker with no blocking client',
  (_version, worker) => {
    expect(blockingClient(worker as unknown as Worker)).toBeUndefined();
  },
);
