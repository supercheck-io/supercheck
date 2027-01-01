/**
 * iCal Feed API for Status Pages
 *
 * Generates an iCalendar (.ics) feed for status page incidents.
 * Users can subscribe to this calendar in any calendar app
 * (Google Calendar, Apple Calendar, Outlook, etc.)
 *
 * Endpoint: GET /api/status-pages/[id]/ical
 */

import { getPublicStatusPageUrl } from "@/lib/domain-utils";
import { getEffectiveStatusPageDomain } from "@/lib/status-page-domain";
import { getTranslations, translateIncidentImpact, translateIncidentStatus } from "@/lib/status-page-translations";
import { db } from "@/utils/db";
import { statusPages, incidents } from "@/db/schema";
import { eq, desc, and, sql } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { buildContentDisposition } from "@/lib/content-disposition";
import { normalizePublicStatusPageId } from "@/lib/public-status-page-id";
import { publicStatusPageName } from "@/lib/status-pages/public-name";
import { withoutControlCharacters } from "@/lib/status-pages/feed-text";

/**
 * Escape special characters for iCalendar text values
 * Per RFC 5545 section 3.3.11
 */
function escapeIcalText(text: string): string {
  return withoutControlCharacters(text)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n?|\n/g, "\\n");
}

/**
 * Format date to iCalendar UTC datetime format (YYYYMMDDTHHMMSSZ)
 */
function toICalDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * Generate a deterministic UID for an incident event
 */
function generateUid(incidentId: string, domain: string): string {
  return `${incidentId}@${domain}`;
}

/**
 * Fold long lines per RFC 5545 (max 75 octets per line)
 * Uses byte length (TextEncoder) to correctly handle multibyte UTF-8 characters
 */
function foldLine(line: string): string {
  const maxBytes = 75;
  const encoder = new TextEncoder();
  const encoded = encoder.encode(line);

  if (encoded.length <= maxBytes) return line;

  const parts: string[] = [];
  let offset = 0;

  // First line: up to 75 bytes
  let end = findUtf8SplitPoint(line, offset, maxBytes);
  parts.push(line.substring(offset, end));
  offset = end;

  // Continuation lines: space prefix counts as 1 byte, so 74 bytes of content
  while (offset < line.length) {
    end = findUtf8SplitPoint(line, offset, maxBytes - 1);
    parts.push(` ${line.substring(offset, end)}`);
    offset = end;
  }

  return parts.join("\r\n");
}

/**
 * Find the maximum character index from `start` such that the UTF-8 byte
 * length of line.substring(start, index) does not exceed `maxBytes`.
 */
function findUtf8SplitPoint(
  line: string,
  start: number,
  maxBytes: number
): number {
  const encoder = new TextEncoder();
  let lo = start;
  let hi = Math.min(start + maxBytes, line.length); // char count never exceeds byte count for ASCII+
  // Binary search for the largest `hi` that fits
  while (lo < hi) {
    const mid = Math.ceil((lo + hi + 1) / 2);
    if (mid > line.length) {
      hi = mid - 1;
      continue;
    }
    if (encoder.encode(line.substring(start, mid)).length <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Never split a surrogate pair (emoji and other astral characters): step back, or forward if that leaves nothing.
  const isHighSurrogate = (i: number) => i > start && i < line.length && /[\uD800-\uDBFF]/.test(line[i - 1]);
  if (isHighSurrogate(lo)) lo = lo - 1 > start ? lo - 1 : lo + 1;
  // Ensure we make progress (at least one character)
  return lo > start ? lo : Math.min(start + 1, line.length);
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const statusPageId = normalizePublicStatusPageId((await params).id);
    if (!statusPageId) {
      return NextResponse.json(
        { error: "Invalid status page ID" },
        { status: 400 }
      );
    }

    // Fetch status page - only published pages with needed fields
    const statusPage = await db.query.statusPages.findFirst({
      where: and(
        eq(statusPages.id, statusPageId),
        eq(statusPages.status, "published")
      ),
      columns: {
        id: true,
        name: true,
        headline: true,
        subdomain: true,
        address: true,
        customDomain: true,
        customDomainVerified: true,
        status: true,
        allowRssFeed: true,
        pageDescription: true,
        language: true,
      },
    });

    if (!statusPage) {
      return NextResponse.json(
        { error: "Status page not found" },
        { status: 404 }
      );
    }

    // Check if RSS feed is enabled (reuse the same toggle for iCal)
    if (!statusPage.allowRssFeed) {
      return NextResponse.json(
        { error: "Calendar feed is disabled for this status page" },
        { status: 403 }
      );
    }

    // The last 50, open ones first: newer short outages must not push out maintenance that is still to come.
    const recentIncidents = await db.query.incidents.findMany({
      where: eq(incidents.statusPageId, statusPageId),
      orderBy: (incident) => [sql`${incident.status} = 'resolved'`, desc(incident.createdAt)],
      limit: 50,
      with: {
        affectedComponents: {
          with: {
            component: {
              columns: {
                name: true,
                showcase: true,
              },
            },
          },
        },
      },
    });

    // Base URL for links
    const baseUrl =
      process.env.NEXT_PUBLIC_APP_URL ||
      process.env.APP_URL ||
      "http://localhost:3000";
    const statusPageUrl = getPublicStatusPageUrl({ subdomain: statusPage.subdomain, address: statusPage.address, customDomain: statusPage.customDomain, customDomainVerified: statusPage.customDomainVerified, appUrl: baseUrl, statusPageDomain: getEffectiveStatusPageDomain() });
    const domain = new URL(baseUrl).hostname;
    const pageName = publicStatusPageName(statusPage);
    const t = getTranslations(statusPage.language ?? "en");

    // Build iCalendar VEVENT entries
    const vevents = recentIncidents
      .map((incident) => {
        const incidentUrl = `${statusPageUrl}/incidents/${incident.id}`;
        const affectedComponents = incident.affectedComponents
          .filter((record) => record.component?.showcase)
          .map((ic) => ic.component?.name || "Unknown")
          .join(", ");

        const startDate = incident.scheduledFor || incident.createdAt || new Date();
        // Open incidents get a stable one-hour DTEND; "now" would change on every poll.
        // Maintenance resolved before it began was cancelled; resolved early, it ends at the resolution.
        const cancelled = Boolean(incident.scheduledFor && incident.resolvedAt && incident.resolvedAt <= incident.scheduledFor);
        const endDate =
          (!cancelled && incident.scheduledUntil && incident.resolvedAt && incident.resolvedAt < incident.scheduledUntil
            ? incident.resolvedAt
            : incident.scheduledUntil) ||
          incident.resolvedAt ||
          new Date(startDate.getTime() + 60 * 60 * 1000);
        // RFC 5545 needs DTEND after DTSTART; an update posted already resolved has no duration.
        const safeEndDate = endDate > startDate ? endDate : new Date(startDate.getTime() + 60 * 60 * 1000);

        // Build description
        const descriptionParts: string[] = [];
        descriptionParts.push(`${t.impact}: ${translateIncidentImpact(incident.impact, t)}`);
        descriptionParts.push(`${t.status}: ${translateIncidentStatus(incident.status, t)}`);
        if (affectedComponents) {
          descriptionParts.push(`${t.emailAffectedServices}: ${affectedComponents}`);
        }
        if (incident.body) {
          descriptionParts.push(`\n${incident.body}`);
        }
        descriptionParts.push(`\n${incidentUrl}`);
        const description = descriptionParts.join("\n");

        const lines = [
          "BEGIN:VEVENT",
          foldLine(
            `UID:${generateUid(incident.id, domain)}`
          ),
          `DTSTART:${toICalDate(startDate)}`,
          `DTEND:${toICalDate(safeEndDate)}`,
          `DTSTAMP:${toICalDate(new Date())}`,
          foldLine(
            `SUMMARY:${escapeIcalText(incident.impact === "none" || incident.scheduledFor ? incident.name : `[${translateIncidentImpact(incident.impact, t).toUpperCase()}] ${incident.name}`)}`
          ),
          foldLine(`DESCRIPTION:${escapeIcalText(description)}`),
          foldLine(`URL:${incidentUrl}`),
          `STATUS:${cancelled ? "CANCELLED" : incident.status === "resolved" ? "CONFIRMED" : "TENTATIVE"}`,
          `CATEGORIES:${escapeIcalText(incident.scheduledFor ? "maintenance" : incident.impact)}`,
          "END:VEVENT",
        ];

        return lines.join("\r\n");
      })
      .join("\r\n");

    // Build complete iCalendar feed
    const icalFeed = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      `PRODID:-//Supercheck//${escapeIcalText(pageName)}//EN`,
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      foldLine(
        `X-WR-CALNAME:${escapeIcalText(pageName)} - Status Updates`
      ),
      foldLine(
        `X-WR-CALDESC:${escapeIcalText(statusPage.pageDescription || `Incidents and maintenance for ${pageName}`)}`
      ),
      "X-WR-TIMEZONE:UTC",
      vevents,
      "END:VCALENDAR",
    ].join("\r\n");

    return new NextResponse(icalFeed, {
      status: 200,
      headers: {
        "Content-Type": "text/calendar; charset=utf-8",
        "Content-Disposition": buildContentDisposition(
          `${statusPage.address ?? statusPage.subdomain}-status.ics`,
          "inline"
        ),
        "Cache-Control": "public, max-age=0, s-maxage=30, stale-while-revalidate=30",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    console.error("[iCal Feed] Error generating feed:", error);
    return NextResponse.json(
      { error: "Failed to generate iCal feed" },
      { status: 500 }
    );
  }
}
