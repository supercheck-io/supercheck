import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

// Same shape as the job page: header, four summary cards, chart beside tests, run history.
export default function Loading() {
  return (
    <div className="flex flex-1 flex-col" aria-busy="true" aria-label="Loading job">
      <Card className="m-4 shadow-sm">
        <CardContent className="space-y-6 p-4 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <Skeleton className="h-9 w-9 rounded-lg" />
              <div className="space-y-2">
                <Skeleton className="h-7 w-56" />
                <Skeleton className="h-4 w-72 max-w-[60vw]" />
              </div>
            </div>
            <Skeleton className="h-7 w-32" />
          </div>
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-[92px] rounded-xl" />
            ))}
          </div>
          <div className="grid gap-4 lg:grid-cols-3">
            <Skeleton className="h-56 rounded-xl lg:col-span-2" />
            <Skeleton className="h-56 rounded-xl" />
          </div>
          <div className="space-y-3">
            <Skeleton className="h-5 w-28" />
            <Skeleton className="h-8 w-full sm:w-[400px]" />
            <Skeleton className="h-72 w-full rounded-lg" />
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
