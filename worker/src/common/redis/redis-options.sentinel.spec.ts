import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { createServer, type AddressInfo, type Server, type Socket } from 'net';
import { buildRedisOptions } from './redis-options';

// Hermetic stand-ins for Sentinel and two Redis nodes, speaking just enough RESP for ioredis.

// Reads only the given values: a real ConfigService falls back to process.env, so a runner's REDIS_* would leak in.
const fixtureConfig = (values: Record<string, string>) =>
  ({
    get: (key: string, fallback?: string) => values[key] ?? fallback,
  }) as unknown as ConfigService;

type Handler = (args: string[]) => string;

const ok = '+OK\r\n';
const bulk = (s: string) => `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
const arr = (items: string[]) =>
  `*${items.length}\r\n${items.map(bulk).join('')}`;

function parse(buffer: string): { commands: string[][]; rest: string } {
  const commands: string[][] = [];
  let pos = 0;
  for (;;) {
    if (buffer[pos] !== '*') break;
    const head = buffer.indexOf('\r\n', pos);
    if (head < 0) break;
    const count = Number(buffer.slice(pos + 1, head));
    let cursor = head + 2;
    const args: string[] = [];
    for (let i = 0; i < count; i++) {
      const lenEnd = buffer.indexOf('\r\n', cursor);
      if (lenEnd < 0) return { commands, rest: buffer.slice(pos) };
      const len = Number(buffer.slice(cursor + 1, lenEnd));
      if (buffer.length < lenEnd + 2 + len + 2)
        return { commands, rest: buffer.slice(pos) };
      args.push(buffer.slice(lenEnd + 2, lenEnd + 2 + len));
      cursor = lenEnd + 2 + len + 2;
    }
    commands.push(args);
    pos = cursor;
  }
  return { commands, rest: buffer.slice(pos) };
}

async function fakeServer(
  handler: Handler,
): Promise<{ server: Server; port: number; sockets: Set<Socket> }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let pending = '';
    socket.on('data', (chunk) => {
      const { commands, rest } = parse(pending + chunk.toString('utf8'));
      pending = rest;
      for (const args of commands) socket.write(handler(args));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port, sockets };
}

/** A Redis node whose role can change, like a master that Sentinel demotes. */
function node(name: string, writes: string[]) {
  const state = { role: 'master' as 'master' | 'slave' };
  const handler: Handler = ([command, ...rest]) => {
    switch (command.toUpperCase()) {
      case 'INFO':
        return bulk(`# Replication\r\nrole:${state.role}\r\nloading:0\r\n`);
      case 'ROLE':
        return state.role === 'master'
          ? '*3\r\n$6\r\nmaster\r\n:0\r\n*0\r\n'
          : arr(['slave']);
      case 'SET':
        if (state.role !== 'master') {
          writes.push(`${name}:rejected:${rest[0]}`);
          return "-READONLY You can't write against a read only replica.\r\n";
        }
        writes.push(`${name}:${rest[0]}`);
        return ok;
      default:
        return ok;
    }
  };
  return { state, handler };
}

describe('buildRedisOptions on a standalone node', () => {
  const servers: Array<{ server: Server; sockets: Set<Socket> }> = [];
  const clients: Redis[] = [];

  afterEach(async () => {
    clients.splice(0).forEach((c) => c.disconnect());
    for (const { server, sockets } of servers.splice(0)) {
      sockets.forEach((s) => s.destroy());
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('does not make a standalone Redis depend on INFO: only a Sentinel connection checks the role', async () => {
    const writes: string[] = [];
    const node = await fakeServer(([command, ...rest]) => {
      if (command.toUpperCase() === 'INFO')
        return "-ERR unknown command 'info'\r\n";
      if (command.toUpperCase() === 'SET') writes.push(rest[0]);
      return ok;
    });
    servers.push(node);
    const client = new Redis(
      buildRedisOptions(
        fixtureConfig({
          REDIS_HOST: '127.0.0.1',
          REDIS_PORT: String(node.port),
        }),
      ),
    );
    clients.push(client);
    client.on('error', () => undefined);

    await expect(client.set('k', 'v')).resolves.toBe('OK');
    expect(writes).toEqual(['k']);
  });
});

describe('buildRedisOptions through Sentinel (READONLY incident)', () => {
  const servers: Array<{ server: Server; sockets: Set<Socket> }> = [];
  const clients: Redis[] = [];

  afterEach(async () => {
    clients.splice(0).forEach((c) => c.disconnect());
    for (const { server, sockets } of servers.splice(0)) {
      sockets.forEach((s) => s.destroy());
      await new Promise((resolve) => server.close(resolve));
    }
  });

  async function setup(firstAnswer: 'replica' | 'master') {
    const writes: string[] = [];
    const replica = node('replica', writes);
    replica.state.role = 'slave';
    const master = node('master', writes);
    const replicaSrv = await fakeServer(replica.handler);
    const masterSrv = await fakeServer(master.handler);
    let answers = 0;
    const sentinelSrv = await fakeServer(([command, sub]) => {
      if (command.toUpperCase() !== 'SENTINEL') return ok;
      if (sub.toLowerCase() === 'sentinels') return '*0\r\n';
      answers++;
      // Optionally one stale answer naming the replica (as during a failover), then whichever node is master.
      const port =
        answers === 1 && firstAnswer === 'replica'
          ? replicaSrv.port
          : master.state.role === 'master'
            ? masterSrv.port
            : replicaSrv.port;
      return arr(['127.0.0.1', String(port)]);
    });
    servers.push(replicaSrv, masterSrv, sentinelSrv);
    const client = new Redis(
      buildRedisOptions(
        fixtureConfig({
          REDIS_SENTINELS: `127.0.0.1:${sentinelSrv.port}`,
          REDIS_SENTINEL_MASTER: 'mymaster',
        }),
      ),
    );
    client.on('error', () => undefined);
    clients.push(client);
    return { client, writes, master, replica };
  }

  it('never keeps a connection Sentinel pointed at a replica: writes reach the master', async () => {
    const { client, writes } = await setup('replica');
    await expect(client.set('k', 'v')).resolves.toBe('OK');
    expect(writes).toEqual(['master:k']);
  });

  it('a master demoted under a live connection: the rejected write is resent to the new master', async () => {
    const { client, writes, master, replica } = await setup('master');
    await expect(client.set('before', 'v')).resolves.toBe('OK');
    // Failover: the connected node becomes a replica and Sentinel now names the other node.
    master.state.role = 'slave';
    replica.state.role = 'master';
    await expect(client.set('after', 'v')).resolves.toBe('OK');
    expect(writes).toEqual([
      'master:before',
      'master:rejected:after',
      'replica:after',
    ]);
  });
});
