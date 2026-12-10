"use client";

import React from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { MapPin } from "lucide-react";
import { buildLocationMetadataMap, getLocationDisplayMetadata } from "@/lib/location-service";
import { useLocationMetadata } from "@/hooks/use-locations";

interface LocationFilterDropdownProps {
  selectedLocation: "all" | string;
  availableLocations: string[];
  onLocationChange: (location: "all" | string) => void;
  className?: string;
}

export function LocationFilterDropdown({
  selectedLocation,
  availableLocations,
  onLocationChange,
  className = "",
}: LocationFilterDropdownProps) {
  const { locations: dynamicLocations } = useLocationMetadata();
  const metadataMap = React.useMemo(() => {
    if (dynamicLocations.length > 0) {
      return buildLocationMetadataMap(dynamicLocations);
    }
    return {};
  }, [dynamicLocations]);

  const getMetadata = (code: string) => {
    return getLocationDisplayMetadata(code, metadataMap);
  };

  if (availableLocations.length <= 1) {
    return null; // Don't show dropdown if only one location
  }

  return (
    <Select
      value={selectedLocation}
      onValueChange={(value) => onLocationChange(value)}
    >
      {/* The selected option brings its own icon (pin or flag), so the trigger adds none. */}
      <SelectTrigger className={`w-[200px] ${className}`} aria-label="Location">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">
          <div className="flex items-center gap-2">
            <MapPin className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <span>All Locations</span>
          </div>
        </SelectItem>
        {availableLocations.map((location) => {
          const metadata = getMetadata(location);
          return (
            <SelectItem key={location} value={location}>
              <div className="flex items-center gap-2">
                {metadata?.flag && <span className="text-lg">{metadata.flag}</span>}
                <span>{metadata?.name || location}</span>
              </div>
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}
