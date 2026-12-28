import Link from "next/link";
import { BellOff } from "lucide-react";

/** On the On-call page while the plan does not include on-call: schedules look normal, but nobody is paged. */
export function PagingOffNotice({ isOwner }: { isOwner: boolean }) {
  return (
    <div role="status" className="mx-4 mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-warning/10 px-4 py-2 text-sm text-foreground">
      <span className="flex items-start gap-2">
        <BellOff className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
        <span>
          <strong className="font-medium">Paging is off.</strong> This organization has no plan with on-call, so new incidents page nobody. Schedules and policies are kept.
        </span>
      </span>
      {isOwner ? (
        <Link href="/subscribe" className="inline-flex min-h-6 items-center font-medium underline underline-offset-4">Choose Plus or Pro</Link>
      ) : (
        <span className="font-medium">Ask an organization owner to choose Plus or Pro.</span>
      )}
    </div>
  );
}
