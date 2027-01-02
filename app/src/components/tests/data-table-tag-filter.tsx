import * as React from "react";
import type { Column } from "@tanstack/react-table";
import { Check, PlusCircle } from "lucide-react";

import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { useTags } from "@/hooks/use-tags";
import { tagStyle } from "@/lib/tag-style";

interface Tag {
  id: string;
  name: string;
  color: string | null;
}

interface DataTableTagFilterProps<TData, TValue> {
  column?: Column<TData, TValue>;
  title?: string;
}

export function DataTableTagFilter<TData, TValue>({
  column,
  title = "Tags",
}: DataTableTagFilterProps<TData, TValue>) {
  // Use React Query hook for centralized tags caching
  // Tags from useTags already have the correct type (color: string | null)
  const { tags: availableTags, isLoading } = useTags();

  const selectedValues = new Set(column?.getFilterValue() as string[]);

  // Get faceted row model for counting - need to include this in the dependency
  const facetedRows = column?.getFacetedRowModel()?.rows;

  const facets = React.useMemo(() => {
    const newFacets = new Map<string, number>();
    if (facetedRows && column) {
      facetedRows.forEach((row) => {
        const tags = row.getValue(column.id) as Tag[] | undefined;
        if (tags && Array.isArray(tags)) {
          tags.forEach((tag) => {
            if (tag.name) {
              newFacets.set(tag.name, (newFacets.get(tag.name) || 0) + 1);
            }
          });
        }
      });
    }
    return newFacets;
  }, [column, facetedRows]);

  // A kept filter can name a tag that is gone by now: it still filters, so it still shows.
  const goneTags: Tag[] = [...selectedValues].filter((name) => !availableTags.some((tag) => tag.name === name)).map((name) => ({ id: name, name, color: null }));
  const allTags = [...availableTags, ...goneTags];
  const selectedTags = allTags.filter((tag) => selectedValues.has(tag.name));

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8 border-dashed">
          <PlusCircle className="mr-2 h-4 w-4" />
          {title}
          {selectedValues?.size > 0 && (
            <>
              <Separator orientation="vertical" className="mx-2 h-4" />
              <Badge
                variant="secondary"
                className="rounded-sm px-1 font-normal lg:hidden"
              >
                {selectedValues.size}
              </Badge>
              <div className="hidden space-x-1 lg:flex">
                {selectedValues.size > 2 ? (
                  <Badge
                    variant="secondary"
                    className="rounded-sm px-1 font-normal"
                  >
                    {selectedValues.size} selected
                  </Badge>
                ) : (
                  selectedTags.map((tag) => (
                    <Badge
                      variant="secondary"
                      key={tag.id}
                      className="rounded-sm px-1 font-normal"
                      style={tagStyle(tag.color)}
                    >
                      {tag.name}
                    </Badge>
                  ))
                )}
              </div>
            </>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[240px] p-0" align="start">
        <Command>
          <CommandInput placeholder={title} />
          <CommandList>
            <CommandEmpty>
              {isLoading ? "Loading tags..." : "No tags found."}
            </CommandEmpty>
            <CommandGroup>
              {allTags.map((tag) => {
                const isSelected = selectedValues.has(tag.name);
                return (
                  <CommandItem
                    key={tag.id}
                    onSelect={() => {
                      if (isSelected) {
                        selectedValues.delete(tag.name);
                      } else {
                        selectedValues.add(tag.name);
                      }
                      const filterValues = Array.from(selectedValues);
                      column?.setFilterValue(
                        filterValues.length ? filterValues : undefined
                      );
                    }}
                  >
                    <div
                      className={cn(
                        "mr-2 flex h-4 w-4 items-center justify-center rounded-sm border border-primary",
                        isSelected
                          ? "bg-primary text-primary-foreground"
                          : "opacity-50 [&_svg]:invisible"
                      )}
                    >
                      <Check />
                    </div>
                    <div
                      className="w-3 h-3 shrink-0 rounded-full mr-2"
                      style={{ backgroundColor: tag.color || "#64748b" }}
                    />
                    <span className="truncate" title={tag.name}>{tag.name}</span>
                    {facets?.get(tag.name) && (
                      <span className="ml-auto flex h-4 w-4 items-center justify-center font-mono text-xs">
                        {facets.get(tag.name)}
                      </span>
                    )}
                  </CommandItem>
                );
              })}
            </CommandGroup>
            {selectedValues.size > 0 && (
              <>
                <CommandSeparator />
                <CommandGroup>
                  <CommandItem
                    onSelect={() => column?.setFilterValue(undefined)}
                    className="justify-center text-center"
                  >
                    Clear filters
                  </CommandItem>
                </CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
} 