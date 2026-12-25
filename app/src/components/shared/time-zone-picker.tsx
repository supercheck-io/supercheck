"use client";

import { useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";

import { timeZoneOptions } from "@/components/maintenance/format";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/** The browser's own time zone, as the default for a new schedule. */
export const localTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

/** Searchable list of every IANA time zone. Give it a `<Label htmlFor={id}>`. */
export function TimeZonePicker({ id, value, onChange, disabled, "aria-describedby": describedBy }: {
  id: string;
  value: string;
  onChange: (zone: string) => void;
  disabled?: boolean;
  "aria-describedby"?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button id={id} type="button" variant="outline" role="combobox" aria-expanded={open} disabled={disabled} className="w-full justify-between font-normal" aria-describedby={describedBy}>
          <span className="truncate">{value}</span>
          <ChevronsUpDown className="h-4 w-4 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-0" align="start">
        <Command>
          <CommandInput placeholder="Search time zones" />
          <CommandList>
            <CommandEmpty>No time zone found</CommandEmpty>
            <CommandGroup>
              {timeZoneOptions(value).map((zone) => (
                <CommandItem key={zone} value={zone} onSelect={() => { onChange(zone); setOpen(false); }}>
                  <Check className={`mr-2 h-4 w-4 ${zone === value ? "opacity-100" : "opacity-0"}`} aria-hidden />
                  {zone}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
