import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { useOpenedProjectId } from "@/hooks/use-project-context";
import { PROJECT_HEADER } from "@/lib/project-header";
import { addressProblem } from "@/lib/status-pages/address";
import type { AddressCheck } from "@/lib/status-pages/address-claims";

/** Long enough that a word is typed before it is checked. */
const PAUSE_MS = 400;

export interface AddressState {
  state: "empty" | "checking" | "free" | "problem" | "unknown";
  message?: string;
  suggestion?: string;
}

/** Whether a page can have this address, checked once the typing pauses. */
export function useStatusPageAddress(address: string, { statusPageId, saved }: { statusPageId?: string; /** The address the page has now. */ saved?: string | null } = {}): AddressState {
  const projectId = useOpenedProjectId();
  const [settled, setSettled] = useState(address);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(address), PAUSE_MS);
    return () => clearTimeout(timer);
  }, [address]);

  const asks = Boolean(settled) && settled !== saved;
  const { data, error, isPlaceholderData } = useQuery({
    queryKey: ["status-page-address", projectId, statusPageId ?? null, settled],
    enabled: asks,
    // Someone else can take the name meanwhile; the save checks it again.
    staleTime: 15_000,
    retry: false,
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<AddressCheck> => {
      const query = new URLSearchParams({ name: settled, ...(statusPageId && { statusPageId }) });
      const response = await fetch(`/api/status-pages/address?${query}`, { headers: projectId ? { [PROJECT_HEADER]: projectId } : {} });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || "Could not check the address");
      return body;
    },
  });

  if (!address) return { state: "empty" };
  if (address === saved) return { state: "free", message: "The address of this page" };
  const problem = addressProblem(address);
  const answer = settled === address && !isPlaceholderData ? data : undefined;
  if (problem) return { state: "problem", message: problem, suggestion: answer?.suggestion };
  if (settled === address && error) return { state: "unknown", message: error.message };
  if (!answer) return { state: "checking", message: "Checking..." };
  return answer.available ? { state: "free", message: "Free to use" } : { state: "problem", message: answer.message, suggestion: answer.suggestion };
}
