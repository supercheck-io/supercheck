import { Mail } from "lucide-react";
import { secondaryButton } from "./landing/buttons";
import { UPDATES_FORM_URL } from "../lib/site-nav";

export const UPDATES_BLURB = "Email only when there's real news, such as launches and new plans. Unsubscribe in one click.";

/** Product-updates signup box. Renders nothing until the signup form URL is set at build time. */
export function UpdatesSignup({ className = "" }: { className?: string }) {
  if (!UPDATES_FORM_URL) return null;
  return (
    <section
      aria-labelledby="updates-heading"
      className={`rounded-xl border border-fd-border p-6 sm:p-8 ${className}`}
    >
      <h2 id="updates-heading" className="text-xl font-semibold tracking-tight">
        Get product updates
      </h2>
      <p className="mt-2 text-fd-muted-foreground">
        {UPDATES_BLURB} See the <a href="/privacy" className="underline underline-offset-4">privacy policy</a>.
      </p>
      <div className="mt-6">
        <a href={UPDATES_FORM_URL} target="_blank" rel="noopener noreferrer" className={secondaryButton}>
          <Mail className="size-4" aria-hidden="true" />
          Sign up for updates
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      </div>
    </section>
  );
}
