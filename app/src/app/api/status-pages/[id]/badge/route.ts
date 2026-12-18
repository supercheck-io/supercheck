/**
 * Status Badge API for Status Pages
 *
 * Generates an SVG badge showing the current system status.
 * Can be embedded on external websites, READMEs, etc.
 *
 * Endpoint: GET /api/status-pages/[id]/badge
 *
 * Query params:
 *   - style: "flat" (default) | "flat-square"
 *   - label: Custom left-side label text (default: "status")
 */

import { db } from "@/utils/db";
import {
  statusPages,
  statusPageComponents,
  incidents,
} from "@/db/schema";
import { eq, and, inArray } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { normalizeHexColor, readableTextOn } from "@/lib/status-page-branding";
import { IMPACT_BANNER_STATUS } from "@/lib/incident-impact";
import { loadStaleComponentIds } from "@/lib/status-pages/component-freshness";
import { normalizePublicStatusPageId } from "@/lib/public-status-page-id";

/** Common headers for all SVG badge responses */
const SVG_HEADERS = {
  "Content-Type": "image/svg+xml",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Access-Control-Allow-Origin": "*",
} as const;

type BadgeConfig = {
  label: string;
  message: string;
  color: string;
};

/**
 * Calculate text width approximation for SVG
 * Uses a rough character-width estimate (6.5px per char at 11px font)
 */
function estimateTextWidth(text: string): number {
  return text.length * 6.5 + 10;
}

/**
 * Generate flat-style SVG badge (shields.io compatible)
 */
function generateBadgeSvg(
  config: BadgeConfig,
  style: "flat" | "flat-square"
): string {
  const safeLabel = escapeXml(config.label);
  const safeMessage = escapeXml(config.message);
  const safeAriaLabel = escapeXml(`${config.label}: ${config.message}`);
  const labelWidth = estimateTextWidth(config.label);
  const messageWidth = estimateTextWidth(config.message);
  const totalWidth = labelWidth + messageWidth;
  const labelX = labelWidth / 2;
  const messageX = labelWidth + messageWidth / 2;
  const borderRadius = style === "flat" ? 3 : 0;
  // White text on light fills (green, yellow) is about 2:1; take the text colour the status banner uses.
  const messageText = readableTextOn(config.color);
  const messageShadow = messageText === "#ffffff" ? `<text aria-hidden="true" x="${messageX * 10}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="${(messageWidth - 10) * 10}">${safeMessage}</text>\n    ` : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${totalWidth}" height="20" role="img" aria-label="${safeAriaLabel}">
  <title>${safeAriaLabel}</title>
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r">
    <rect width="${totalWidth}" height="20" rx="${borderRadius}" fill="#fff"/>
  </clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelWidth}" height="20" fill="#555"/>
    <rect x="${labelWidth}" width="${messageWidth}" height="20" fill="${config.color}"/>
    <rect width="${totalWidth}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="110">
    <text aria-hidden="true" x="${labelX * 10}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="${(labelWidth - 10) * 10}">${safeLabel}</text>
    <text x="${labelX * 10}" y="140" transform="scale(.1)" fill="#fff" textLength="${(labelWidth - 10) * 10}">${safeLabel}</text>
    ${messageShadow}<text x="${messageX * 10}" y="140" transform="scale(.1)" fill="${messageText}" textLength="${(messageWidth - 10) * 10}">${safeMessage}</text>
  </g>
</svg>`;
}

function sanitizeLabelInput(text: string): string {
  return text.replace(/[\u0000-\u001F\u007F]/g, "").trim();
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}


/**
 * Validate that a string is a valid hex color code (#rgb or #rrggbb).
 * Returns the color if valid, or the fallback otherwise.
 */
function sanitizeColor(color: string | null | undefined, fallback: string): string {
  return normalizeHexColor(color) ?? fallback;
}

/**
 * Determine overall system status from component statuses
 */
const NO_RECENT_DATA_COLOR = "#9ca3af";

function calculateOverallStatus(
  componentStatuses: string[]
): { message: string; color: string } {
  if (componentStatuses.length === 0) {
    return { message: "operational", color: "#2ecc71" };
  }

  const hasStatus = (status: string) =>
    componentStatuses.some((s) => s === status);

  if (hasStatus("major_outage")) {
    return { message: "major outage", color: "#e74c3c" };
  }
  if (hasStatus("partial_outage")) {
    return { message: "partial outage", color: "#e67e22" };
  }
  if (hasStatus("degraded_performance")) {
    return { message: "degraded", color: "#f1c40f" };
  }
  if (hasStatus("under_maintenance")) {
    return { message: "maintenance", color: "#3498db" };
  }

  return { message: "operational", color: "#2ecc71" };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const statusPageId = normalizePublicStatusPageId((await params).id);
    const searchParams = request.nextUrl.searchParams;
    const style =
      searchParams.get("style") === "flat-square" ? "flat-square" : "flat";
    const label = sanitizeLabelInput(
      (searchParams.get("label") || "status").slice(0, 64)
    ) || "status";

    if (!statusPageId) {
      return new NextResponse(
        generateBadgeSvg(
          { label, message: "invalid id", color: "#9f9f9f" },
          style
        ),
        {
          status: 400,
          headers: {
            ...SVG_HEADERS,
            "Cache-Control": "no-cache",
          },
        }
      );
    }

    // Fetch status page
    const statusPage = await db.query.statusPages.findFirst({
      where: and(
        eq(statusPages.id, statusPageId),
        eq(statusPages.status, "published")
      ),
      columns: {
        id: true,
        name: true,
        cssGreens: true,
        cssReds: true,
        cssOranges: true,
        cssYellows: true,
        cssBlues: true,
      },
    });

    if (!statusPage) {
      return new NextResponse(
        generateBadgeSvg(
          { label, message: "not found", color: "#9f9f9f" },
          style
        ),
        {
          status: 404,
          headers: {
            ...SVG_HEADERS,
            "Cache-Control": "no-cache",
          },
        }
      );
    }

    // Fetch components for this status page
    const pageComponents = await db
      .select({
        id: statusPageComponents.id,
        status: statusPageComponents.status,
      })
      .from(statusPageComponents)
      .where(and(
      eq(statusPageComponents.statusPageId, statusPageId),
      eq(statusPageComponents.showcase, true)
    ));

    const stale = await loadStaleComponentIds(pageComponents.map((c) => c.id));

    // Same rules as the public page: open incidents count with the banner's impact mapping (worst wins),
    // and a maintenance window (both times set) in progress shows as maintenance.
    const openIncidents = await db
      .select({
        impact: incidents.impact,
        status: incidents.status,
        scheduledFor: incidents.scheduledFor,
        scheduledUntil: incidents.scheduledUntil,
      })
      .from(incidents)
      .where(
        and(
          eq(incidents.statusPageId, statusPageId),
          inArray(incidents.status, ["scheduled", "investigating", "identified", "monitoring"])
        )
      );

    const now = new Date();
    const incidentStatuses = openIncidents.flatMap((i) => {
      if (i.scheduledFor && i.scheduledUntil) {
        const upcoming = i.status === "scheduled" && new Date(i.scheduledFor) > now;
        return upcoming ? [] : ["under_maintenance"];
      }
      return i.status === "scheduled" ? [] : (IMPACT_BANNER_STATUS[i.impact] ?? []);
    });
    const liveComponents = pageComponents.filter((c) => !stale.has(c.id));
    // Stale components do not count, as on the public page; if every component is stale and no
    // incident is open, say so instead of showing a healthy badge.
    const { message, color } = pageComponents.length > 0 && liveComponents.length === 0 && incidentStatuses.length === 0
      ? { message: "no recent data", color: NO_RECENT_DATA_COLOR }
      : calculateOverallStatus([...liveComponents.map((c) => c.status), ...incidentStatuses]);

    // Use custom colors from the status page if available (validated)
    let badgeColor = color;
    if (message === "operational")
      badgeColor = sanitizeColor(statusPage.cssGreens, color);
    if (message === "major outage")
      badgeColor = sanitizeColor(statusPage.cssReds, color);
    if (message === "partial outage")
      badgeColor = sanitizeColor(statusPage.cssOranges, color);
    if (message === "degraded")
      badgeColor = sanitizeColor(statusPage.cssYellows, color);
    if (message === "maintenance")
      badgeColor = sanitizeColor(statusPage.cssBlues, color);

    const svg = generateBadgeSvg(
      { label, message, color: badgeColor },
      style
    );

    return new NextResponse(svg, {
      status: 200,
      headers: {
        ...SVG_HEADERS,
        "Cache-Control": "public, max-age=0, s-maxage=30, stale-while-revalidate=30",
      },
    });
  } catch (error) {
    console.error("[Badge] Error generating badge:", error);
    return new NextResponse(
      generateBadgeSvg(
        { label: "status", message: "error", color: "#9f9f9f" },
        "flat"
      ),
      {
        status: 500,
        headers: {
          ...SVG_HEADERS,
          "Cache-Control": "no-cache",
        },
      }
    );
  }
}
