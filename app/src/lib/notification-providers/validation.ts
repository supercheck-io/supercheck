import type { NotificationProviderType } from "@/db/schema";
import { allowInternalWebhookTargets, validateWebhookUrlString } from "@/lib/url-validator";
import {
  normalizeWebhookMethod,
  parseWebhookJsonTemplate,
} from "@/lib/notification-providers/webhook-template";
import {
  getTeamsWebhookDomainError,
  isValidTeamsWebhookDomain,
} from "@/lib/notification-providers/constants";
import { getWebhookPreset, WEBHOOK_PRESETS } from "@/lib/notification-providers/webhook-presets";
import { VALIDATION_PATTERNS } from "@/lib/error-utils";

const WEBHOOK_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const WEBHOOK_MAX_HEADERS = 20;
const WEBHOOK_MAX_HEADER_VALUE_LENGTH = 1000;
const WEBHOOK_BLOCKED_HEADERS = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "content-type",
  "cookie",
  "expect",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "user-agent",
]);

/**
 * Known-safe webhook endpoint hostnames per provider type.
 * Used as defense-in-depth to ensure webhook URLs target legitimate services.
 */
const PROVIDER_ALLOWED_HOSTS: Partial<Record<NotificationProviderType, string[]>> = {
  slack: ["hooks.slack.com"],
  discord: [
    "discord.com",
    "discordapp.com",
    "canary.discord.com",
    "ptb.discord.com",
  ],
};

/** A Discord webhook needs its id and its token; the API version is optional. */
export const isDiscordWebhookPath = (path: string) => /^\/api\/(v\d+\/)?webhooks\/[^/]+\/[^/]+/.test(path);

/**
 * Validate a webhook URL for SSRF safety and optionally check against provider-specific allowlist.
 * Reusable across create, update, and test paths to follow DRY principle.
 *
 * @throws Error if URL is invalid, targets private networks, or doesn't match provider allowlist
 */
export function validateProviderWebhookUrl(
  url: string,
  providerType: NotificationProviderType,
  fieldName: string = "URL"
): void {
  // new URL() stringifies arrays and objects, so a non-string would pass the checks below and be sent as that string.
  if (typeof url !== "string") throw new Error(`${fieldName} must be a string.`);
  // SSRF validation: block private/internal IPs and require HTTPS
  // Only generic webhook channels may target internal hosts, and only on opted-in self-hosted installs.
  const urlValidation = validateWebhookUrlString(url, {
    allowInternal: providerType === "webhook" && allowInternalWebhookTargets(),
  });
  if (!urlValidation.valid) {
    throw new Error(`${fieldName}: ${urlValidation.error || "Invalid URL"}`);
  }

  // Teams uses the same domain list the worker enforces at send time
  if (providerType === "teams") {
    let hostname: string;
    try {
      hostname = new URL(url).hostname;
    } catch {
      throw new Error(`${fieldName}: Invalid URL format`);
    }
    if (!isValidTeamsWebhookDomain(hostname)) {
      throw new Error(`${fieldName}: ${getTeamsWebhookDomainError()}`);
    }
    return;
  }

  // Provider-specific hostname allowlist validation
  const allowedHosts = PROVIDER_ALLOWED_HOSTS[providerType];
  if (allowedHosts && allowedHosts.length > 0) {
    try {
      const parsedUrl = new URL(url);
      const hostname = parsedUrl.hostname.toLowerCase();
      const isAllowed = allowedHosts.some((allowed) => {
        if (allowed.startsWith(".")) {
          // Suffix match for wildcard subdomains
          return hostname.endsWith(allowed) || hostname === allowed.slice(1);
        }
        return hostname === allowed;
      });
      if (!isAllowed) {
        throw new Error(
          `${fieldName} must target a valid ${providerType} endpoint (${allowedHosts.filter((h) => !h.startsWith(".")).join(", ")})`
        );
      }
    } catch (parseError) {
      if (parseError instanceof Error && parseError.message.includes("must target")) {
        throw parseError;
      }
      throw new Error(`${fieldName}: Invalid URL format`);
    }
  }
}

/**
 * Recipients are stored, tested and delivered as one comma-separated string. Arrays of strings are accepted
 * at the API and joined; null means the value is neither (or an array holds a non-string).
 */
export function emailsAsString(raw: unknown): string | null {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw;
  return Array.isArray(raw) && raw.every((e) => typeof e === "string") ? raw.join(",") : null;
}

export function validateProviderConfig(
  type: NotificationProviderType,
  config: Record<string, unknown>,
  // "send" re-checks stored configs at delivery: address format is enforced only on write, so older providers keep delivering.
  mode: "write" | "send" = "write"
) {
  const missing = (field: string) =>
    !config[field] ||
    (typeof config[field] === "string" && !(config[field] as string).trim());

  switch (type) {
    case "email":
      {
        const raw = emailsAsString(config.emails);
        if (raw === null) {
          throw new Error("Email notification providers require emails as a comma-separated string or an array of strings.");
        }
        const list = raw.split(",")
          .map((e) => e.trim())
          .filter(Boolean);
        if (list.length === 0) {
          throw new Error(
            "Email notification providers require at least one email address."
          );
        }
        if (mode === "write" && !list.every((e) => VALIDATION_PATTERNS.email.test(e))) {
          throw new Error("Email notification providers require valid email addresses.");
        }
      }
      break;
    case "slack":
      if (missing("webhookUrl")) {
        throw new Error("Slack notification providers require a webhook URL.");
      }
      validateProviderWebhookUrl(config.webhookUrl as string, "slack", "Webhook URL");
      break;
    case "webhook":
      if (missing("url")) {
        throw new Error("Webhook notification providers require a target URL.");
      }
      validateProviderWebhookUrl(config.url as string, "webhook", "Target URL");
      if (config.method !== undefined) {
        normalizeWebhookMethod(config.method);
      }
      if (config.preset !== undefined && !getWebhookPreset(config.preset)) {
        throw new Error("Webhook preset is not supported.");
      }
      validateWebhookHeaders(config.headers);
      if (
        typeof config.bodyTemplate === "string" &&
        config.bodyTemplate.trim().length > 0
      ) {
        parseWebhookJsonTemplate(config.bodyTemplate);
      }
      rejectPresetPlaceholders(config);
      break;
    case "telegram":
      if (missing("botToken") || missing("chatId")) {
        throw new Error(
          "Telegram notification providers require both bot token and chat ID."
        );
      }
      if (mode === "write" && !VALIDATION_PATTERNS.telegramBotToken.test(String(config.botToken).trim())) {
        throw new Error("Telegram bot token must look like 123456789:ABCdefGHIjklMNOpqrsTUVwxyz.");
      }
      break;
    case "discord":
      if (missing("discordWebhookUrl")) {
        throw new Error(
          "Discord notification providers require a webhook URL."
        );
      }
      validateProviderWebhookUrl(config.discordWebhookUrl as string, "discord", "Discord Webhook URL");
      if (mode === "write" && !isDiscordWebhookPath(new URL(config.discordWebhookUrl as string).pathname)) {
        throw new Error("Discord Webhook URL must be a webhook address, like https://discord.com/api/webhooks/...");
      }
      break;
    case "teams":
      if (missing("teamsWebhookUrl")) {
        throw new Error(
          "Microsoft Teams notification providers require a webhook URL."
        );
      }
      validateProviderWebhookUrl(config.teamsWebhookUrl as string, "teams", "Teams Webhook URL");
      break;
    default:
      throw new Error("Unsupported notification provider type.");
  }
}

const PLACEHOLDER = /REPLACE_WITH_[A-Z0-9_]+/g;
// Only these fixed names are echoed: on PUT the value checked includes stored headers the editor cannot see.
const KNOWN_PLACEHOLDERS = [...new Set(JSON.stringify(WEBHOOK_PRESETS).match(PLACEHOLDER) ?? [])];

/**
 * A preset's stand-in credential (REPLACE_WITH_...) saves fine but every delivery is then rejected by the vendor.
 * Checks the headers and the template the channel will send, including the preset default filled in on save.
 */
function rejectPresetPlaceholders(config: Record<string, unknown>): void {
  const template =
    typeof config.bodyTemplate === "string" && config.bodyTemplate.trim()
      ? config.bodyTemplate
      : config.preset !== "custom"
        ? getWebhookPreset(config.preset)?.config.bodyTemplate
        : undefined;
  for (const [where, value] of [
    ["headers", config.headers],
    ["body template", template],
  ] as const) {
    const text = JSON.stringify(value ?? "");
    if (text.includes("REPLACE_WITH_")) {
      const name = KNOWN_PLACEHOLDERS.find((known) => text.includes(known)) ?? "the REPLACE_WITH_ placeholder";
      throw new Error(`Replace ${name} in the webhook ${where} with your real value.`);
    }
  }
}

export function validateWebhookHeaders(headers: unknown): void {
  if (headers === undefined || headers === null) {
    return;
  }

  normalizeWebhookHeaders(headers);
}

export function normalizeWebhookHeaders(
  headers: unknown,
): Record<string, string> | undefined {
  if (headers === undefined || headers === null) {
    return undefined;
  }

  if (
    typeof headers !== "object" ||
    Array.isArray(headers)
  ) {
    throw new Error("Webhook headers must be a JSON object.");
  }

  const normalizedEntries = Object.entries(headers as Record<string, unknown>)
    .map(([rawName, rawValue]) => {
      const name = rawName.trim();
      const value =
        typeof rawValue === "string" ? rawValue.trim() : rawValue;
      return [name, value] as const;
    })
    .filter(([name, value]) => {
      return name.length > 0 || (typeof value === "string" && value.length > 0);
    });

  if (normalizedEntries.length > WEBHOOK_MAX_HEADERS) {
    throw new Error(
      `Webhook headers cannot exceed ${WEBHOOK_MAX_HEADERS} entries.`,
    );
  }

  const normalizedHeaders: Record<string, string> = {};
  const seenHeaderNames = new Set<string>();

  for (const [name, value] of normalizedEntries) {
    const lowerName = name.toLowerCase();

    if (!WEBHOOK_HEADER_NAME_PATTERN.test(name)) {
      throw new Error(`Webhook header "${name}" has an invalid name.`);
    }

    if (WEBHOOK_BLOCKED_HEADERS.has(lowerName)) {
      throw new Error(`Webhook header "${name}" is managed by Supercheck.`);
    }

    if (seenHeaderNames.has(lowerName)) {
      throw new Error(`Webhook header "${name}" is duplicated.`);
    }

    if (typeof value !== "string") {
      throw new Error(`Webhook header "${name}" value must be a string.`);
    }

    if (value.length > WEBHOOK_MAX_HEADER_VALUE_LENGTH) {
      throw new Error(
        `Webhook header "${name}" cannot exceed ${WEBHOOK_MAX_HEADER_VALUE_LENGTH} characters.`,
      );
    }

    seenHeaderNames.add(lowerName);
    normalizedHeaders[name] = value;
  }

  return Object.keys(normalizedHeaders).length > 0
    ? normalizedHeaders
    : undefined;
}

export function normalizeProviderConfig(
  type: NotificationProviderType,
  config: Record<string, unknown>
): Record<string, unknown> {
  if (type === "email") {
    const emails = emailsAsString(config.emails);
    if (emails === null) return { ...config };
    // Stored as one clean comma-separated list: no blanks, no stray commas.
    return { ...config, emails: emails.split(",").map((e) => e.trim()).filter(Boolean).join(",") };
  }
  if (type === "telegram") {
    // The token goes into the request URL as stored, so a pasted space or line break would stop every alert.
    const trimmed = (value: unknown) => (typeof value === "string" ? value.trim() : value);
    return { ...config, botToken: trimmed(config.botToken), chatId: typeof config.chatId === "number" ? String(config.chatId) : trimmed(config.chatId) };
  }
  if (type !== "webhook") {
    return { ...config };
  }

  const normalizedConfig = { ...config };

  if (config.method !== undefined) {
    normalizedConfig.method = normalizeWebhookMethod(config.method);
  }

  const normalizedHeaders = normalizeWebhookHeaders(config.headers);
  if (normalizedHeaders) {
    normalizedConfig.headers = normalizedHeaders;
  } else {
    delete normalizedConfig.headers;
  }

  if (typeof config.bodyTemplate === "string") {
    const trimmedBodyTemplate = config.bodyTemplate.trim();
    if (trimmedBodyTemplate) {
      normalizedConfig.bodyTemplate = trimmedBodyTemplate;
    } else {
      delete normalizedConfig.bodyTemplate;
    }
  }

  // Only the web form copies a preset's template; API, CLI and config-as-code saves send just `preset`, and the worker would then post the generic Supercheck payload, which no paging vendor accepts.
  const preset = getWebhookPreset(normalizedConfig.preset);
  if (preset && preset.id !== "custom" && !normalizedConfig.bodyTemplate && preset.config.bodyTemplate) {
    normalizedConfig.bodyTemplate = preset.config.bodyTemplate;
  }

  return normalizedConfig;
}
