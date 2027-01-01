/**
 * The chosen address of a status page: the name in `<name>.<status page domain>`, next to the random `subdomain` every
 * page keeps. Safe to import in the browser and in proxy.ts.
 */
export const ADDRESS_MIN_LENGTH = 3;
export const ADDRESS_MAX_LENGTH = 40;
/** After a change or a deletion, only the same organization can take the name for this long. */
export const ADDRESS_HOLD_DAYS = 30;
/** Names an organization may keep from others without a published page: on drafts, on archived pages and on hold. */
export const ADDRESS_UNUSED_LIMIT = 20;

/** Host names we use or may use under the status page domain, and words that could trick visitors. */
const RESERVED_ADDRESSES = new Set(
  `about abuse access account accounts admin administrator agent agents alert alerts analytics api apis app application apps assets auth
  autoconfig autodiscover beta billing blog bounce bounces cdn changelog checkout click cloud cname community compliance config connect console contact
  contact-us custom-domain customer customers dashboard data db demo dev developer developers dmarc dns docs documentation
  domain download downloads email enterprise events example feedback files fixtures forum ftp git grafana graphql help
  helpdesk home host hosting hostmaster id identity image images imap img info ingress internal invite invoice invoices jobs kb key
  keys legal link links live local localhost localdomain log login logout logs mail mailer mcp media metrics mobile monitor
  monitoring mta-sts mx my news newsletter noreply no-reply notifications ns ns1 ns2 oauth oncall on-call operations ops origin
  owner partner partners password pay payment payments ping pop pop3 portal postmaster preprod press preview pricing privacy prod
  production proxy public qa queue recorder register registry relay report reports root runner sales sandbox search secure security send server
  service services settings shop signin sign-in signup sign-up site smtp socket sso stage staging static stats status
  status1 status2 status-page status-pages statuspage store subscribe subscriptions super support sys system team teams terms
  test testing tools track trust uat unsubscribe update updates upload uploads user users vpn verify watch web webhook webhooks webmaster
  websocket wiki worker workers ws wpad www www1 www2`.split(/\s+/),
);

/** As one part of a name, such as "acme-login", these promise a page to sign in on. */
const SIGN_IN_WORDS = /(?:^|-)(?:login|log-in|signin|sign-in|signup|sign-up|sso|password|verify)(?:-|$)/;

const ADDRESS_PATTERN = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
/** The form of the random `subdomain`, with or without hyphens. */
export const RANDOM_SUBDOMAIN_PATTERN = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;

export const ADDRESS_FORMAT_MESSAGE = `Use ${ADDRESS_MIN_LENGTH} to ${ADDRESS_MAX_LENGTH} small letters, digits and hyphens. Start and end with a letter or digit.`;
export const ADDRESS_RESERVED_MESSAGE = "This address is reserved. Try another one.";
export const ADDRESS_TAKEN_MESSAGE = "This address is taken. Try another one.";

/** Why a name can't be an address, or null. `alsoReserved`: names only the server knows, such as its own host name. */
export function addressProblem(name: string, alsoReserved: readonly string[] = []): string | null {
  if (name.length < ADDRESS_MIN_LENGTH || name.length > ADDRESS_MAX_LENGTH || !ADDRESS_PATTERN.test(name)) return ADDRESS_FORMAT_MESSAGE;
  // "xn--" and its like are encoded names: a browser can show them as other letters. Elsewhere "--" only hides a reserved word.
  if (name.includes("--") || RANDOM_SUBDOMAIN_PATTERN.test(name)) return ADDRESS_RESERVED_MESSAGE;
  if (RESERVED_ADDRESSES.has(name) || SIGN_IN_WORDS.test(name) || name.replaceAll("-", "").includes("supercheck") || alsoReserved.includes(name)) return ADDRESS_RESERVED_MESSAGE;
  // "app-support" looks as official as "app" and "support" do.
  if (name.split("-").every((part) => RESERVED_ADDRESSES.has(part))) return ADDRESS_RESERVED_MESSAGE;
  return null;
}

/** An address made from a title, or "" when nothing usable is left. */
export function addressFromTitle(title: string): string {
  const name = title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, ADDRESS_MAX_LENGTH)
    .replace(/^-+|-+$/g, "");
  return name.length < ADDRESS_MIN_LENGTH ? "" : name;
}

/** Names close to a taken or reserved one, best first. */
export function addressAlternatives(name: string): string[] {
  const base = addressFromTitle(name);
  if (!base) return [];
  return ["status", "2", "3", "4", "5"]
    .map((end) => `${base.slice(0, ADDRESS_MAX_LENGTH - end.length - 1).replace(/-+$/, "")}-${end}`)
    .filter((candidate) => addressProblem(candidate) === null);
}

/** An address for a page with this title that the form accepts as it is, or "". */
export function suggestedAddress(title: string): string {
  const name = addressFromTitle(title);
  return [name, ...addressAlternatives(name)].find((candidate) => addressProblem(candidate) === null) ?? "";
}

/** Chosen addresses need a real domain to live under; a self-hosted install without one keeps its local links. */
export function canChooseAddress(statusPageDomain: string | null | undefined): boolean {
  const domain = statusPageDomain ?? "";
  return domain.includes(".") && !domain.endsWith(".localhost") && !domain.includes(":") && !/^[\d.]+$/.test(domain);
}

/** The title of the page that the setup step makes for the first site. */
export const firstStatusPageName = (target: string) => `${new URL(target).host.replace(/^www\./i, "")} status`;
