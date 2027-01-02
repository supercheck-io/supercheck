import { endSession, getPreferences, getSession, serverOf } from "@/lib/session";

const TIMEOUT_MS = 20_000;
/** The server's own words ask people to buy, which an app in the stores may not do. */
const NOT_IN_PLAN = "Your plan doesn't include this. An owner can change it on the web.";

/** The sign-in routes answer with a code such as `invalid_grant`, which is no sentence. */
const CODE = /^[a-z]+(_[a-z]+)+$/;

/** `at`: when it was known, on this phone's clock. */
class RequestError extends Error {
  readonly at = Date.now();
}
/** The server answered with an error. `message` is written for the person. */
export class ApiError extends RequestError {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}
/** No answer: no network, or the server cannot be reached. `slow`: it did not answer in time, so the network may be fine. */
export class ConnectionError extends RequestError {
  constructor(readonly slow = false) {
    super(slow ? "Supercheck is taking too long to answer. Try again." : "No connection. Check your network and try again.");
  }
}

/** Without a clear answer a change may have been made all the same: no answer at all, or one that is not a refusal, such as a gateway's own error. */
export const unclear = (error: unknown): error is RequestError => error instanceof RequestError && !(error instanceof ApiError && error.status >= 400 && error.status < 500);

type Options = { method?: "GET" | "POST" | "PATCH" | "DELETE"; body?: unknown; projectId?: string; signal?: AbortSignal; /** Another server than the one of the session, which is then left out: nothing signed in goes there. */ server?: string };

type Answer<T> = { ok: boolean; status: number; body: T };

/** `read` is part of the request: the answer's start can arrive long before its end, so both count for the time limit. */
async function send<T>(path: string, { method = "GET", body, projectId, signal, server }: Options, read: (response: Response) => Promise<T>): Promise<Answer<T>> {
  // The address and the session come from the same place, so one is never used with the other's server.
  const session = server ? null : getSession();
  const origin = server ?? serverOf(session);
  const project = server ? undefined : (projectId ?? getPreferences().projectId);
  const controller = new AbortController();
  let slow = false;
  const timer = setTimeout(() => {
    slow = true;
    controller.abort();
  }, TIMEOUT_MS);
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort);
  let answer: Answer<T>;
  try {
    // `path` is always below that server and redirects are refused, so the session is never sent anywhere else.
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        // Requests that change something are refused without it.
        Origin: origin,
        ...(session ? { Cookie: `${session.cookie.name}=${session.cookie.value}` } : {}),
        ...(project ? { "x-project-id": project } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // The session is the header above. The system's cookie jar would add or keep others.
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
    });
    answer = { ok: response.ok, status: response.status, body: await read(response) };
  } catch {
    throw new ConnectionError(slow);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  // Signed out elsewhere, or expired. Only for the session this request used, not one started since.
  if (answer.status === 401 && session && getSession() === session) await endSession({ endedByServer: true });
  return answer;
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null; // For example a gateway's own error page.
  }
}

export async function api<T>(path: string, options: Options = {}): Promise<T> {
  const { ok, status, body } = await send(path, options, async (response) => parse(await response.text()));
  const data = body as (T & { error?: unknown; code?: string }) | null;
  if (!ok || data === null) {
    const message = status === 402 || data?.code === "plan_limit" ? NOT_IN_PLAN : typeof data?.error === "string" && !CODE.test(data.error) ? data.error : status === 429 ? "Too many requests. Wait a moment." : "Something went wrong. Try again.";
    throw new ApiError(message, status, data?.code);
  }
  return data;
}

/** A picture that needs the session, such as a failed test's screenshot, ready to show. */
export async function fetchPicture(path: string, signal?: AbortSignal): Promise<string> {
  const { ok, status, body } = await send(path, { signal }, (response) => response.blob());
  if (!ok) throw new ApiError("The screenshot could not be loaded.", status);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("The screenshot could not be read."));
    reader.readAsDataURL(body);
  });
}

export const errorText = (error: unknown) => (error instanceof ApiError || error instanceof ConnectionError ? error.message : "Something went wrong. Try again.");
