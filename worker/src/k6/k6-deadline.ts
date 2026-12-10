import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const;
/** k6 defaults: setupTimeout and teardownTimeout 60 s, gracefulStop and gracefulRampDown 30 s. */
const K6_DEFAULT_PHASE_MS = 60_000;
const K6_GRACEFUL_MS = 30_000;
// Also absorbs pod scheduling and image pull, which count against the Job deadline built from this value.
const DEADLINE_MARGIN_MS = 5 * 60_000;
/** Options that change k6's own timing in ways this static read does not model. */
const UNMODELLED = [
  'scenarios',
  'gracefulStop',
  'gracefulRampDown',
  'executor',
];

function durationMs(node: acorn.Node | undefined): number | undefined {
  if (node?.type !== 'Literal') return undefined;
  const { value } = node as acorn.Literal;
  if (typeof value === 'number') return value;
  if (
    typeof value !== 'string' ||
    !/^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(value)
  )
    return undefined;
  let total = 0;
  for (const [, n, unit] of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g))
    total += Number(n) * UNIT_MS[unit as keyof typeof UNIT_MS];
  return total;
}

/**
 * Upper bound for a k6 run read from literal top-level `options`: planned duration (`duration` or the
 * sum of `stages`) plus setup/teardown timeouts, k6's graceful windows and a margin. Returns undefined when
 * anything is dynamic or unmodelled, so the caller keeps its flat limit. Static read only, nothing is evaluated.
 */
export function k6DeadlineFromScript(script: string): number | undefined {
  let ast: acorn.Program;
  try {
    ast = acorn.parse(script, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch {
    return undefined;
  }
  let options: acorn.ObjectExpression | undefined;
  for (const node of ast.body) {
    // k6 ignores options that are not exported.
    const decl =
      node.type === 'ExportNamedDeclaration' ? node.declaration : undefined;
    if (decl?.type !== 'VariableDeclaration') continue;
    for (const d of decl.declarations)
      if (
        d.id.type === 'Identifier' &&
        d.id.name === 'options' &&
        d.init?.type === 'ObjectExpression'
      )
        options = d.init;
  }
  // Any other use of `options` (options.duration = ..., Object.assign(options, ...)) can change the plan at init.
  let mentions = 0;
  walk.full(ast, (n) => {
    if (n.type === 'Identifier' && n.name === 'options') mentions++;
  });
  if (mentions !== 1) return undefined;
  if (!options) return undefined;
  const props = literalProps(options);
  if (!props) return undefined;
  if (UNMODELLED.some((k) => props.has(k))) return undefined;

  let planned: number | undefined;
  const stages = props.get('stages');
  if (props.has('duration') === !!stages) return undefined; // neither or both: not a single known plan
  if (stages) {
    if (stages.type !== 'ArrayExpression') return undefined;
    if (stages.elements.length === 0) return undefined; // k6 runs one iteration, not a timed plan
    planned = 0;
    for (const el of stages.elements) {
      // Same strict reading as options: a spread or computed key could override duration.
      const stage =
        el?.type === 'ObjectExpression' ? literalProps(el) : undefined;
      const ms = stage ? durationMs(stage.get('duration')) : undefined;
      if (ms === undefined) return undefined;
      planned += ms;
    }
  } else {
    planned = durationMs(props.get('duration'));
  }
  const setup = props.has('setupTimeout')
    ? durationMs(props.get('setupTimeout'))
    : K6_DEFAULT_PHASE_MS;
  const teardown = props.has('teardownTimeout')
    ? durationMs(props.get('teardownTimeout'))
    : K6_DEFAULT_PHASE_MS;
  if (planned === undefined || setup === undefined || teardown === undefined)
    return undefined;
  return planned + setup + teardown + 2 * K6_GRACEFUL_MS + DEADLINE_MARGIN_MS;
}

/** Last-wins plain keys of an object literal, or undefined if any spread or computed key could change them. */
function literalProps(
  obj: acorn.ObjectExpression,
): Map<string, acorn.Expression | acorn.Pattern> | undefined {
  const props = new Map<string, acorn.Expression | acorn.Pattern>();
  for (const p of obj.properties) {
    if (p.type !== 'Property' || p.computed) return undefined;
    const key =
      p.key.type === 'Identifier'
        ? p.key.name
        : p.key.type === 'Literal'
          ? String(p.key.value)
          : undefined;
    if (key === undefined) return undefined;
    props.set(key, p.value);
  }
  return props;
}
