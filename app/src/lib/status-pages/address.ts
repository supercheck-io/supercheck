import { isReservedAddress } from "./reserved-addresses";

/** The address of a status page that a person chose: the part before the status page domain. Used by the proxy and the browser, so no server code here. */
export const ADDRESS_MIN = 3;
export const ADDRESS_MAX = 40;
/** How long a name stays with the organization that gave it up, before someone else can take it. */
export const ADDRESS_HOLD_DAYS = 30;

const FORM = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
/** The address every page gets when it is made. */
export const GENERATED_ADDRESS = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;

/** Why this cannot be the address of a page, or null. Says nothing about whether it is free. */
export function addressProblem(address: string): string | null {
  if (address.length < ADDRESS_MIN || address.length > ADDRESS_MAX) return `Use ${ADDRESS_MIN} to ${ADDRESS_MAX} characters`;
  if (!/^[a-z0-9-]+$/.test(address)) return "Use only small letters, digits and hyphens";
  if (!FORM.test(address)) return "Start and end with a letter or a digit";
  // "xn--" names are shown as other letters by browsers, and a generated address belongs to another page.
  if (address.slice(2, 4) === "--" || GENERATED_ADDRESS.test(address) || isReservedAddress(address)) return "This address is reserved. Choose another one";
  return null;
}

/** "Harbor Goods – Status" becomes "harbor-goods-status"; empty when the title has no usable letters. */
export function addressFromTitle(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, ADDRESS_MAX)
    .replace(/^-+|-+$/g, "");
}

/** Names close to one that cannot be used, best first. */
export function similarAddresses(address: string): string[] {
  const base = addressFromTitle(address);
  return ["-status", "-2", "-3", "-4", "-5", "-6", "-7", "-8", "-9"]
    .map((ending) => `${base.slice(0, ADDRESS_MAX - ending.length).replace(/-+$/, "")}${ending}`)
    .filter((name) => addressProblem(name) === null);
}
