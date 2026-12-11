import { renderK6SummaryReportHtml } from './k6-summary-report';

describe('renderK6SummaryReportHtml', () => {
  it('renders summary metrics when the dashboard report is missing', () => {
    const html = renderK6SummaryReportHtml({
      metrics: {
        http_reqs: { count: 2, rate: 1.5 },
        http_req_duration: { avg: 12.345, 'p(95)': 20 },
      },
    });

    expect(html).toContain('dashboard report was not produced for this run');
    expect(html).not.toContain('too short');
    expect(html).toContain('<th scope="row">http_reqs</th>');
    expect(html).toContain('<dt>count</dt><dd>2</dd>');
    expect(html).toContain('<dt>rate</dt><dd>1.5</dd>');
    expect(html).toContain('<th scope="row">http_req_duration</th>');
    expect(html).toContain('<dt>p(95)</dt><dd>20</dd>');
  });

  it('escapes metric names and values written by the script', () => {
    const html = renderK6SummaryReportHtml({
      metrics: {
        '<img src=x onerror=alert(1)>': {
          '<b>value</b>': '<script>alert(1)</script>',
        },
      },
    });

    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('still renders a page when k6 produced no metrics', () => {
    const html = renderK6SummaryReportHtml({});

    expect(html).toContain('k6 produced no metric summary for this run.');
  });
});
