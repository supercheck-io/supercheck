/**
 * Status page service.
 *
 * Single implementation shared by the server actions (dashboard UI) and the
 * REST routes (CLI / API). Permission checks and cache revalidation stay in
 * the callers; everything else (validation, plan and feature gating,
 * custom-domain rules, cross-project checks, aggregation, audit logging)
 * lives here so both paths behave identically.
 */
import { removeCustomHostnameQuietly } from "@/lib/cloudflare-custom-hostnames";
import { lookupStatusPageDomainProofs } from "@/lib/status-page-domain-check";
import { notifyStatusPageClosed } from "@/lib/incident-notifications/notify-status-page-closed";
import { liveMonitor } from "@/lib/deletion/visibility";
import { randomUUID } from "crypto";
import { z } from "zod";
import { HEX_COLOR_REGEX, normalizeHexColor } from "@/lib/status-page-branding";
import { and, asc, eq, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { isDeletingError } from "@/lib/deletion/errors";
import { db } from "@/utils/db";
import {
  incidentComponents,
  incidents,
  monitors,
  sreServices,
  statusPageComponentMonitors,
  statusPageComponents,
  statusPages,
} from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { retireOrphanedSubscribers } from "@/lib/incident-notifications/retire-orphaned-subscribers";
import { checkStatusPageLimit, checkFeatureAvailability, checkResumeWithinPlan, withResumeWithinPlan } from "@/lib/middleware/plan-enforcement";
import { publishedPage } from "@/lib/billing/plan-caps";
import { acquireXactLock, insertWithinPlanLimit, notInDeletedProject, PlanLimitBusyError } from "@/lib/middleware/plan-limit-lock";
import { statusAggregationService } from "@/lib/status-aggregation.service";
import {
  getEffectiveStatusPageCnameTarget,
  getEffectiveStatusPageDomain,
  getStatusPageCustomDomainConfigError,
  isReservedStatusPageHostname,
} from "@/lib/status-page-domain";
import {
  normalizeStatusPageSupportContact,
  statusPageSupportContactSchema,
} from "@/lib/status-page-support";
import {
  subscriptionService,
  SubscriptionAccessDeniedError,
} from "@/lib/services/subscription-service";
import { generateProxyUrl } from "@/lib/asset-proxy";
import { removeServiceResourceLinks } from "@/lib/resource-deletion/linked-records";
import { writeStatusPageIncidentUpdate } from "@/lib/status-page-incident-update";
import { getSystemMessages } from "@/lib/status-page-system-messages";
import { FIRST_STATUS_PAGE_KEY } from "@/lib/first-run/types";
import { rememberCreated } from "@/lib/setup/setup-state";
import { checkStatusPageAddressRateLimit } from "@/lib/session-security";
import { addressProblem } from "./address";
import { addressRefusal, AddressTakenError, checkAddress, claimAddress, type AddressCheck } from "./address-claims";
import { isSupportedStatusPageLanguage } from "@/lib/status-page-translations";
import { isValidTimeZone } from "@/lib/maintenance/occurrence";

const UNVERIFIED_DOMAIN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface StatusPageServiceContext {
  userId: string;
  organizationId: string;
  projectId: string;
  /** Used only for audit metadata. */
  projectName?: string;
}

export type ServiceErrorCode =
  | "validation"
  | "not_found"
  | "forbidden"
  | "conflict"
  | "address_taken"
  | "stale"
  | "busy"
  | "internal";

export type ServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: ServiceErrorCode; message: string };

const fail = (code: ServiceErrorCode, message: string): { ok: false; code: ServiceErrorCode; message: string } => ({
  ok: false,
  code,
  message,
});

/** HTTP status for a service error code. */
export function httpStatusForServiceError(code: ServiceErrorCode): number {
  switch (code) {
    case "validation":
      return 400;
    case "not_found":
      return 404;
    case "forbidden":
      return 403;
    case "conflict":
    case "address_taken":
    case "stale":
      return 409;
    case "busy":
      return 429;
    default:
      return 500;
  }
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** The chosen address; null or empty goes back to the generated one alone. */
const addressField = z
  .string()
  .trim()
  .toLowerCase()
  .superRefine((value, ctx) => {
    const problem = value ? addressProblem(value) : null;
    if (problem) ctx.addIssue({ code: "custom", message: `Address: ${problem}` });
  })
  .transform((value) => value || null)
  .nullable()
  .optional();

export const createStatusPageSchema = z.object({
  name: z.string().trim().min(1, "Title is required").max(255),
  address: addressField,
  headline: z.string().max(255).optional(),
  pageDescription: z.string().max(2000, "Description too long").optional(),
});

export type CreateStatusPageInput = z.infer<typeof createStatusPageSchema>;

// Accepts #rgb or #rrggbb and stores the 6-digit form.
const hexColor = z
  .string()
  .regex(HEX_COLOR_REGEX, "Invalid hex color")
  .transform((v) => normalizeHexColor(v)!)
  .optional();

/** Settings fields (everything the settings form can change, without the page id). */
export const statusPageSettingsFieldsSchema = z.object({
  name: z.string().trim().min(1, "Title is required").max(255, "Title is too long").optional(),
  address: addressField,
  headline: z.string().max(255, "Headline too long").trim().optional(),
  pageDescription: z.string().max(2000, "Description too long").trim().optional(),
  supportUrl: statusPageSupportContactSchema.optional(),
  timezone: z
    .string()
    .max(50)
    .refine((value) => !value || isValidTimeZone(value), "Unknown time zone")
    .optional(),

  // Language for public status page (ISO 639-1 code)
  language: z
    .string()
    .min(2)
    .max(10)
    .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/, "Invalid language code")
    .optional(),

  // Custom domain with strict validation
  customDomain: z
    .string()
    .max(255)
    .regex(
      /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/,
      "Invalid domain format"
    )
    .transform((val) => val?.toLowerCase().trim())
    .optional()
    .or(z.literal("")),

  // Subscriber settings
  allowPageSubscribers: z.boolean().optional(),
  allowEmailSubscribers: z.boolean().optional(),
  allowWebhookSubscribers: z.boolean().optional(),
  allowSlackSubscribers: z.boolean().optional(),
  allowIncidentSubscribers: z.boolean().optional(),
  allowRssFeed: z.boolean().optional(),

  // Branding colors (hex codes)
  cssBodyBackgroundColor: hexColor,
  cssFontColor: hexColor,
  cssLightFontColor: hexColor,
  cssGreens: hexColor,
  cssYellows: hexColor,
  cssOranges: hexColor,
  cssBlues: hexColor,
  cssReds: hexColor,
  cssBorderColor: hexColor,
  cssGraphColor: hexColor,
  cssLinkColor: hexColor,
  cssNoData: hexColor,
});

export type StatusPageSettingsInput = z.infer<typeof statusPageSettingsFieldsSchema>;

/** The stored values a form was loaded with, for the fields it changes. */
const expectedSettingsSchema = z.partialRecord(
  statusPageSettingsFieldsSchema.keyof(),
  z.union([z.string(), z.boolean(), z.null()])
);

export type ExpectedStatusPageSettings = z.infer<typeof expectedSettingsSchema>;

const componentStatusEnum = z.enum([
  "operational",
  "degraded_performance",
  "partial_outage",
  "major_outage",
  "under_maintenance",
]);
const aggregationMethodEnum = z.enum(["worst_case", "best_case", "weighted_average", "majority_vote"]);
/** Same monitor can be listed twice by a client; collapse before the ownership check so it is not "not found". */
const monitorIdList = z
  .array(z.string().guid())
  .max(100, "A component can link at most 100 monitors")
  .transform((ids) => Array.from(new Set(ids)));
const monitorWeightMap = z
  .record(z.string().guid(), z.number().int().min(1).max(100))
  .refine((weights) => Object.keys(weights).length <= 100, "At most 100 monitor weights");
const componentName = z.string().trim().min(1, "Title is required").max(255, "Title is too long");

export const createComponentFieldsSchema = z.object({
  name: componentName,
  description: z.string().max(2000, "Description is too long").optional(),
  monitorIds: monitorIdList.optional(),
  status: componentStatusEnum.default("operational"),
  showcase: z.boolean().default(true),
  onlyShowIfDegraded: z.boolean().default(false),
  position: z.number().int().min(0).max(1000).default(0),
  aggregationMethod: aggregationMethodEnum.default("worst_case"),
  autoCreateIncidents: z.boolean().optional(),
  autoIncidentImpact: z.enum(["minor", "major", "critical"]).optional(),
  autoIncidentNotify: z.boolean().optional(),
  serviceId: z.string().guid().nullable().optional(),
  monitorWeights: monitorWeightMap.optional(),
  failureThreshold: z.number().int().min(1).max(100).default(1),
});

export const updateComponentFieldsSchema = z.object({
  name: componentName.optional(),
  description: z.string().max(2000, "Description is too long").optional().nullable(),
  monitorIds: monitorIdList.optional(),
  status: componentStatusEnum.optional(),
  showcase: z.boolean().optional(),
  onlyShowIfDegraded: z.boolean().optional(),
  position: z.number().int().min(0).max(1000).optional(),
  aggregationMethod: aggregationMethodEnum.optional(),
  autoCreateIncidents: z.boolean().optional(),
  autoIncidentImpact: z.enum(["minor", "major", "critical"]).optional(),
  autoIncidentNotify: z.boolean().optional(),
  serviceId: z.string().guid().nullable().optional(),
  monitorWeights: monitorWeightMap.optional(),
  failureThreshold: z.number().int().min(1).max(100).optional(),
});

export type CreateComponentInput = z.input<typeof createComponentFieldsSchema>;
export type UpdateComponentInput = z.input<typeof updateComponentFieldsSchema>;

/** Fields that only the server may set; REST callers sending them get a 400. */
export const SERVER_MANAGED_STATUS_PAGE_KEYS = ["subdomain", "customDomainVerified"] as const;

/** Returns an error message when the body tries to set a server-managed field, else null. */
export function findServerManagedKeyError(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const present = SERVER_MANAGED_STATUS_PAGE_KEYS.filter((key) => key in (body as object));
  if (present.length === 0) return null;
  return `${present.join(", ")} cannot be set by clients; ${present.length > 1 ? "they are" : "it is"} managed by the server`;
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

type StatusPageRow = typeof statusPages.$inferSelect;
type ComponentRow = typeof statusPageComponents.$inferSelect;

/** Same shape the GET /api/status-pages/[id] route returns for `statusPage`. */
export function toStatusPageDto(row: StatusPageRow) {
  return {
    ...row,
    faviconLogo: generateProxyUrl(row.faviconLogo),
    transactionalLogo: generateProxyUrl(row.transactionalLogo),
    heroCover: generateProxyUrl(row.heroCover),
    createdAt: row.createdAt?.toISOString() ?? null,
    updatedAt: row.updatedAt?.toISOString() ?? null,
  };
}

export interface ComponentDto {
  id: string;
  name: string;
  description: string | null;
  position: number;
  monitorIds: string[];
  status: ComponentRow["status"];
  showcase: boolean | null;
  onlyShowIfDegraded: boolean | null;
  aggregationMethod: string;
  failureThreshold: number;
  autoCreateIncidents: boolean;
  autoIncidentImpact: string;
  autoIncidentNotify: boolean;
  serviceId: string | null;
}

export function toComponentDto(row: ComponentRow, monitorIds: string[]): ComponentDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    position: row.position ?? 0,
    monitorIds,
    status: row.status,
    showcase: row.showcase,
    onlyShowIfDegraded: row.onlyShowIfDegraded,
    aggregationMethod: row.aggregationMethod,
    failureThreshold: row.failureThreshold,
    autoCreateIncidents: row.autoCreateIncidents,
    autoIncidentImpact: row.autoIncidentImpact,
    autoIncidentNotify: row.autoIncidentNotify,
    serviceId: row.serviceId ?? null,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const firstIssue = (error: z.ZodError, fallback = "Invalid data provided") =>
  error.issues[0]?.message || fallback;

async function findOwnedStatusPage(ctx: StatusPageServiceContext, statusPageId: string) {
  return db.query.statusPages.findFirst({
    where: and(
      eq(statusPages.id, statusPageId),
      eq(statusPages.organizationId, ctx.organizationId),
      eq(statusPages.projectId, ctx.projectId)
    ),
  });
}

async function monitorIdsForComponent(componentId: string): Promise<string[]> {
  const links = await db
    .select({ monitorId: statusPageComponentMonitors.monitorId })
    .from(statusPageComponentMonitors)
    .where(eq(statusPageComponentMonitors.componentId, componentId));
  return links.map((l) => l.monitorId);
}

const MONITORS_UNAVAILABLE = "One or more monitors not found or access denied";
class MonitorUnavailableError extends Error {}

/**
 * Lock the monitors (FOR KEY SHARE, in id order) before touching any link row, and require that none is being deleted.
 * A deletion takes the monitor FOR UPDATE, so it queues behind this transaction or this one sees the flag; locking the
 * monitor first also keeps a stable lock order against the deletion's link cleanup.
 */
async function lockLiveMonitors(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], ctx: StatusPageServiceContext, monitorIds: string[]) {
  if (monitorIds.length === 0) return;
  const ids = [...new Set(monitorIds)].sort();
  const rows = await tx.select({ id: monitors.id }).from(monitors)
    .where(and(inArray(monitors.id, ids), eq(monitors.projectId, ctx.projectId), liveMonitor()))
    .orderBy(monitors.id).for("key share");
  if (rows.length !== ids.length) throw new MonitorUnavailableError();
}

/** Verifies monitors and the optional service belong to the caller's project. */
async function verifyComponentReferences(
  ctx: StatusPageServiceContext,
  monitorIds: string[] | undefined,
  serviceId: string | null | undefined
): Promise<ServiceResult<null>> {
  if (monitorIds && monitorIds.length > 0) {
    const validMonitors = await db
      .select({ id: monitors.id })
      .from(monitors)
      .where(and(inArray(monitors.id, monitorIds), eq(monitors.projectId, ctx.projectId), liveMonitor()));

    if (validMonitors.length !== monitorIds.length) {
      return fail("validation", "One or more monitors not found or access denied");
    }
  }

  if (serviceId) {
    const service = await db.query.sreServices.findFirst({
      where: and(
        eq(sreServices.id, serviceId),
        eq(sreServices.organizationId, ctx.organizationId),
        eq(sreServices.projectId, ctx.projectId)
      ),
    });
    if (!service) return fail("validation", "Service not found or access denied");
  }

  return { ok: true, data: null };
}

// ---------------------------------------------------------------------------
// Status pages
// ---------------------------------------------------------------------------

const DRAFT_PAGE_CAP_MULTIPLIER = 3;
class TooManyDraftsError extends Error {}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const ADDRESS_TAKEN = "This address is taken. Choose another one.";

/** Counted per organization: each change takes a name away from everyone else for a while. */
async function refuseAddressChange(organizationId: string, address: string | null) {
  const refusal = address ? addressRefusal(address) : null;
  if (refusal) return fail("validation", `Address: ${refusal}`);
  const limit = await checkStatusPageAddressRateLimit("change", organizationId);
  return limit.allowed ? null : fail("busy", "Too many address changes. Try again in an hour.");
}

/** For the form, while someone types. */
export async function checkStatusPageAddress(
  ctx: Pick<StatusPageServiceContext, "userId" | "organizationId">,
  address: string,
  statusPageId?: string
): Promise<ServiceResult<AddressCheck>> {
  const limit = await checkStatusPageAddressRateLimit("check", ctx.userId);
  if (!limit.allowed) return fail("busy", "Too many checks. Wait a minute, then try again.");
  return { ok: true, data: await checkAddress(ctx.organizationId, address.trim().toLowerCase(), statusPageId) };
}

export async function createStatusPage(
  ctx: StatusPageServiceContext,
  input: unknown,
  /** Runs the insert inside one transaction with more work of the caller; throwing undoes the page. */
  within?: (tx: Tx, insertPage: () => Promise<StatusPageRow>) => Promise<StatusPageRow>
): Promise<ServiceResult<{ statusPage: StatusPageRow }>> {
  const parsed = createStatusPageSchema.safeParse(input);
  if (!parsed.success) return fail("validation", firstIssue(parsed.error));
  const validatedData = parsed.data;
  const { userId, organizationId, projectId } = ctx;
  const address = validatedData.address ?? null;
  if (address) {
    const refused = await refuseAddressChange(organizationId, address);
    if (refused) return refused;
  }

  // Subdomain is always server-generated; it is never accepted from a client. A chosen address comes on top of it.
  const subdomain = randomUUID().replace(/-/g, "");

  try {
    // Drafts take no plan slot, so total pages are bounded separately at a multiple of the plan's cap.
    let planCap: number | undefined;
    const outcome = await insertWithinPlanLimit({
      organizationId,
      resource: "status_pages",
      // A new page is a draft, so creation never spends a published slot: count 0 only checks the plan
      // exists and reads its cap. Publishing enforces the published cap; the ceiling below bounds drafts.
      check: async (org) => {
        const result = await checkStatusPageLimit(org, 0);
        planCap ??= result.limit;
        return result;
      },
      countRows: async (tx) => {
        const [row] = await tx
          .select({ count: sql<number>`count(*)` })
          .from(statusPages)
          .where(publishedPage(organizationId));
        return Number(row?.count || 0);
      },
      insert: async (outer) => {
        const insertPage = async (executor: typeof outer) => {
          if (planCap !== undefined) {
            const [total] = await executor
              .select({ count: sql<number>`count(*)` })
              .from(statusPages)
              .where(and(eq(statusPages.organizationId, organizationId), ne(statusPages.status, "archived"), notInDeletedProject(statusPages.projectId)));
            if (Number(total?.count || 0) >= planCap * DRAFT_PAGE_CAP_MULTIPLIER) throw new TooManyDraftsError();
          }
          const now = new Date();
          const [created] = await executor
            .insert(statusPages)
            .values({
              organizationId,
              projectId,
              name: validatedData.name,
              subdomain,
              address,
              headline: validatedData.headline || null,
              pageDescription: validatedData.pageDescription || null,
              status: "draft",
              createdByUserId: userId,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          return created;
        };
        if (!within && !address) return insertPage(outer);
        const run = (tx: Tx) => {
          const insert = () => (address ? claimAddress(tx, organizationId, address, () => insertPage(tx)) : insertPage(tx));
          return within ? within(tx, insert) : insert();
        };
        return outer === db ? db.transaction(run) : run(outer as Tx);
      },
    });

    if (!outcome.ok && outcome.busy) {
      return fail("busy", "Too many concurrent requests. Please retry shortly.");
    }
    if (!outcome.ok) {
      console.warn(`Status page limit reached for organization ${organizationId}: ${outcome.check.error}`);
      return fail("forbidden", outcome.check.error ?? "Status page limit reached");
    }
    const statusPage = outcome.row;

    await logAuditEvent({
      userId,
      action: "status_page_created",
      resource: "status_page",
      resourceId: statusPage.id,
      metadata: {
        organizationId,
        statusPageName: validatedData.name,
        projectId,
        projectName: ctx.projectName,
        subdomain: statusPage.subdomain,
        ...(address && { address }),
      },
      success: true,
    });

    return { ok: true, data: { statusPage } };
  } catch (dbError) {
    if (dbError instanceof AddressTakenError) return fail("address_taken", ADDRESS_TAKEN);
    if (dbError instanceof FirstPageExistsError) return fail("conflict", "This project already has a status page.");
    if (dbError instanceof PlanLimitBusyError) return fail("busy", "Too many concurrent requests. Please retry shortly.");
    if (dbError instanceof MonitorUnavailableError || isDeletingError(dbError)) return fail("validation", MONITORS_UNAVAILABLE);
    if (dbError instanceof TooManyDraftsError) {
      return fail("forbidden", "You have too many draft status pages. Delete unused drafts to create a new one.");
    }
    // Details stay in the server log; the client never sees raw database text.
    console.error("Error creating status page:", dbError);
    return fail("internal", "Failed to create status page. Please try again.");
  }
}

class FirstPageExistsError extends Error {}

export interface FirstStatusPage {
  id: string;
  /** Made by someone else, or changed since it was made here: a person must look at it before it goes public. */
  review: boolean;
  address: string | null;
}

/** The page the setup step made here, else any other draft of the project. */
async function findFirstStatusPage(ctx: StatusPageServiceContext, monitorId: string, executor: Pick<Tx, "execute">): Promise<FirstStatusPage | null> {
  const [page] = await executor.execute<{ id: string; address: string | null; own: boolean; as_made: boolean }>(sql`
    SELECT s.id, s.address, s.id::text = p.draft->'created'->>${FIRST_STATUS_PAGE_KEY} AS own,
      -- Every save of the page moves updated_at. A component's also moves with its status, so its text is compared.
      s.created_by_user_id = ${ctx.userId} AND s.updated_at = s.created_at AND
      (SELECT coalesce(bool_and(c.description IS NULL AND c.name = (SELECT m.name FROM monitors m WHERE m.id = ${monitorId}) AND (SELECT array_agg(l.monitor_id) FROM status_page_component_monitors l WHERE l.component_id = c.id) IS NOT DISTINCT FROM ARRAY[${monitorId}::uuid]), false)
       FROM status_page_components c WHERE c.status_page_id = s.id) AS as_made
    FROM status_pages s LEFT JOIN project_setup_state p ON p.project_id = s.project_id AND p.organization_id = s.organization_id
    WHERE s.organization_id = ${ctx.organizationId} AND s.project_id = ${ctx.projectId}
      AND (s.status = 'draft' OR (s.status = 'published' AND s.id::text = p.draft->'created'->>${FIRST_STATUS_PAGE_KEY}))
    ORDER BY own DESC NULLS LAST, s.created_at
    LIMIT 1`);
  return page ? { id: page.id, address: page.address, review: !(page.own && page.as_made) } : null;
}

/**
 * The status page of the setup step: the one it made before, or a new draft that shows the first site. Page, component
 * and the note of which page it is are saved together under a lock per project, so two tabs get the same page.
 * With an address, a page this step made before (by a preview) gets it too; a page that needs a look first is left alone.
 */
export async function getOrCreateFirstStatusPage(ctx: StatusPageServiceContext, monitorId: string, address?: string): Promise<ServiceResult<FirstStatusPage>> {
  try {
    const [monitor] = await db
      .select({ name: monitors.name, target: monitors.target })
      .from(monitors)
      .where(and(eq(monitors.id, monitorId), eq(monitors.organizationId, ctx.organizationId), eq(monitors.projectId, ctx.projectId), liveMonitor()));
    if (!monitor) return fail("validation", MONITORS_UNAVAILABLE);
    let page = await findFirstStatusPage(ctx, monitorId, db);
    if (page) return addFirstPageAddress(ctx, page, address);

    let component: ComponentRow | undefined;
    const name = `${new URL(monitor.target).host.replace(/^www\./i, "")} status`;
    const made = await createStatusPage(ctx, { name, address }, async (tx, insertPage) => {
      await acquireXactLock(tx, `first-status-page:${ctx.projectId}`);
      page = await findFirstStatusPage(ctx, monitorId, tx);
      if (page) throw new FirstPageExistsError();
      const created = await insertPage();
      component = await insertComponent(tx, ctx, created.id, createComponentFieldsSchema.parse({ name: monitor.name, monitorIds: [monitorId] }));
      await rememberCreated(tx, ctx.organizationId, ctx.projectId, FIRST_STATUS_PAGE_KEY, created.id);
      return created;
    });
    if (page) return addFirstPageAddress(ctx, page, address);
    if (!made.ok) return made;
    const id = made.data.statusPage.id;
    await logAuditEvent({
      userId: ctx.userId,
      action: "component_created",
      resource: "status_page_component",
      resourceId: component!.id,
      metadata: { organizationId: ctx.organizationId, componentName: monitor.name, statusPageId: id, projectId: ctx.projectId, projectName: ctx.projectName, monitorIds: [monitorId] },
      success: true,
    });
    return { ok: true, data: { id, address: made.data.statusPage.address, review: false } };
  } catch (error) {
    console.error("Error preparing the first status page:", error);
    return fail("internal", "Failed to create status page. Please try again.");
  }
}

/** Leaves updated_at alone, which tells whether a person changed the page since it was made. */
async function addFirstPageAddress(ctx: StatusPageServiceContext, page: FirstStatusPage, input: string | undefined): Promise<ServiceResult<FirstStatusPage>> {
  const parsed = addressField.safeParse(input);
  if (!parsed.success) return fail("validation", firstIssue(parsed.error));
  const address = parsed.data;
  if (!address || page.review || page.address === address) return { ok: true, data: page };
  const refused = await refuseAddressChange(ctx.organizationId, address);
  if (refused) return refused;
  try {
    await db.transaction((tx) =>
      claimAddress(tx, ctx.organizationId, address, () =>
        tx.update(statusPages).set({ address }).where(and(eq(statusPages.id, page.id), eq(statusPages.organizationId, ctx.organizationId), eq(statusPages.projectId, ctx.projectId)))
      )
    );
  } catch (error) {
    if (error instanceof AddressTakenError) return fail("address_taken", ADDRESS_TAKEN);
    throw error;
  }
  await logAddressChange(ctx, page.id, page.address, address);
  return { ok: true, data: { ...page, address } };
}

const logAddressChange = (ctx: StatusPageServiceContext, statusPageId: string, from: string | null, to: string | null) =>
  logAuditEvent({
    userId: ctx.userId,
    action: "status_page_address_changed",
    resource: "status_page",
    resourceId: statusPageId,
    metadata: { organizationId: ctx.organizationId, projectId: ctx.projectId, projectName: ctx.projectName, from, to },
    success: true,
  });

class CustomDomainConflictError extends Error {}
class StatusPageGoneError extends Error {}
class StaleSettingsError extends Error {}

/** With `expected` in the input, a field that someone else changed since it was loaded refuses the save as `stale`. */
export async function updateStatusPageSettings(
  ctx: StatusPageServiceContext,
  statusPageId: string,
  input: unknown
): Promise<ServiceResult<null>> {
  const { userId, organizationId, projectId } = ctx;
  try {
    if (!z.string().guid("Invalid status page ID").safeParse(statusPageId).success) {
      return fail("validation", "Invalid status page ID");
    }
    const parsed = statusPageSettingsFieldsSchema.extend({ expected: expectedSettingsSchema.optional() }).safeParse(input);
    if (!parsed.success) return fail("validation", firstIssue(parsed.error, "Invalid input data"));
    const { expected, ...settings } = parsed.data;

    // SECURITY: Verify status page belongs to this organization AND project
    const statusPage = await findOwnedStatusPage(ctx, statusPageId);
    if (!statusPage) {
      console.warn(
        `[SECURITY] User ${userId} attempted to update status page ${statusPageId} without ownership`
      );
      return fail("not_found", "Status page not found or access denied");
    }
    // A saved unsupported code (shown in English) may be sent back unchanged by an unrelated edit.
    if (settings.language && settings.language !== statusPage.language && !isSupportedStatusPageLanguage(settings.language)) {
      return fail("validation", `Status pages are not available in the language "${settings.language}"`);
    }

    const addressChanged = settings.address !== undefined && settings.address !== statusPage.address;
    const claimedAddress = addressChanged ? settings.address : null;
    if (addressChanged) {
      const refused = await refuseAddressChange(organizationId, settings.address ?? null);
      if (refused) return refused;
    }

    const updatePayload: Record<string, unknown> = {
      ...settings,
      updatedAt: new Date(),
    };

    // Set when a new hostname is being claimed; the release and uniqueness check run in the update transaction.
    let claimDomain: string | undefined;

    // If custom domain is being changed, reset verification status
    if (settings.customDomain !== undefined && settings.customDomain !== statusPage.customDomain) {
      updatePayload.customDomainVerified = false;
      updatePayload.customDomainClaimedAt = settings.customDomain ? new Date() : null;
      updatePayload.customDomainMissingProofChecks = 0;

      if (settings.customDomain) {
        // Only a changed value must be a full hostname, so an older one-word domain never blocks other saves.
        if (!settings.customDomain.includes(".")) {
          return fail("validation", "Enter a full hostname, such as status.example.com");
        }
        const availability = await checkFeatureAvailability(organizationId, "customDomains");
        if (!availability.available) {
          return fail("forbidden", availability.error ?? "Custom domains are not available on your plan.");
        }
        const customDomainConfigError = getStatusPageCustomDomainConfigError();
        if (customDomainConfigError) {
          return fail("validation", customDomainConfigError);
        }

        const baseDomain = getEffectiveStatusPageDomain();
        const customDomainCnameTarget = getEffectiveStatusPageCnameTarget();
        if (isReservedStatusPageHostname(settings.customDomain, baseDomain)) {
          return fail(
            "validation",
            `Custom domain cannot use ${baseDomain} or its subdomains. Use a separate hostname and point its CNAME to ${customDomainCnameTarget}.`
          );
        }

        claimDomain = settings.customDomain;
      }
    }

    // Normalize empty values to null for proper DB storage (unique constraint compatibility)
    if (updatePayload.customDomain === "") updatePayload.customDomain = null;
    if (updatePayload.headline === "") updatePayload.headline = null;
    if (updatePayload.pageDescription === "") updatePayload.pageDescription = null;

    if (settings.supportUrl !== undefined) {
      updatePayload.supportUrl = normalizeStatusPageSupportContact(settings.supportUrl);
    }

    // A claimant whose page-bound ownership TXT record resolves may take a hostname from a holder
    // whose own record does not: when both records exist (an old owner left theirs behind) the
    // hostname is not handed over. The DNS lookups run before the transaction, so no row lock waits
    // on the network; the release below is pinned to the holder seen here.
    let takeoverHolderId: string | undefined;
    if (claimDomain) {
      const holder = await db.query.statusPages.findFirst({
        where: and(eq(statusPages.customDomain, claimDomain), ne(statusPages.id, statusPageId)),
        columns: { id: true },
      });
      const proofs = holder ? await lookupStatusPageDomainProofs(claimDomain, [statusPage.id, holder.id]) : undefined;
      if (holder && proofs?.[statusPage.id] === "present" && proofs[holder.id] === "absent") {
        takeoverHolderId = holder.id;
      }
    }

    // The release, the uniqueness check and the update commit together, so a
    // conflict or a failed update never leaves the previous owner's domain released.
    const releasedHolders: { id: string; organizationId: string }[] = [];
    await db.transaction(async (tx) => {
      if (claimDomain) {
        // An unverified claim must not block the real owner forever: release it once
        // UNVERIFIED_DOMAIN_TTL_MS has passed since it was made (claimed_at, not edits;
        // rows from before the column fall back to updated_at).
        const released = await tx
          .update(statusPages)
          .set({ customDomain: null, customDomainVerified: false, customDomainClaimedAt: null, customDomainMissingProofChecks: 0 })
          .where(
            and(
              eq(statusPages.customDomain, claimDomain),
              ne(statusPages.id, statusPageId),
              or(
                takeoverHolderId ? eq(statusPages.id, takeoverHolderId) : undefined,
                and(
                  eq(statusPages.customDomainVerified, false),
                  sql`coalesce(${statusPages.customDomainClaimedAt}, ${statusPages.updatedAt}) < ${new Date(Date.now() - UNVERIFIED_DOMAIN_TTL_MS).toISOString()}::timestamptz`
                )
              )
            )
          )
          .returning({ id: statusPages.id, organizationId: statusPages.organizationId });
        releasedHolders.push(...released);

        const existingDomain = await tx.query.statusPages.findFirst({
          where: and(eq(statusPages.customDomain, claimDomain), ne(statusPages.id, statusPageId)),
          columns: { id: true },
        });
        if (existingDomain) throw new CustomDomainConflictError();
      }

      const ownPage = and(
        eq(statusPages.id, statusPageId),
        eq(statusPages.organizationId, organizationId),
        eq(statusPages.projectId, projectId)
      );
      if (expected) {
        // Values, not updated_at: publishing, uploads and domain checks move that too. A value that is
        // already the one being saved passes, so a repeat after a lost answer is not refused.
        const [current] = await tx.select().from(statusPages).where(ownPage).for("update");
        const changedMeanwhile = (Object.keys(expected) as (keyof typeof expected)[]).some(
          (key) =>
            settings[key] !== undefined &&
            current &&
            current[key] !== expected[key] &&
            current[key] !== updatePayload[key]
        );
        if (changedMeanwhile) throw new StaleSettingsError();
      }

      const save = async () => tx.update(statusPages).set(updatePayload).where(ownPage).returning({ id: statusPages.id });
      const updated = await (claimedAddress ? claimAddress(tx, organizationId, claimedAddress, save) : save());
      // The page was deleted meanwhile, for example while the DNS lookup ran: roll the release back too.
      if (!updated.length) throw new StatusPageGoneError();
    });

    // The page that lost the hostname gets its own audit row; the claimant's org is on the settings event below.
    for (const holder of releasedHolders) {
      await logAuditEvent({
        organizationId: holder.organizationId,
        action: "status_page_domain_released",
        resource: "status_page",
        resourceId: holder.id,
        metadata: { domain: claimDomain, reason: takeoverHolderId === holder.id ? "claimed_with_dns_proof" : "unverified_claim_expired" },
        success: true,
        // Not the claimant's request context: this row belongs to another organization.
        ipAddress: "system",
        userAgent: "system",
      });
    }

    // The old hostname no longer belongs to this page; stop serving it on Cloud.
    if (settings.customDomain !== undefined && statusPage.customDomain && settings.customDomain !== statusPage.customDomain) {
      void removeCustomHostnameQuietly(statusPage.customDomain); // never throws; don't make the save wait on Cloudflare
    }

    await logAuditEvent({
      userId,
      action: "status_page_settings_updated",
      resource: "status_page",
      resourceId: statusPageId,
      metadata: {
        organizationId,
        projectId,
        changedFields: Object.keys(settings),
      },
      success: true,
    });
    if (addressChanged) await logAddressChange(ctx, statusPageId, statusPage.address, settings.address ?? null);

    return { ok: true, data: null };
  } catch (error) {
    if (error instanceof AddressTakenError) return fail("address_taken", ADDRESS_TAKEN);
    console.error("Error updating status page settings:", error);

    if (error instanceof StatusPageGoneError) return fail("not_found", "Status page not found or access denied");
    if (error instanceof StaleSettingsError) {
      return fail("stale", "These settings were changed by someone else or in another tab. Nothing was saved. Copy your text, reload the page and try again.");
    }

    if (
      error instanceof CustomDomainConflictError ||
      (error &&
        typeof error === "object" &&
        "code" in error &&
        (error as { code?: string }).code === "23505")
    ) {
      return fail("conflict", "This custom domain is already in use by another status page. If you own the domain, add this page's ownership TXT record at _supercheck-challenge.<hostname>, wait for DNS to update, then save again.");
    }

    return fail("internal", "Failed to update settings. Please try again.");
  }
}

export type StatusPageTargetStatus = "published" | "draft" | "archived";

/**
 * Everything that must hold before a page can go live: an active subscription, ownership and at least one
 * public component. Read-only, so callers can run it before applying any other change.
 */
export async function checkPublishPreconditions(
  ctx: StatusPageServiceContext,
  statusPageId: string
): Promise<ServiceResult<{ statusPage: StatusPageRow }>> {
  const { userId, organizationId } = ctx;
  try {
    if (!z.string().guid().safeParse(statusPageId).success) {
      return fail("validation", "Invalid status page ID");
    }

    // An expired trial or lapsed subscription must not bring an archived page back online.
    try {
      await subscriptionService.blockUntilSubscribed(organizationId);
      await subscriptionService.requireValidPolarCustomer(organizationId);
    } catch (error) {
      // SubscriptionAccessDeniedError messages are written for end users; anything else is internal.
      if (error instanceof SubscriptionAccessDeniedError) {
        return fail("forbidden", error.message);
      }
      throw error;
    }

    // SECURITY: Verify ownership
    const statusPage = await findOwnedStatusPage(ctx, statusPageId);
    if (!statusPage) {
      console.warn(
        `[SECURITY] User ${userId} attempted to publish status page ${statusPageId} without ownership`
      );
      return fail("not_found", "Status page not found or access denied");
    }

    if (statusPage.status !== "published") {
      const cap = await checkResumeWithinPlan(organizationId, "status_page");
      if (!cap.allowed) return fail("forbidden", cap.error);
    }

    const visibleComponent = await db.query.statusPageComponents.findFirst({
      where: and(eq(statusPageComponents.statusPageId, statusPageId), eq(statusPageComponents.showcase, true)),
      columns: { id: true },
    });
    if (!visibleComponent) {
      return fail("validation", "Add at least one public component before publishing.");
    }
    return { ok: true, data: { statusPage } };
  } catch (error) {
    console.error("Error checking publish preconditions:", error);
    return fail("internal", "Failed to publish status page. Please try again.");
  }
}

/**
 * Publish, unpublish (draft) or archive a status page.
 * "draft" and "archived" both go through the unpublish path.
 */
export async function setStatusPagePublished(
  ctx: StatusPageServiceContext,
  statusPageId: string,
  target: StatusPageTargetStatus
): Promise<ServiceResult<{ statusPage: StatusPageRow }>> {
  const { userId, organizationId, projectId } = ctx;
  const publishing = target === "published";
  const verb = publishing ? "publish" : "unpublish";
  let wasPublished = false;
  let wentOffline = false;

  try {
    if (!z.string().guid().safeParse(statusPageId).success) {
      return fail("validation", "Invalid status page ID");
    }

    if (publishing) {
      const preconditions = await checkPublishPreconditions(ctx, statusPageId);
      if (!preconditions.ok) return preconditions;
    } else {
      // SECURITY: Verify ownership
      const statusPage = await findOwnedStatusPage(ctx, statusPageId);
      wasPublished = statusPage?.status === "published";
      if (!statusPage) {
        console.warn(
          `[SECURITY] User ${userId} attempted to ${verb} status page ${statusPageId} without ownership`
        );
        return fail("not_found", "Status page not found or access denied");
      }
    }

    const write = async (executor: Pick<typeof db, "update">) => {
      const [row] = await executor
        .update(statusPages)
        .set({ status: target, updatedAt: new Date() })
        .where(and(eq(statusPages.id, statusPageId), eq(statusPages.organizationId, organizationId)))
        .returning();
      return row;
    };
    let updatedStatusPage;
    if (publishing) {
      // A page coming back online takes a plan slot: count and write under the plan-limit lock.
      const published = await withResumeWithinPlan(organizationId, "status_page", statusPageId, write);
      if ("busy" in published) return fail("busy", "Too many concurrent requests. Please retry shortly.");
      if (!published.ok) return fail("forbidden", published.denied.error);
      updatedStatusPage = published.value;
    } else {
      // Only the request that moves the row out of "published" notifies, so two simultaneous unpublishes send one notice.
      const [moved] = wasPublished
        ? await db
            .update(statusPages)
            .set({ status: target, updatedAt: new Date() })
            .where(and(eq(statusPages.id, statusPageId), eq(statusPages.organizationId, organizationId), eq(statusPages.status, "published")))
            .returning()
        : [];
      wentOffline = Boolean(moved);
      updatedStatusPage = moved ?? (await write(db));
    }

    if (!updatedStatusPage) {
      return fail("not_found", "Status page not found or access denied"); // deleted meanwhile
    }

    await logAuditEvent({
      userId,
      action: publishing
        ? "status_page_published"
        : target === "archived"
          ? "status_page_archived"
          : "status_page_unpublished",
      resource: "status_page",
      resourceId: statusPageId,
      metadata: {
        organizationId,
        statusPageName: updatedStatusPage.name,
        subdomain: updatedStatusPage.subdomain,
        projectId,
        projectName: ctx.projectName,
      },
      success: true,
    });

    // Only a page that was live has subscribers expecting updates; draft -> archived sends nothing.
    if (wentOffline) void notifyStatusPageClosed(statusPageId);

    return { ok: true, data: { statusPage: updatedStatusPage } };
  } catch (error) {
    console.error(`Error ${verb}ing status page:`, error);
    return fail("internal", `Failed to ${verb} status page. Please try again.`);
  }
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

export async function listComponents(
  ctx: StatusPageServiceContext,
  statusPageId: string
): Promise<ServiceResult<{ components: ComponentDto[] }>> {
  try {
    const statusPage = await findOwnedStatusPage(ctx, statusPageId);
    if (!statusPage) return fail("not_found", "Status page not found or access denied");

    const rows = await db.query.statusPageComponents.findMany({
      where: eq(statusPageComponents.statusPageId, statusPageId),
      orderBy: [asc(statusPageComponents.position), asc(statusPageComponents.createdAt)],
      with: { monitors: { columns: { monitorId: true } } },
    });

    return {
      ok: true,
      data: {
        components: rows.map((row) => toComponentDto(row, row.monitors.map((m) => m.monitorId))),
      },
    };
  } catch (error) {
    console.error("Error listing components:", error);
    return fail("internal", "Failed to list components. Please try again.");
  }
}

/** The row and its monitor links, in the caller's transaction. */
async function insertComponent(tx: Tx, ctx: StatusPageServiceContext, statusPageId: string, validatedData: z.output<typeof createComponentFieldsSchema>): Promise<ComponentRow> {
  const monitorIds = validatedData.monitorIds ?? [];
  await lockLiveMonitors(tx, ctx, monitorIds);
  const [created] = await tx
    .insert(statusPageComponents)
    .values({
      statusPageId,
      name: validatedData.name,
      description: validatedData.description || null,
      status: validatedData.status,
      showcase: validatedData.showcase,
      onlyShowIfDegraded: validatedData.onlyShowIfDegraded,
      position: validatedData.position,
      aggregationMethod: validatedData.aggregationMethod,
      failureThreshold: validatedData.failureThreshold,
      autoCreateIncidents: validatedData.autoCreateIncidents ?? false,
      autoIncidentImpact: validatedData.autoIncidentImpact ?? "major",
      autoIncidentNotify: validatedData.autoIncidentNotify ?? true,
      serviceId: validatedData.serviceId,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .returning();
  if (monitorIds.length > 0) {
    await tx.insert(statusPageComponentMonitors).values(
      monitorIds.map((monitorId) => ({
        componentId: created.id,
        monitorId,
        weight: validatedData.monitorWeights?.[monitorId] ?? 1,
        createdAt: new Date(),
      }))
    );
  }
  return created;
}

export async function createComponent(
  ctx: StatusPageServiceContext,
  statusPageId: string,
  input: CreateComponentInput
): Promise<ServiceResult<{ component: ComponentRow; monitorIds: string[] }>> {
  const { userId, organizationId, projectId } = ctx;
  try {
    if (!z.string().guid().safeParse(statusPageId).success) {
      return fail("validation", "Invalid status page ID");
    }
    const parsed = createComponentFieldsSchema.safeParse(input);
    if (!parsed.success) return fail("validation", firstIssue(parsed.error));
    const validatedData = parsed.data;

    // SECURITY: Verify status page belongs to this organization and project
    const statusPage = await findOwnedStatusPage(ctx, statusPageId);
    if (!statusPage) {
      console.warn(
        `[SECURITY] User ${userId} attempted to create component for status page ${statusPageId} without ownership`
      );
      return fail("not_found", "Status page not found or access denied");
    }

    const refs = await verifyComponentReferences(ctx, validatedData.monitorIds, validatedData.serviceId);
    if (!refs.ok) return refs;

    const monitorIds = validatedData.monitorIds ?? [];
    // The row and its monitor links commit together, so a failed link never leaves a component behind.
    let component = await db.transaction((tx) => insertComponent(tx, ctx, statusPageId, validatedData));

    if (monitorIds.length > 0) {
      // If caller didn't explicitly set status, derive from linked monitor statuses
      if (input.status === undefined) {
        await statusAggregationService.updateComponentStatus(component.id);
        const refreshed = await db.query.statusPageComponents.findFirst({
          where: eq(statusPageComponents.id, component.id),
        });
        if (refreshed) component = refreshed;
      }
    }

    await logAuditEvent({
      userId,
      action: "component_created",
      resource: "status_page_component",
      resourceId: component.id,
      metadata: {
        organizationId,
        componentName: validatedData.name,
        statusPageId,
        projectId,
        projectName: ctx.projectName,
        monitorIds: validatedData.monitorIds,
        aggregationMethod: validatedData.aggregationMethod,
        failureThreshold: validatedData.failureThreshold,
      },
      success: true,
    });

    return { ok: true, data: { component, monitorIds } };
  } catch (error) {
    if (error instanceof MonitorUnavailableError || isDeletingError(error)) return fail("validation", MONITORS_UNAVAILABLE);
    console.error("Error creating component:", error);
    return fail("internal", "Failed to create component. Please try again.");
  }
}

/** Whether an incident or maintenance other than the component's own automatic incident sets its status now. */
async function heldByOpenIncident(componentId: string): Promise<boolean> {
  const [held] = await db
    .select({ id: incidents.id })
    .from(incidentComponents)
    .innerJoin(incidents, eq(incidents.id, incidentComponents.incidentId))
    .where(
      and(
        eq(incidentComponents.componentId, componentId),
        notInArray(incidents.status, ["resolved", "scheduled"]),
        sql`${incidents.sourceComponentId} is distinct from ${componentId}`
      )
    )
    .limit(1);
  return held !== undefined;
}

export async function updateComponent(
  ctx: StatusPageServiceContext,
  statusPageId: string,
  componentId: string,
  input: UpdateComponentInput
): Promise<ServiceResult<{ component: ComponentRow; monitorIds: string[] }>> {
  const { userId, organizationId, projectId } = ctx;
  try {
    const ids = z.object({ a: z.string().guid(), b: z.string().guid() }).safeParse({
      a: statusPageId,
      b: componentId,
    });
    if (!ids.success) return fail("validation", "Invalid ID format");
    const parsed = updateComponentFieldsSchema.safeParse(input);
    if (!parsed.success) return fail("validation", firstIssue(parsed.error));
    const validatedData = parsed.data;

    // SECURITY: Verify status page belongs to this organization and project
    const statusPage = await findOwnedStatusPage(ctx, statusPageId);
    if (!statusPage) {
      console.warn(
        `[SECURITY] User ${userId} attempted to update component for status page ${statusPageId} without ownership`
      );
      return fail("not_found", "Status page not found or access denied");
    }

    const existingComponent = await db.query.statusPageComponents.findFirst({
      where: and(
        eq(statusPageComponents.id, componentId),
        eq(statusPageComponents.statusPageId, statusPageId)
      ),
    });
    if (!existingComponent) return fail("not_found", "Component not found or access denied");

    const refs = await verifyComponentReferences(ctx, validatedData.monitorIds, validatedData.serviceId);
    if (!refs.ok) return refs;

    // Build update object with only provided fields
    const updateData: Partial<typeof statusPageComponents.$inferInsert> = { updatedAt: new Date() };
    if (validatedData.name !== undefined) updateData.name = validatedData.name;
    if (validatedData.description !== undefined) updateData.description = validatedData.description;
    if (validatedData.status !== undefined) updateData.status = validatedData.status;
    // A new status set by hand replaces the outage a manual resolve kept, so reconciliation must not reset it. A client may
    // send every field, so an unchanged one keeps the suppression. Compared on the locked row, not the read above.
    const suppression =
      validatedData.status === undefined
        ? {}
        : {
            autoIncidentSuppressed: sql`CASE WHEN ${statusPageComponents.status} = ${validatedData.status} THEN ${statusPageComponents.autoIncidentSuppressed} ELSE false END`,
          };
    if (validatedData.showcase !== undefined) updateData.showcase = validatedData.showcase;
    if (validatedData.onlyShowIfDegraded !== undefined)
      updateData.onlyShowIfDegraded = validatedData.onlyShowIfDegraded;
    if (validatedData.position !== undefined) updateData.position = validatedData.position;
    if (validatedData.aggregationMethod !== undefined)
      updateData.aggregationMethod = validatedData.aggregationMethod;
    if (validatedData.failureThreshold !== undefined)
      updateData.failureThreshold = validatedData.failureThreshold;
    if (validatedData.autoCreateIncidents !== undefined)
      updateData.autoCreateIncidents = validatedData.autoCreateIncidents;
    if (validatedData.autoIncidentImpact !== undefined)
      updateData.autoIncidentImpact = validatedData.autoIncidentImpact;
    if (validatedData.autoIncidentNotify !== undefined)
      updateData.autoIncidentNotify = validatedData.autoIncidentNotify;
    if (validatedData.serviceId !== undefined) updateData.serviceId = validatedData.serviceId;

    // Row update and link replacement commit together, so a failed insert cannot leave a half-applied component.
    const linkedMonitorIds = validatedData.monitorIds;
    const updated = await db.transaction(async (tx) => {
      if (linkedMonitorIds !== undefined) await lockLiveMonitors(tx, ctx, linkedMonitorIds);
      const [row] = await tx
        .update(statusPageComponents)
        .set({ ...updateData, ...suppression })
        .where(
          and(
            eq(statusPageComponents.id, componentId),
            eq(statusPageComponents.statusPageId, statusPageId)
          )
        )
        .returning();
      if (!row) return null; // Deleted since it was read above.
      if (linkedMonitorIds !== undefined) {
        // Without explicit weights, a retained monitor keeps its weight instead of resetting to 1.
        const keptWeights = validatedData.monitorWeights === undefined
          ? new Map(
              (await tx
                .select({ monitorId: statusPageComponentMonitors.monitorId, weight: statusPageComponentMonitors.weight })
                .from(statusPageComponentMonitors)
                .where(eq(statusPageComponentMonitors.componentId, componentId))
              ).map((link) => [link.monitorId, link.weight])
            )
          : undefined;
        await tx
          .delete(statusPageComponentMonitors)
          .where(eq(statusPageComponentMonitors.componentId, componentId));
        if (linkedMonitorIds.length > 0) {
          await tx.insert(statusPageComponentMonitors).values(
            linkedMonitorIds.map((monitorId) => ({
              componentId,
              monitorId,
              weight: validatedData.monitorWeights?.[monitorId] ?? keptWeights?.get(monitorId) ?? 1,
              createdAt: new Date(),
            }))
          );
        }
      }
      return row;
    });
    if (!updated) return fail("not_found", "Component not found or access denied");
    let component = updated;

    if (linkedMonitorIds !== undefined) {

      if (linkedMonitorIds.length > 0) {

        // An explicit status is kept, and so is the one from an open incident or running maintenance, as in reconciliation.
        if (validatedData.status === undefined && !(await heldByOpenIncident(componentId))) {
          await statusAggregationService.updateComponentStatus(componentId);
          const refreshed = await db.query.statusPageComponents.findFirst({
            where: eq(statusPageComponents.id, componentId),
          });
          if (refreshed) component = refreshed;
        }
      }
    }

    await logAuditEvent({
      userId,
      action: "component_updated",
      resource: "status_page_component",
      resourceId: component.id,
      metadata: {
        organizationId,
        componentName: component.name,
        statusPageId,
        projectId,
        projectName: ctx.projectName,
      },
      success: true,
    });

    const monitorIds = validatedData.monitorIds ?? (await monitorIdsForComponent(componentId));
    return { ok: true, data: { component, monitorIds } };
  } catch (error) {
    if (error instanceof MonitorUnavailableError || isDeletingError(error)) return fail("validation", MONITORS_UNAVAILABLE);
    console.error("Error updating component:", error);
    return fail("internal", "Failed to update component. Please try again.");
  }
}

export async function deleteComponent(
  ctx: StatusPageServiceContext,
  statusPageId: string,
  componentId: string
): Promise<ServiceResult<null>> {
  const { userId, organizationId, projectId } = ctx;
  try {
    const uuid = z.string().guid();
    if (!uuid.safeParse(componentId).success || !uuid.safeParse(statusPageId).success) {
      return fail("validation", "Invalid ID format");
    }

    // SECURITY: Verify status page belongs to this organization and project
    const statusPage = await findOwnedStatusPage(ctx, statusPageId);
    if (!statusPage) {
      console.warn(
        `[SECURITY] User ${userId} attempted to delete component from status page ${statusPageId} without ownership`
      );
      return fail("not_found", "Status page not found or access denied");
    }

    const component = await db.query.statusPageComponents.findFirst({
      where: and(
        eq(statusPageComponents.id, componentId),
        eq(statusPageComponents.statusPageId, statusPageId)
      ),
    });
    if (!component) return fail("not_found", "Component not found or access denied");

    await db.transaction(async (tx) => {
      // Locked first, as reconciliation does, so a tick cannot open an automatic incident the lookup below misses.
      await tx.select({ id: statusPageComponents.id }).from(statusPageComponents).where(eq(statusPageComponents.id, componentId)).for("update");
      // Reconciliation finds an automatic incident by its component, so once the component is gone it would stay open forever.
      const automatic = await tx.query.incidents.findMany({
        where: and(eq(incidents.sourceComponentId, componentId), eq(incidents.statusPageId, statusPageId), ne(incidents.status, "resolved")),
      });
      for (const incident of automatic) {
        await writeStatusPageIncidentUpdate(tx, incident, {
          incidentId: incident.id,
          statusPageId,
          status: "resolved",
          body: getSystemMessages(statusPage.language ?? "en").componentRemovedBody,
          deliverNotifications: incident.deliverNotifications ?? true,
          restoreComponentStatus: false,
        }, userId);
      }
      await retireOrphanedSubscribers({ componentId }, tx);
      await removeServiceResourceLinks(tx, "status_page_component", [componentId]);
      await tx
        .delete(statusPageComponents)
        .where(
          and(
            eq(statusPageComponents.id, componentId),
            eq(statusPageComponents.statusPageId, statusPageId)
          )
        );
    });

    await logAuditEvent({
      userId,
      action: "component_deleted",
      resource: "status_page_component",
      resourceId: componentId,
      metadata: {
        organizationId,
        componentName: component.name,
        statusPageId,
        projectId,
        projectName: ctx.projectName,
      },
      success: true,
    });

    return { ok: true, data: null };
  } catch (error) {
    console.error("Error deleting component:", error);
    return fail("internal", "Failed to delete component. Please try again.");
  }
}
