import { lookup } from 'node:dns/promises';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { LookupAddress } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import {
  AxiosError,
  AxiosHeaders,
  type AxiosRequestConfig,
  type AxiosResponse,
} from 'axios';

import { MonitorRedirectError } from './network-error';
import { connectAttemptMs, createPinnedLookup } from './pinned-lookup';
import {
  isMetadataOrLinkLocalAddress,
  isPrivateOrReservedAddress,
} from './url-validator';

type RequestExecutor = (
  config: AxiosRequestConfig<unknown>,
) => Promise<AxiosResponse<unknown>>;

export interface PinnedMonitorRequestOptions {
  allowInternalTargets: boolean;
  maxRedirects: number;
  /** A redirect with such a status is the answer itself: returned, not followed. */
  isFinalRedirect?: (status: number) => boolean;
}

interface PinnedConfig {
  config: AxiosRequestConfig<unknown>;
  destroyAgents: () => void;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// User-configured headers (API keys, custom auth) must not follow a redirect to another origin.
const CROSS_ORIGIN_SAFE_HEADERS = new Set([
  'user-agent',
  'accept',
  'accept-language',
  'accept-encoding',
]);

/**
 * Resolve a monitor host once and refuse private or reserved destinations. Callers connect only to
 * the returned addresses, never re-resolving the name, so DNS rebinding cannot swap in an internal
 * address. IPv4 comes first to preserve behaviour in regions without reliable IPv6 routing.
 */
export async function resolvePublicAddresses(
  hostname: string,
  allowInternalTargets: boolean,
): Promise<LookupAddress[]> {
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await lookup(hostname, { all: true, verbatim: true });

  if (addresses.length === 0) {
    throw Object.assign(
      new Error('Monitor target did not resolve to an address'),
      { code: 'ENOTFOUND' },
    );
  }
  // Cloud metadata and link-local addresses stay blocked even when internal targets are allowed.
  if (addresses.some(({ address }) => isMetadataOrLinkLocalAddress(address))) {
    throw new Error('Access to private or reserved networks is not allowed');
  }
  if (
    !allowInternalTargets &&
    addresses.some(({ address }) => isPrivateOrReservedAddress(address))
  ) {
    throw new Error('Access to private or reserved networks is not allowed');
  }

  return [
    ...addresses.filter(({ family }) => family === 4),
    ...addresses.filter(({ family }) => family !== 4),
  ];
}

/** Resolve and vet, giving up after `timeoutMs`: dns.lookup cannot take a signal, so race it. */
async function resolveWithin(
  hostname: string,
  allowInternalTargets: boolean,
  timeoutMs?: number,
): Promise<LookupAddress[]> {
  const resolving = resolvePublicAddresses(hostname, allowInternalTargets);
  if (!timeoutMs) return resolving;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      resolving,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              Object.assign(
                new Error(`DNS lookup timeout after ${timeoutMs}ms`),
                { code: 'ETIMEDOUT' },
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** First vetted address, for connectionless probes (UDP) that cannot fall back. */
export async function resolvePublicAddress(
  hostname: string,
  allowInternalTargets: boolean,
  timeoutMs?: number,
): Promise<LookupAddress> {
  return (await resolveWithin(hostname, allowInternalTargets, timeoutMs))[0];
}

/** A lookup for net/tls.connect that only ever yields the vetted addresses for `hostname`. */
export async function vettedLookup(
  hostname: string,
  allowInternalTargets: boolean,
  timeoutMs?: number,
): Promise<LookupFunction> {
  return createPinnedLookup(
    await resolveWithin(hostname, allowInternalTargets, timeoutMs),
  );
}

async function pinRequestConfig(
  input: AxiosRequestConfig<unknown>,
  allowInternalTargets: boolean,
): Promise<PinnedConfig> {
  if (!input.url) throw new Error('Monitor URL is required');

  const url = new URL(input.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Monitor URL must use HTTP or HTTPS');
  }
  if (url.username || url.password) {
    throw new Error('Monitor URLs cannot include credentials');
  }

  // dns.lookup cannot take a signal, so race it: a slow resolver must not outlive the check deadline.
  const signal = input.signal as AbortSignal | undefined;
  const resolving = resolvePublicAddresses(
    url.hostname.replace(/^\[|\]$/g, ''),
    allowInternalTargets,
  );
  const vetted = await (signal
    ? Promise.race([
        resolving,
        new Promise<never>((_resolve, reject) => {
          const abort = () =>
            reject(new AxiosError('canceled', AxiosError.ERR_CANCELED));
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        }),
      ])
    : resolving);
  // Every vetted address is offered so the agent can fail over (IPv4 first); none is ever re-resolved.
  const pinnedLookup = createPinnedLookup(vetted);

  const connectOptions = {
    lookup: pinnedLookup,
    autoSelectFamily: true,
    ...(input.timeout
      ? { autoSelectFamilyAttemptTimeout: connectAttemptMs(input.timeout) }
      : {}),
  };
  const httpAgent = new HttpAgent(connectOptions);
  const httpsAgent = new HttpsAgent(connectOptions);

  return {
    config: {
      ...input,
      url: url.toString(),
      httpAgent,
      httpsAgent,
      maxRedirects: 0,
      // A proxy would perform a separate DNS lookup and bypass address pinning.
      proxy: false,
    },
    destroyAgents: () => {
      httpAgent.destroy();
      httpsAgent.destroy();
    },
  };
}

function redirectLocation(
  response: AxiosResponse<unknown>,
): string | undefined {
  const header: unknown = response.headers?.location;
  const value: unknown = Array.isArray(header)
    ? header.find((entry) => typeof entry === 'string')
    : header;
  if (typeof value !== 'string') return undefined;
  // Node reads header bytes as Latin-1; a server that does not encode its address sends UTF-8, as browsers expect.
  const utf8 = Buffer.from(value, 'latin1').toString('utf8');
  return utf8.includes('\ufffd') ? value : utf8;
}

function buildRedirectConfig(
  previous: AxiosRequestConfig<unknown>,
  currentUrl: URL,
  nextUrl: URL,
  status: number,
): AxiosRequestConfig<unknown> {
  const headers = AxiosHeaders.from(
    previous.headers as AxiosHeaders | undefined,
  );
  headers.delete('host');

  // An http to https upgrade of the same host on default ports is not a change of destination.
  const crossOrigin =
    currentUrl.origin !== nextUrl.origin &&
    !(
      currentUrl.protocol === 'http:' &&
      nextUrl.protocol === 'https:' &&
      currentUrl.hostname === nextUrl.hostname &&
      !currentUrl.port &&
      !nextUrl.port
    );

  const method = String(previous.method ?? 'GET').toUpperCase();
  const switchToGet =
    (status === 303 && method !== 'HEAD') ||
    ((status === 301 || status === 302) && method === 'POST');

  if (crossOrigin) {
    for (const name of Object.keys(headers.toJSON())) {
      const lower = name.toLowerCase();
      // 307/308 resend the body, which still needs its framing headers.
      const bodyHeader = lower === 'content-type' || lower === 'content-length';
      if (
        !CROSS_ORIGIN_SAFE_HEADERS.has(lower) &&
        !(bodyHeader && !switchToGet)
      ) {
        headers.delete(name);
      }
    }
  }
  if (switchToGet) {
    headers.delete('content-length');
    headers.delete('content-type');
  }

  return {
    ...previous,
    url: nextUrl.toString(),
    method: switchToGet ? 'GET' : previous.method,
    data: switchToGet ? undefined : previous.data,
    headers,
    // Axios turns `auth` back into an Authorization header at dispatch time.
    // Remove it as well as the header when a redirect changes origin.
    auth: crossOrigin ? undefined : previous.auth,
  };
}

/**
 * Execute an HTTP monitor after resolving and pinning every destination.
 * Redirects are followed explicitly so each hop receives the same SSRF check.
 */
export async function requestPinnedMonitorTarget(
  initialConfig: AxiosRequestConfig<unknown>,
  options: PinnedMonitorRequestOptions,
  execute: RequestExecutor,
): Promise<AxiosResponse<unknown>> {
  // Axios `timeout` is an idle timeout; one signal shared by every hop bounds the whole check in
  // wall-clock time, so a slow-drip response or a long redirect chain cannot outlive it.
  let requestConfig: AxiosRequestConfig<unknown> =
    typeof initialConfig.timeout === 'number' && initialConfig.timeout > 0
      ? {
          ...initialConfig,
          signal: AbortSignal.timeout(Math.ceil(initialConfig.timeout)),
        }
      : initialConfig;

  for (let redirectCount = 0; ; redirectCount += 1) {
    const currentUrl = new URL(String(requestConfig.url));
    const pinned = await pinRequestConfig(
      requestConfig,
      options.allowInternalTargets,
    );

    let response: AxiosResponse<unknown>;
    try {
      response = await execute(pinned.config);
    } finally {
      pinned.destroyAgents();
    }

    const location = redirectLocation(response);
    if (!location || !REDIRECT_STATUSES.has(response.status)) return response;
    if (options.isFinalRedirect?.(response.status)) return response;
    if (redirectCount >= options.maxRedirects) {
      throw new MonitorRedirectError(
        `Monitor target exceeded the redirect limit of ${options.maxRedirects}`,
      );
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new MonitorRedirectError(
        'Monitor target redirected to an invalid URL',
      );
    }
    if (
      (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') ||
      nextUrl.username ||
      nextUrl.password
    ) {
      throw new MonitorRedirectError(
        'Monitor target redirected to an unsupported URL',
      );
    }
    requestConfig = buildRedirectConfig(
      requestConfig,
      currentUrl,
      nextUrl,
      response.status,
    );
  }
}
