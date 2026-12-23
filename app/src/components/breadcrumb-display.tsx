"use client";

import React from "react";
import Link from "next/link";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { useBreadcrumbs } from "@/components/breadcrumb-context";
import { Home } from "lucide-react";
import { cn } from "@/lib/utils";

export function BreadcrumbDisplay() {
  const { breadcrumbs } = useBreadcrumbs();

  if (!breadcrumbs || breadcrumbs.length === 0) {
    return (
      <div className="text-sm text-muted-foreground">
        {/* Not yet loaded, so decorative: it must not announce "Home" in place of the real page. */}
        <Home className="h-4 w-4" aria-hidden="true" />
      </div>
    );
  }

  return (
    <Breadcrumb className="min-w-0">
      <BreadcrumbList className="min-w-0 flex-nowrap overflow-hidden">
        {breadcrumbs.map((item, index) => {
          const isLast = index === breadcrumbs.length - 1;
          const isHome = item.label === "Home";
          const label = isHome ? (
            <Home className="h-4 w-4 shrink-0" />
          ) : (
            item.label
          );

          return (
            <React.Fragment key={`${item.label}-${index}`}>
              <BreadcrumbItem
                className={cn(
                  isHome ? "shrink-0" : "min-w-0",
                  // On a phone the parents give way first, so the current page keeps room for a readable name.
                  isLast && "flex-1 max-sm:min-w-14",
                )}
              >
                {item.isCurrentPage ? (
                  <BreadcrumbPage
                    className={cn(isHome ? "flex" : "min-w-0 truncate")}
                    title={isHome ? undefined : item.label}
                    aria-label={isHome ? "Home" : undefined}
                  >
                    {label}
                  </BreadcrumbPage>
                ) : (
                  <BreadcrumbLink
                    asChild
                    className={cn(isHome ? "flex" : "min-w-0 truncate")}
                    title={isHome ? undefined : item.label}
                  >
                    <Link href={item.href || "#"} aria-label={isHome ? "Home" : undefined}>{label}</Link>
                  </BreadcrumbLink>
                )}
              </BreadcrumbItem>
              {!isLast && <BreadcrumbSeparator className="shrink-0" />}
            </React.Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
}
