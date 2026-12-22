import type { MonitorExecutionResult } from './types/monitor-result.type';

/** Room for any cause a check writes; test and page output can be much longer. */
const MAX_CAUSE_CHARS = 300;

/**
 * Why one check failed, as an alert may carry it: one line, without the page content a keyword check quotes.
 * A Playwright test is only named: its error can hold run output, which stays in the report.
 */
function failureCause(
  details: MonitorExecutionResult['details'],
): string | undefined {
  if (!details) return undefined;
  if (typeof details.testTitle === 'string')
    return `Test "${details.testTitle}" failed`;
  if (!details.errorMessage || details.errorType === 'execution_error')
    return undefined;
  const cause = details.errorMessage
    .replace(/\. Response: [\s\S]*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cause.length > MAX_CAUSE_CHARS
    ? `${cause.slice(0, MAX_CAUSE_CHARS)}…`
    : cause;
}

/**
 * The reason a down alert gives. One location: its cause. Several: how many are down, then the first known cause.
 * `note` names regions that did not report. Without a cause it only counts the locations.
 */
export function monitorDownReason(
  failed: Array<Pick<MonitorExecutionResult, 'location' | 'details'>>,
  counts: { down: number; total: number },
  note: string,
): string {
  const [first] = failed.flatMap(({ location, details }) => {
    const cause = failureCause(details);
    return cause ? [{ location, cause }] : [];
  });
  if (counts.total === 1)
    return `${first?.cause ?? 'Monitor is down in 1 location'}${note}`;
  const summary = `Monitor is down in ${counts.down}/${counts.total} locations${note}`;
  return first ? `${summary}. ${first.location}: ${first.cause}` : summary;
}
