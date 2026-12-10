/**
 * xk6-dashboard only writes its HTML export after at least two snapshot periods, so a short
 * run (or one that ends between samples) has no dashboard report. k6 still writes
 * summary.json; render it as a standalone report so the run always has one the UI can show.
 */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function renderK6SummaryReportHtml(
  summary: Record<string, unknown>,
): string {
  const metrics = isRecord(summary.metrics) ? summary.metrics : {};
  const rows = Object.entries(metrics)
    .map(([name, metric]) => {
      const stats = isRecord(metric)
        ? Object.entries(metric)
            .map(
              ([stat, value]) =>
                `<dt>${escapeHtml(stat)}</dt><dd>${escapeHtml(formatValue(value))}</dd>`,
            )
            .join('')
        : '';
      return `<tr><th scope="row">${escapeHtml(name)}</th><td><dl>${stats}</dl></td></tr>`;
    })
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>k6 summary report</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;margin:2rem;color:#111}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #e5e5e5;vertical-align:top}
td dl{display:grid;grid-template-columns:repeat(auto-fill,minmax(9rem,1fr));gap:.25rem .75rem;margin:0}
dt{font-weight:600}
dd{margin:0}
</style>
</head>
<body>
<h1>k6 summary report</h1>
<p>This run was too short for the dashboard report, so this page shows k6's summary metrics.</p>
${rows ? `<table><tbody>${rows}</tbody></table>` : '<p>k6 produced no metric summary for this run.</p>'}
</body>
</html>
`;
}
