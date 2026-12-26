import { Suspense } from "react";

import { FirstRunPage, FirstRunSkeleton } from "@/components/first-run/first-run-page";

export default function SetupPage() {
  return (
    <div className="mx-auto w-full max-w-4xl">
      <Suspense fallback={<FirstRunSkeleton />}>
        <FirstRunPage />
      </Suspense>
    </div>
  );
}
