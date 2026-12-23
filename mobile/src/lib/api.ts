import { SERVER_URL } from "@/lib/config";
import { endSession, getPreferences, getSession } from "@/lib/session";

const TIMEOUT_MS = 20_000;

/** The server answered with an error. `message` is written for the person. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}
/** No answer: no network, or the server cannot be reached. */
export class ConnectionError extends Error {
  constructor() {
    super("No connection. Check your network and try again.");
  }
}

type Options = { method?: "GET" | "POST" | "PATCH" | "DELETE"; body?: unknown; projectId?: string; signal?: AbortSignal };

async function send(path: string, { method = "GET", body, projectId, signal }: Options): Promise<Response> {
  const session = getSession();
  const project = projectId ?? getPreferences().projectId;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort);
  let response: Response;
  try {
    // `path` is always below our own server, so the session is never sent anywhere else.
    response = await fetch(`${SERVER_URL}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        // Requests that change something are refused without it.
        Origin: SERVER_URL,
        ...(session ? { Cookie: `${session.cookie.name}=${session.cookie.value}` } : {}),
        ...(project ? { "x-project-id": project } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // The session is the header above. The system's cookie jar would add or keep others.
      credentials: "omit",
      signal: controller.signal,
    });
  } catch {
    throw new ConnectionError();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  // Signed out elsewhere, or expired. Only for the session this request used, not one started since.
  if (response.status === 401 && session && getSession() === session) await endSession({ endedByServer: true });
  return response;
}

export async function api<T>(path: string, options: Options = {}): Promise<T> {
  const response = await send(path, options);
  const data = (await response.json().catch(() => null)) as (T & { error?: unknown; code?: string }) | null;
  if (!response.ok || data === null) {
    const message = typeof data?.error === "string" ? data.error : response.status === 429 ? "Too many requests. Wait a moment." : "Something went wrong. Try again.";
    throw new ApiError(message, response.status, data?.code);
  }
  return data;
}

/** A picture that needs the session, such as a failed test's screenshot, ready to show. */
export async function fetchPicture(path: string, signal?: AbortSignal): Promise<string> {
  const response = await send(path, { signal });
  if (!response.ok) throw new ApiError("The screenshot could not be loaded.", response.status);
  const blob = await response.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("The screenshot could not be read."));
    reader.readAsDataURL(blob);
  });
}

export const errorText = (error: unknown) => (error instanceof ApiError || error instanceof ConnectionError ? error.message : "Something went wrong. Try again.");
