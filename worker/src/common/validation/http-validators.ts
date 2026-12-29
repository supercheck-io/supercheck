/**
 * HTTP validation utilities
 * Provides functions to validate HTTP status codes, methods, and responses
 */

/** The status ranges a pattern like "2xx,301,400-404" accepts; blank means 2xx. */
function expectedStatusRanges(expectedCodesString?: string) {
  if (!expectedCodesString?.trim()) return [[200, 299]];
  const ranges: number[][] = [];
  // Malformed entries never match (a typo must not widen what counts as up); the API rejects them on write.
  for (const part of expectedCodesString.toLowerCase().split(',')) {
    const entry = part.trim();
    const range = /^(\d{3})\s*-\s*(\d{3})$/.exec(entry);
    if (/^[1-5]xx$/.test(entry)) {
      const min = Number(entry[0]) * 100;
      ranges.push([min, min + 99]);
    } else if (range) {
      const [min, max] = [Number(range[1]), Number(range[2])];
      if (min >= 100 && max <= 599 && min <= max) ranges.push([min, max]);
    } else if (/^[1-5]\d\d$/.test(entry)) {
      ranges.push([Number(entry), Number(entry)]);
    }
  }
  return ranges;
}

/**
 * Checks if status code matches the expected pattern
 * Supports patterns like:
 * - "2xx", "3xx", "4xx", "5xx" (wildcard patterns)
 * - "200-299" (ranges)
 * - "200,404,500" (comma-separated values)
 * - "200" (specific codes)
 */
export function isExpectedStatus(
  actualStatus: number,
  expectedCodesString?: string,
): boolean {
  return expectedStatusRanges(expectedCodesString).some(
    ([min, max]) => actualStatus >= min && actualStatus <= max,
  );
}

/**
 * Validates HTTP method
 * Ensures method is one of the standard HTTP methods
 */
export function isValidHttpMethod(method: string): boolean {
  const validMethods = [
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'HEAD',
    'OPTIONS',
  ];
  return validMethods.includes(method.toUpperCase());
}

/**
 * Checks if HTTP method supports request body
 */
export function methodSupportsBody(method: string): boolean {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase());
}

/**
 * Determines if a status code represents a successful response
 */
export function isSuccessStatus(statusCode: number): boolean {
  return statusCode >= 200 && statusCode < 300;
}

/**
 * Determines if a status code represents a redirect
 */
export function isRedirectStatus(statusCode: number): boolean {
  return statusCode >= 300 && statusCode < 400;
}

/**
 * Determines if a status code represents a client error
 */
export function isClientErrorStatus(statusCode: number): boolean {
  return statusCode >= 400 && statusCode < 500;
}

/**
 * Determines if a status code represents a server error
 */
export function isServerErrorStatus(statusCode: number): boolean {
  return statusCode >= 500 && statusCode < 600;
}

/**
 * Gets a human-readable description of the status code category
 */
export function getStatusCategory(statusCode: number): string {
  if (isSuccessStatus(statusCode)) return 'Success';
  if (isRedirectStatus(statusCode)) return 'Redirect';
  if (isClientErrorStatus(statusCode)) return 'Client Error';
  if (isServerErrorStatus(statusCode)) return 'Server Error';
  return 'Unknown';
}

/** True when the monitor checks the redirect itself: some 3xx code counts as up and no 2xx code does. */
export function expectsRedirect(expectedCodesString?: string): boolean {
  const ranges = expectedStatusRanges(expectedCodesString);
  const accepts = (from: number) =>
    ranges.some(([min, max]) => min <= from + 99 && max >= from);
  return accepts(300) && !accepts(200);
}
