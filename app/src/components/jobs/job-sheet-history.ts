// The summary sheet lives in the URL (`/jobs?job=<id>`). Opened from the list it adds a history entry, so closing
// goes Back (no duplicate /jobs entry, and browser Back closes it); opened by a deep link there is nothing to go back to.
let openedFromList = false;

type Nav = { push: (href: string, opts?: { scroll: boolean }) => void; replace: (href: string, opts?: { scroll: boolean }) => void; back: () => void };

export function openJobSheet(router: Nav, jobId: string) {
  openedFromList = true;
  router.push(`/jobs?job=${jobId}`, { scroll: false });
}

export function closeJobSheet(router: Nav, listUrl: string) {
  if (openedFromList) {
    openedFromList = false;
    router.back();
  } else {
    router.replace(listUrl, { scroll: false });
  }
}

/** Call when the URL has no `job`, so a stale flag cannot send a later deep-link close Back. */
export function resetJobSheetHistory() {
  openedFromList = false;
}
