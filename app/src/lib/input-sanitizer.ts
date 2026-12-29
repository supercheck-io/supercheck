/**
 * Input Sanitization Utility
 *
 * Provides secure input sanitization to prevent XSS, SQL injection, and other security vulnerabilities.
 * Uses defense-in-depth approach with multiple layers of protection.
 * 
 * Security considerations:
 * - Removes dangerous HTML tags (script, iframe, object, embed, svg, etc.)
 * - Removes event handlers (onclick, onerror, onload, etc.)
 * - Removes dangerous protocols (javascript:, data:, vbscript:)
 * - Removes template literals that could be used for injection
 * - Removes base64-encoded dangerous content
 */

// Dangerous HTML tags that could execute code
const DANGEROUS_TAGS = [
  'script', 'iframe', 'object', 'embed', 'form', 'input',
  'svg', 'math', 'link', 'style', 'base', 'meta', 'applet'
];

/**
 * Iteratively remove a pattern until no more matches are found.
 * This handles nested/overlapping patterns like `<<script>script>`.
 */
function removePatternIteratively(input: string, pattern: RegExp): string {
  let prev = '';
  let current = input;
  // Safety limit to prevent infinite loops
  let iterations = 0;
  const maxIterations = 100;
  while (prev !== current && iterations < maxIterations) {
    prev = current;
    current = current.replace(pattern, '');
    iterations++;
  }
  return current;
}

/**
 * Removes a pattern that ends with `end`. Nothing past the last `end` can match, and each unclosed start would be
 * searched to the end of the text, which takes seconds on a long one.
 */
function removeClosed(input: string, pattern: RegExp, end: string): string {
  // Only ASCII letters change case, so positions stay the same.
  const last = input.replace(/[A-Z]/g, (letter) => letter.toLowerCase()).lastIndexOf(end);
  if (last < 0) return input;
  const closed = last + end.length;
  return input.slice(0, closed).replace(pattern, '') + input.slice(closed);
}

// Event handler patterns (covers all on* attributes)
const EVENT_HANDLER_PATTERN = /(?<!\s)\s*\bon\w+\s*=\s*(?:["'][^"']*["']|[^\s>]+)/gi;

// Dangerous protocols
const DANGEROUS_PROTOCOLS = [
  'javascript:',
  'vbscript:',
  'data:text/html',
  'data:application/javascript',
  'data:text/javascript',
];

/**
 * Removes dangerous HTML tags from input
 */
function removeDangerousTags(input: string): string {
  let sanitized = input;
  
  for (const tag of DANGEROUS_TAGS) {
    // Remove opening and closing tags with content
    const regex = new RegExp(`<${tag}\\b[^<]*(?:(?!</${tag}>)<[^<]*)*</${tag}>`, 'gi');
    sanitized = removeClosed(sanitized, regex, `</${tag}>`);
    
    // Remove self-closing tags
    const selfClosingRegex = new RegExp(`<${tag}\\b[^>]*/?\\s*>`, 'gi');
    sanitized = removeClosed(sanitized, selfClosingRegex, '>');
  }
  
  return sanitized;
}

/**
 * Removes dangerous protocols from input
 */
function removeDangerousProtocols(input: string): string {
  let sanitized = input;
  
  for (const protocol of DANGEROUS_PROTOCOLS) {
    // Case-insensitive replacement with possible whitespace/encoding tricks
    const regex = new RegExp(protocol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:/g, '\\s*:'), 'gi');
    sanitized = sanitized.replace(regex, '');
  }
  
  // Also handle encoded versions (&#x6A; = j, etc.)
  sanitized = sanitized.replace(/&#x?[0-9a-f]+;?/gi, '');
  
  return sanitized;
}

/**
 * Sanitizes a string by removing potentially dangerous characters and HTML tags
 * while preserving basic formatting
 */
export function sanitizeString(input: string | null | undefined, { eventHandlers = true }: { eventHandlers?: boolean } = {}): string {
  if (!input) return '';
  
  // Limit input length to prevent ReDoS attacks
  const maxLength = 100000;
  let sanitized = input.length > maxLength ? input.substring(0, maxLength) : input;

  // Remove any null bytes and control characters (except common whitespace)
  sanitized = sanitized.replace(/[\0\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

  // Remove dangerous HTML tags
  sanitized = removeDangerousTags(sanitized);

  // Remove event handlers iteratively (covers all on* attributes like onclick, onerror, onload)
  // Using iterative removal to handle nested patterns
  if (eventHandlers) sanitized = removePatternIteratively(sanitized, EVENT_HANDLER_PATTERN);

  // Remove dangerous protocols
  sanitized = removeDangerousProtocols(sanitized);
  
  // Remove template literals that could be used for injection
  sanitized = removeClosed(sanitized, /\$\{[^}]*\}/g, '}');
  
  // Remove expression attributes (expression(), url() with javascript)
  sanitized = removeClosed(sanitized, /expression\s*\([^)]*\)/gi, ')');
  sanitized = sanitized.replace(/url\s*\(\s*(?:["']\s*)?javascript:/gi, '');

  // Trim whitespace
  return sanitized.trim();
}

/**
 * Sanitizes a URL ensuring it's a valid HTTP/HTTPS URL
 */
export function sanitizeUrl(url: string | null | undefined): string {
  if (!url) return '';

  const sanitized = sanitizeString(url);

  try {
    const parsed = new URL(sanitized);

    // Only allow http and https protocols
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }

    // URL#toString adds a "/" to a bare origin; keep the target as typed so CLI diff and pull stay stable.
    const href = parsed.toString();
    // A backslash separates the path in an http URL, so it is not part of a bare origin.
    return /^https?:\/\/[^/\\?#]*([?#]|$)/i.test(sanitized)
      ? href.replace(/^(https?:\/\/[^/?#]*)\//i, '$1')
      : href;
  } catch {
    return '';
  }
}

/**
 * Sanitizes hostname/IP address for ping and port check monitors
 */
export function sanitizeHostname(hostname: string | null | undefined): string {
  if (!hostname) return '';

  let sanitized = sanitizeString(hostname);

  // An IPv6 literal keeps its colons (bare, as the checks expect); brackets from a URL-style entry are dropped.
  const unbracketed = sanitized.replace(/^\[(.*)\]$/, '$1');
  // Client code imports this file, so no node:net; the target policy validates the address itself.
  if (/^[0-9a-fA-F:.]+$/.test(unbracketed) && (unbracketed.match(/:/g) ?? []).length >= 2) return unbracketed;

  // Remove any characters that aren't valid in hostnames/IPs
  // Allow: letters, numbers, dots, hyphens
  sanitized = sanitized.replace(/[^a-zA-Z0-9.\-]/g, '');

  return sanitized;
}

/**
 * Sanitizes JSON string input (for headers, body, etc.)
 * Returns the original string if it's valid JSON, empty string otherwise
 */
export function sanitizeJson(jsonString: string | null | undefined): string {
  if (!jsonString) return '';

  // First sanitize as string
  const sanitized = sanitizeString(jsonString);

  // Verify it's valid JSON
  try {
    const parsed = JSON.parse(sanitized);

    // Re-stringify to ensure consistent formatting
    // This also removes any potential exploits in the JSON
    return JSON.stringify(parsed);
  } catch {
    // If it's not valid JSON, return empty string
    return '';
  }
}

/**
 * Sanitizes authentication credentials
 * More permissive than sanitizeString but still removes dangerous content
 */
export function sanitizeCredential(credential: string | null | undefined): string {
  if (!credential) return '';

  // Remove null bytes and control characters except common ones (tab, newline)
  let sanitized = credential.replace(/[\0\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');

  // Remove HTML tags and event handlers iteratively to handle nested patterns
  sanitized = removePatternIteratively(sanitized, /<[^>]*>/g);
  sanitized = removePatternIteratively(sanitized, /on\w+\s*=\s*["'][^"']*["']/gi);

  // Remove javascript: and similar protocols
  sanitized = sanitized.replace(/javascript:/gi, '');
  sanitized = sanitized.replace(/data:text\/html/gi, '');

  return sanitized;
}

/**
 * Sanitizes a monitor name
 */
export function sanitizeMonitorName(name: string | null | undefined): string {
  if (!name) return '';

  // More strict - only allow alphanumeric, spaces, hyphens, underscores, and basic punctuation
  let sanitized = sanitizeString(name);

  // Limit to safe characters for display
  sanitized = sanitized.replace(/[^a-zA-Z0-9 \-_.,()]/g, '');

  // Collapse multiple spaces into one
  sanitized = sanitized.replace(/\s+/g, ' ');

  return sanitized.trim();
}

/**
 * Sanitizes a number input, ensuring it's a valid integer
 */
export function sanitizeInteger(value: string | number | null | undefined, min?: number, max?: number): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;

  const parsed = typeof value === 'string' ? parseInt(value, 10) : value;

  if (isNaN(parsed)) return undefined;

  if (min !== undefined && parsed < min) return min;
  if (max !== undefined && parsed > max) return max;

  return parsed;
}

/**
 * Sanitizes expected status codes string
 */
export function sanitizeStatusCodes(statusCodes: string | null | undefined): string {
  if (!statusCodes) return '';

  let sanitized = sanitizeString(statusCodes);

  // Only allow numbers, wildcards (2xx), hyphens, commas, and spaces
  sanitized = sanitized.replace(/[^0-9x\-,\s]/gi, '');

  // Remove extra spaces
  sanitized = sanitized.replace(/\s+/g, ' ');

  return sanitized.trim();
}

/**
 * Sanitizes HTTP method
 */
export function sanitizeHttpMethod(method: string | null | undefined): string {
  if (!method) return 'GET';

  const sanitized = sanitizeString(method).toUpperCase();

  const validMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];

  return validMethods.includes(sanitized) ? sanitized : 'GET';
}

/**
 * Comprehensive sanitization for monitor form data
 */
export interface MonitorFormData {
  name?: string;
  target?: string;
  type?: string;
  interval?: string;
  httpConfig_method?: string;
  httpConfig_headers?: string;
  httpConfig_body?: string;
  httpConfig_expectedStatusCodes?: string;
  httpConfig_keywordInBody?: string;
  httpConfig_authUsername?: string;
  httpConfig_authPassword?: string;
  httpConfig_authToken?: string;
  httpConfig_authType?: string;
  httpConfig_authSource?: string;
  httpConfig_authSecretKey?: string;
  preset?: string;
  aiConfig_secretKey?: string;
  aiConfig_noKey?: boolean;
  aiConfig_keyHeader?: string;
  aiConfig_model?: string;
  aiConfig_prompt?: string;
  aiConfig_maxTokens?: string;
  aiConfig_expectText?: string;
  aiConfig_firstTokenTimeoutSeconds?: string;
  aiConfig_timeoutSeconds?: string;
  portConfig_port?: number | string;
  websiteConfig_sslDaysUntilExpirationWarning?: number | string;
  [key: string]: unknown;
}

export function sanitizeMonitorFormData(data: MonitorFormData): MonitorFormData {
  const sanitized: MonitorFormData = { ...data };

  // Sanitize name
  if (sanitized.name) {
    // Trim only: the API refuses a name with markup or ${...} (monitorNameError), so the form must not silently rewrite it first.
    sanitized.name = sanitized.name.trim();
  }

  // The target is trimmed, never rewritten: the form validates its shape and the API validates it again, so a
  // query value such as `?token=ab${x}` or an IPv6 host reaches the check exactly as typed.
  if (typeof sanitized.target === 'string') {
    sanitized.target = sanitized.target.trim();
  }

  // Sanitize HTTP config
  if (sanitized.httpConfig_method) {
    sanitized.httpConfig_method = sanitizeHttpMethod(sanitized.httpConfig_method);
  }

  if (sanitized.httpConfig_expectedStatusCodes) {
    sanitized.httpConfig_expectedStatusCodes = sanitizeStatusCodes(sanitized.httpConfig_expectedStatusCodes);
  }

  // Headers, body, keyword and credentials are data the API stores as given; never rewrite them here.

  // Sanitize port
  if (sanitized.portConfig_port !== undefined) {
    sanitized.portConfig_port = sanitizeInteger(sanitized.portConfig_port, 1, 65535);
  }

  // Sanitize SSL days
  if (sanitized.websiteConfig_sslDaysUntilExpirationWarning !== undefined) {
    sanitized.websiteConfig_sslDaysUntilExpirationWarning = sanitizeInteger(
      sanitized.websiteConfig_sslDaysUntilExpirationWarning,
      1,
      365
    );
  }

  return sanitized;
}
