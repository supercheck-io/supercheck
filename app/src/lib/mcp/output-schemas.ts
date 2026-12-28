import { z } from "zod";

/**
 * Output schemas for every MCP tool, keyed by tool name. The SDK validates a successful result's `structuredContent`
 * against these, so they are deliberately permissive: every object passes unknown fields through, rows are only
 * required to carry an `id`, and nullable DTO fields are left unconstrained. Tighten a field only when the DTO
 * builder in tools.ts / sre-tools.ts guarantees it.
 *
 * Error results (`isError`) carry `{ code, message }` (plus `requiredScope` / `howToEnable` for scope_required) and
 * are not validated by the SDK, but clients may validate them, so every schema accepts those fields and makes the
 * success fields optional rather than rejecting an error.
 */
const errorFields = { code: z.string(), message: z.string(), requiredScope: z.string(), howToEnable: z.string() };

const out = (shape: z.ZodRawShape) => z.object(shape).partial().extend(errorFields).partial().passthrough();

const nextCursor = z.string().nullable();
const row = z.object({ id: z.string() }).passthrough();
const list = (key: string, extra: z.ZodRawShape = {}) => out({ [key]: z.array(row), nextCursor, ...extra });
const one = (key: string) => out({ [key]: row });
const record = z.record(z.string(), z.unknown());
const lifecycle = out({ incidentNumber: z.number(), changed: z.boolean() });
const window = out({
  id: z.string(),
  state: z.string(),
  occurrenceStartsAt: z.string().nullable(),
  occurrenceEndsAt: z.string().nullable(),
  overlapsWith: z.array(row),
});
const started = (extra: z.ZodRawShape) => out({ accepted: z.boolean(), investigationRunId: z.string(), next: z.string(), ...extra });

export const MCP_OUTPUT_SCHEMAS: Record<string, z.ZodType> = {
  get_context: out({
    project: z.object({ id: z.string(), name: z.string() }).passthrough().nullable(),
    role: z.string(),
    scopes: z.array(z.string()),
    missingScopes: z.array(z.string()),
    howToEnable: z.string(),
    organization: z.object({ pendingDeletion: z.boolean() }).passthrough(),
  }),
  list_tests: list("tests"),
  get_test: one("test"),
  list_jobs: list("jobs"),
  get_job: one("job"),
  list_runs: list("runs"),
  get_run: one("run"),
  list_monitors: list("monitors"),
  get_monitor: one("monitor"),
  list_incidents: list("incidents"),
  get_incident: one("incident"),
  get_incident_timeline: out({ events: z.array(row) }),
  list_notification_channels: list("channels"),
  get_incident_policy: out({ policy: record }),
  get_on_call: out({ schedules: z.array(row), policies: z.array(row), severities: z.array(z.string()), people: z.array(row), viewersNotOnCall: z.number(), pendingInvitations: z.number() }),
  get_incident_paging: out({ paging: record.nullable(), notPaged: record.nullable() }),
  escalate_incident: out({ escalated: z.boolean() }),
  pass_incident_page: out({ passed: z.boolean() }),
  add_on_call_cover: one("schedule"),
  list_maintenance_windows: out({ windows: z.array(row) }),
  get_maintenance_window: one("window"),
  list_requirements: list("requirements"),
  get_requirement: one("requirement"),
  list_status_pages: list("statusPages"),
  get_status_page: one("statusPage"),
  list_services: list("services"),
  get_service: one("service"),
  list_deployments: out({ deployments: z.array(row), truncated: z.boolean() }),
  list_variables: list("variables"),
  list_investigations: list("investigations"),
  get_investigation: one("investigation"),
  prepare_local_authoring: out({ note: z.string(), commands: z.array(z.string()) }),

  assign_incident: lifecycle,
  acknowledge_incident: lifecycle.extend({ acknowledgedBy: z.string().optional(), stillOnIt: z.boolean().optional() }),
  resolve_incident: lifecycle,
  add_incident_note: lifecycle,
  update_incident: lifecycle,
  create_incident: out({ id: z.string(), incidentNumber: z.number(), warning: z.string(), similarOpen: z.array(row), note: z.string() }),
  update_incident_resources: out({ id: z.string(), added: z.unknown(), removed: z.unknown() }),
  save_incident_postmortem: out({ id: z.string(), saved: z.boolean() }),
  create_maintenance_window: window,
  update_maintenance_window: window,
  end_maintenance_window: window,
  extend_maintenance_window: window,
  cancel_maintenance_window: window,
  delete_maintenance_window: out({ id: z.string(), deleted: z.boolean() }),
  triage_incident: started({ incidentId: z.string() }),
  investigate_incident: started({}),
  generate_incident_brief: started({ incidentId: z.string() }),
};
