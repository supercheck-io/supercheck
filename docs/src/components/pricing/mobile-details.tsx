'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

const DESKTOP = '(min-width: 48rem)';

/**
 * Long pricing details: closed behind one tap on phones, always open from the `md` breakpoint up.
 * It is a native <details>, so it opens without JavaScript. `anchor` is the id of the section around it:
 * a link to that section also opens it.
 */
export function MobileDetails({ summary, anchor, children }: { summary: string; anchor?: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const open = () => {
      if (ref.current) ref.current.open = true;
    };
    const desktop = window.matchMedia(DESKTOP);
    const onWidth = () => {
      if (desktop.matches) open();
    };
    // hashchange does not fire when the address already ends in the same anchor, so clicks count too.
    const onHash = () => {
      if (anchor && window.location.hash === `#${anchor}`) open();
    };
    const onClick = (event: MouseEvent) => {
      if (anchor && event.target instanceof Element && event.target.closest(`a[href$="#${anchor}"]`)) open();
    };
    onWidth();
    onHash();
    desktop.addEventListener('change', onWidth);
    window.addEventListener('hashchange', onHash);
    document.addEventListener('click', onClick);
    return () => {
      desktop.removeEventListener('change', onWidth);
      window.removeEventListener('hashchange', onHash);
      document.removeEventListener('click', onClick);
    };
  }, [anchor]);

  return (
    // The details-content rule shows the content on wide screens before the script above has run.
    // A browser without it keeps the summary, so the content can still be opened there without JavaScript.
    <details ref={ref} className="group/more mt-6 md:mt-0 md:[&::details-content]:[content-visibility:visible]">
      <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-4 rounded-xl border border-fd-border px-4 py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-primary md:supports-[selector(::details-content)]:hidden [&::-webkit-details-marker]:hidden">
        {summary}
        <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-fd-muted-foreground transition-transform group-open/more:rotate-180" />
      </summary>
      {children}
    </details>
  );
}
