import { api, ApiError, ConnectionError } from "@/lib/api";
import { SERVER_URL } from "@/lib/config";

/** Why an address cannot be used. `message` is written for the person. */
export class ServerError extends Error {}

const hostOf = (server: string) => new URL(server).host;

/** What the app calls a server. */
export const serverName = (server: string) => (server === SERVER_URL ? "Supercheck Cloud" : hostOf(server));

/** The origin of a typed or pasted address. Plain `http://` is for development builds: it would show the session to the network. */
export function serverAddress(text: string, allowHttp = __DEV__): string {
  const typed = text.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
  } catch {
    throw new ServerError("Enter an address like https://supercheck.example.com.");
  }
  if (url.protocol === "http:" && !allowHttp) throw new ServerError("The address must start with https://.");
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) throw new ServerError("Enter an address like https://supercheck.example.com.");
  return url.origin;
}

/** Throws a `ServerError` unless a Supercheck server that lets this app sign in answers at the address. */
export async function checkServer(server: string): Promise<void> {
  const host = hostOf(server);
  let config: { hosting?: unknown; mobileApp?: { enabled?: unknown } };
  try {
    config = await api("/api/config/app", { server });
  } catch (error) {
    // A redirect and an untrusted certificate end here too.
    if (error instanceof ConnectionError || (error instanceof ApiError && error.status >= 500)) {
      throw new ServerError(`Can't reach ${host}. Check the address and your network. It must be the exact address you open Supercheck at, with a trusted certificate.`);
    }
    throw new ServerError(`${host} is not a Supercheck server. Enter the address you open Supercheck at.`);
  }
  if (typeof config.hosting !== "object" || config.hosting === null) throw new ServerError(`${host} is not a Supercheck server. Enter the address you open Supercheck at.`);
  if (!config.mobileApp) throw new ServerError(`Supercheck on ${host} is too old for this app. Ask the person who runs it to update it.`);
  if (config.mobileApp.enabled !== true) throw new ServerError(`The mobile app is turned off on ${host}. Ask the person who runs it to turn it on.`);
}
