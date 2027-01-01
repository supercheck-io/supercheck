import { useQuery } from "@tanstack/react-query";

import { getSreServices } from "@/actions/sre-services";
import { useProjectContext } from "./use-project-context";

/** The project's services for a picker. The action reports a failure in its answer; thrown here, it is retried and shows as `error`. */
export function useSreServicePicker(enabled = true) {
  const { projectId } = useProjectContext();
  return useQuery({
    queryKey: ["sre-services", "picker", projectId],
    queryFn: async () => {
      const result = await getSreServices();
      if (!result.success) throw new Error(result.error);
      return result;
    },
    enabled: enabled && Boolean(projectId),
    staleTime: 60_000,
  });
}
