import { isIncidentFullyInMaintenance } from "@/lib/maintenance/predicate";
import { incidentChecksSwitchedOff } from "@/lib/sre/incident-lifecycle";

type Executor = NonNullable<Parameters<typeof incidentChecksSwitchedOff>[1]>;

/** Why nobody is paged for this incident right now: planned maintenance, or every check behind it is paused, disabled or deleted. */
export async function pagingHeld(incidentId: string, now: Date, executor?: Executor): Promise<"maintenance" | "checks_off" | null> {
  if (await isIncidentFullyInMaintenance(incidentId, now, executor)) return "maintenance";
  return (await incidentChecksSwitchedOff(incidentId, executor)) ? "checks_off" : null;
}
