import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Agent } from 'undici';

const forbiddenAddresses = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['224.0.0.0', 4],
  // Alibaba Cloud and Azure host metadata services.
  ['100.100.100.200', 32],
  ['168.63.129.16', 32],
  // Oracle Cloud metadata.
  ['192.0.0.192', 32],
] as const) {
  forbiddenAddresses.addSubnet(address, prefix);
}
for (const [address, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fe80::', 10],
  ['ff00::', 8],
  // AWS IPv6 instance metadata.
  ['fd00:ec2::254', 128],
  // IPv4 embedded in IPv6 (NAT64, 6to4, IPv4-compatible) can reach the blocked IPv4 ranges.
  ['64:ff9b::', 96],
  // Local-use NAT64: the embedded address position varies, so the whole /48 is blocked (as in the app).
  ['64:ff9b:1::', 48],
  ['2002::', 16],
  ['::', 96],
] as const) {
  forbiddenAddresses.addSubnet(address, prefix, 'ipv6');
}

const forbiddenHostnames = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.azure.internal',
]);

function assertAllowedAddress(address: LookupAddress): void {
  if (
    (address.family !== 4 && address.family !== 6) ||
    isIP(address.address) !== address.family ||
    forbiddenAddresses.check(
      address.address,
      address.family === 4 ? 'ipv4' : 'ipv6',
    )
  ) {
    throw new Error(
      'Private Agent connector endpoints cannot target localhost or cloud metadata endpoints',
    );
  }
}

const DNS_LOOKUP_TIMEOUT_MS = 10_000;

/** DNS lookup bounded by a timeout and the request's abort signal, like the app's lookupBounded. */
export async function lookupBounded(
  hostname: string,
  signal?: AbortSignal | null,
): Promise<LookupAddress[]> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`DNS lookup for ${hostname} timed out`)),
      DNS_LOOKUP_TIMEOUT_MS,
    );
    if (signal) {
      onAbort = () => reject(new Error('DNS lookup aborted'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([
      lookup(hostname, { all: true, verbatim: true }),
      bound,
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    bound.catch(() => undefined);
  }
}

// Same ceiling as the app's pinned fetch; callers parse the whole body in memory.
export const MAX_CONNECTOR_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Errors the body stream once it passes maxBytes, so a huge upstream reply cannot exhaust agent memory. */
export function capResponseBody(
  response: Response,
  maxBytes: number,
): Response {
  if (!response.body) return response;
  let total = 0;
  const limited = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          controller.error(
            new Error(`Connector response exceeded ${maxBytes} bytes`),
          );
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(limited, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Time each address gets to connect; Node's 250 ms default gives up on a far-away host too early. */
const CONNECT_ATTEMPT_MS = 2_000;

/** Answers only with the checked addresses. Node asks for all of them and tries the next when one does not connect. */
export function createAgentPinnedLookup(
  addresses: LookupAddress[],
): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
}

export function createAgentDispatcher(addresses: LookupAddress[]): Agent {
  return new Agent({
    connect: {
      lookup: createAgentPinnedLookup(addresses),
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_MS,
    },
  });
}

export async function requestPrivateAgentEndpoint<T>(
  input: string,
  init: RequestInit,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const url = new URL(input);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Connector endpoint must use http or https');
  }
  if (url.username || url.password) {
    throw new Error(
      'Connector endpoints cannot include credentials in the URL',
    );
  }

  const hostname = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (forbiddenHostnames.has(hostname) || hostname.endsWith('.localhost')) {
    throw new Error(
      'Private Agent connector endpoints cannot target localhost or cloud metadata endpoints',
    );
  }

  const family = isIP(hostname);
  const addresses: LookupAddress[] = family
    ? [{ address: hostname, family }]
    : await lookupBounded(hostname, init.signal);
  if (addresses.length === 0)
    throw new Error('Connector endpoint did not resolve');
  addresses.forEach(assertAllowedAddress);

  // Keep the hostname in the URL for Host, SNI, and certificate validation.
  // Every DNS answer is checked above; the connection uses only those answers.
  const agent = createAgentDispatcher(addresses);
  try {
    const response = await fetch(input, {
      ...init,
      redirect: 'error',
      dispatcher: agent,
    } as RequestInit);
    return await read(capResponseBody(response, MAX_CONNECTOR_RESPONSE_BYTES));
  } finally {
    // Error responses may have unread bodies; force close avoids waiting for them.
    await agent.destroy();
  }
}
