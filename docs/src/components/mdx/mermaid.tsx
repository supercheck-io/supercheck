'use client';

import { useTheme } from 'next-themes';
import { useEffect, useId, useRef, useState, type ReactElement } from 'react';

// Every diagram uses this one neutral style. Pages may only add the `ok`, `bad`
// or `start` class to a node; they never write colours. The one exception is the
// self-hosted architecture, which looks the same as in the README.
const palette = (dark: boolean) => dark ? {
  background: '#141416',
  node: '#1c1c1f',
  border: '#3f3f46',
  text: '#e4e4e7',
  line: '#71717a',
  group: '#141416',
  okFill: '#14231a',
  okBorder: '#3c6b4c',
  badFill: '#2a1818',
  badBorder: '#7a4545',
  startFill: '#27272a',
  startBorder: '#71717a',
} : {
  background: '#ffffff',
  node: '#ffffff',
  border: '#d4d4d8',
  text: '#18181b',
  line: '#a1a1aa',
  group: '#fafafa',
  okFill: '#f0fdf4',
  okBorder: '#9ccfae',
  badFill: '#fef2f2',
  badBorder: '#e5b0b0',
  startFill: '#f4f4f5',
  startBorder: '#a1a1aa',
};

export function Mermaid({ chart }: { chart: string }): ReactElement {
  const id = useId();
  const renderGeneration = useRef(0);
  const { resolvedTheme } = useTheme();
  const [svg, setSvg] = useState<string>('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const renderId = `${id.replace(/[^a-zA-Z0-9_-]/g, '-')}-${++renderGeneration.current}`;

    // Dynamically import mermaid only on client-side
    import('mermaid').then(async (mermaidModule) => {
      if (cancelled) return;
      const mermaid = mermaidModule.default;
      const isSequence = /^\s*sequenceDiagram\b/m.test(chart);
      const isState = /^\s*stateDiagram(?:-v2)?\b/m.test(chart);
      const dark = resolvedTheme === 'dark';
      const p = palette(dark);
      // Only the self-hosted architecture diagrams, drawn as in the README.
      const ownColours = /^\s*style\s/m.test(chart);

      mermaid.initialize(ownColours ? {
        startOnLoad: false,
        securityLevel: 'strict',
        theme: dark ? 'dark' : 'default',
        fontFamily: 'inherit',
      } : {
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        fontFamily: 'inherit',
        themeVariables: {
          darkMode: dark,
          fontFamily: 'inherit',
          fontSize: '14px',
          background: p.background,
          primaryColor: p.node,
          primaryBorderColor: p.border,
          primaryTextColor: p.text,
          secondaryColor: p.group,
          secondaryBorderColor: p.border,
          secondaryTextColor: p.text,
          tertiaryColor: p.group,
          tertiaryBorderColor: p.border,
          tertiaryTextColor: p.text,
          mainBkg: p.node,
          nodeBorder: p.border,
          textColor: p.text,
          titleColor: p.text,
          lineColor: p.line,
          defaultLinkColor: p.line,
          clusterBkg: p.group,
          clusterBorder: p.border,
          edgeLabelBackground: p.background,
          labelTextColor: p.text,
          actorBkg: p.node,
          actorBorder: p.border,
          actorTextColor: p.text,
          actorLineColor: p.line,
          signalColor: p.line,
          signalTextColor: p.text,
          labelBoxBkgColor: p.group,
          labelBoxBorderColor: p.border,
          loopTextColor: p.text,
          noteBkgColor: p.group,
          noteBorderColor: p.border,
          noteTextColor: p.text,
          sequenceNumberColor: p.text,
          transitionColor: p.line,
          transitionLabelColor: p.text,
          stateBkg: p.node,
          stateLabelColor: p.text,
          stateBorder: p.border,
          compositeBackground: p.group,
          compositeTitleBackground: p.group,
          compositeBorder: p.border,
          specialStateColor: p.line,
        },
        flowchart: {
          useMaxWidth: true,
          htmlLabels: true,
          padding: 8,
          nodeSpacing: 20,
          rankSpacing: 22,
          diagramPadding: 6,
          wrappingWidth: 160,
        },
        sequence: {
          useMaxWidth: true,
          mirrorActors: false,
          actorMargin: 36,
          width: 190,
          height: 40,
          boxMargin: 8,
          boxTextMargin: 4,
          noteMargin: 10,
          messageMargin: 24,
          actorFontSize: 14,
          messageFontSize: 14,
          noteFontSize: 14,
          wrap: true,
          wrapPadding: 10,
        },
        state: {
          useMaxWidth: true,
          padding: 8,
          nodeSpacing: 20,
          rankSpacing: 22,
        },
        themeCSS: `
          .node rect, .node polygon, .node path, .node circle, .node ellipse { stroke-width: 1px !important; }
          .cluster rect, .statediagram-cluster rect { stroke-width: 1px !important; }
          .edgePath path, .flowchart-link { stroke-width: 1px !important; }
          .actor-line { stroke-dasharray: 3 4; stroke-width: 1px !important; }
          .messageLine0, .messageLine1 { stroke-width: 1px !important; }
          .nodeLabel, .edgeLabel, .label, .cluster-label, .actor, text.actor,
          .messageText, .noteText, .loopText, .sequenceNumber, .stateLabel, .statediagram-state text {
            font-size: 14px !important;
          }
          .node rect, .node polygon { rx: 6px; ry: 6px; }
        `,
      });

      const classDefs = [
        `classDef ok fill:${p.okFill},stroke:${p.okBorder},stroke-width:1px,color:${p.text}`,
        `classDef bad fill:${p.badFill},stroke:${p.badBorder},stroke-width:1px,color:${p.text}`,
        `classDef start fill:${p.startFill},stroke:${p.startBorder},stroke-width:1px,color:${p.text}`,
      ];
      const lines = chart.split('\n');
      const first = lines.findIndex((line) => line.trim().length > 0);
      if (!isSequence && !ownColours && first !== -1) lines.splice(first + 1, 0, ...classDefs);
      const styledChart = lines.join('\n');
      const result = await mermaid.render(renderId, styledChart);
      if (!cancelled) {
        setSvg(result.svg);
        setFailed(false);
      }
    }).catch((error: unknown) => {
      if (cancelled) return;
      console.error('Mermaid rendering error:', error);
      setFailed(true);
    });
    return () => { cancelled = true; };
  }, [id, chart, resolvedTheme]);

  if (failed || !svg) {
    return (
      <div className="my-4 flex flex-col items-center rounded-lg border bg-card p-4">
        <div className="text-sm text-muted-foreground" role="status">
          {failed ? 'Diagram unavailable. Reload the page to try again.' : 'Loading diagram...'}
        </div>
      </div>
    );
  }

  return (
    <div
      className="my-4 flex flex-col items-center rounded-lg border bg-card p-4"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
