/**
 * AST-based helper call analysis.
 *
 * SYNC: The scope analysis core (types through collectUnboundHelperCalls) is
 * shared with worker/src/common/utils/helper-call-analysis.ts.
 * When modifying the shared internals keep both files in sync.
 */
import * as acorn from "acorn";
import * as walk from "acorn-walk";

// ─── Types (shared with worker) ──────────────────────────────────────

type HelperName = "getFile" | "readFile" | "getSecret" | "getVariable";

interface HelperCall {
  name: HelperName;
  /** Unset for a computed key, and for a helper that is passed on instead of called. */
  literalKey?: string;
}

type ScopeKind = "program" | "function" | "block";

interface Scope {
  kind: ScopeKind;
  parent: Scope | null;
  bindings: Set<string>;
}

function createScope(kind: ScopeKind, parent: Scope | null): Scope {
  return {
    kind,
    parent,
    bindings: new Set<string>(),
  };
}

function nearestFunctionScope(scope: Scope): Scope {
  let current: Scope = scope;
  while (current.parent && current.kind === "block") {
    current = current.parent;
  }
  return current;
}

function addPatternBindings(pattern: any, scope: Scope): void {
  if (!pattern) {
    return;
  }

  switch (pattern.type) {
    case "Identifier":
      scope.bindings.add(pattern.name);
      break;
    case "RestElement":
      addPatternBindings(pattern.argument, scope);
      break;
    case "AssignmentPattern":
      addPatternBindings(pattern.left, scope);
      break;
    case "ArrayPattern":
      for (const element of pattern.elements ?? []) {
        addPatternBindings(element, scope);
      }
      break;
    case "ObjectPattern":
      for (const property of pattern.properties ?? []) {
        if (property.type === "RestElement") {
          addPatternBindings(property.argument, scope);
        } else if (property.type === "Property") {
          addPatternBindings(property.value, scope);
        }
      }
      break;
  }
}

function visitDefaultValues(
  pattern: any,
  scope: Scope,
  visit: (node: any, scope: Scope) => void,
): void {
  if (!pattern) return;
  switch (pattern.type) {
    case "AssignmentPattern":
      if (pattern.right) visit(pattern.right, scope);
      visitDefaultValues(pattern.left, scope, visit);
      break;
    case "ArrayPattern":
      for (const element of pattern.elements ?? []) {
        visitDefaultValues(element, scope, visit);
      }
      break;
    case "ObjectPattern":
      for (const property of pattern.properties ?? []) {
        if (property.type === "RestElement") {
          visitDefaultValues(property.argument, scope, visit);
        } else if (property.type === "Property") {
          visitDefaultValues(property.value, scope, visit);
        }
      }
      break;
    case "RestElement":
      visitDefaultValues(pattern.argument, scope, visit);
      break;
  }
}

function recurseChildren(
  node: any,
  scope: Scope,
  visit: (child: any, scope: Scope) => void
): void {
  const base = (walk.base as Record<
    string,
    (node: any, state: Scope, callback: (child: any, state?: Scope) => void) => void
  >)[node.type];

  if (!base) {
    return;
  }

  base(node, scope, (child: any, childScope?: Scope) => {
    visit(child, childScope ?? scope);
  });
}

function buildScopeMap(ast: acorn.Node): WeakMap<acorn.Node, Scope> {
  const scopeMap = new WeakMap<acorn.Node, Scope>();

  const visit = (node: any, scope: Scope): void => {
    switch (node.type) {
      case "Program":
        scopeMap.set(node, scope);
        for (const statement of node.body) {
          visit(statement, scope);
        }
        return;

      case "BlockStatement": {
        const blockScope = createScope("block", scope);
        scopeMap.set(node, blockScope);
        for (const statement of node.body) {
          visit(statement, blockScope);
        }
        return;
      }

      case "FunctionDeclaration": {
        if (node.id?.name) {
          scope.bindings.add(node.id.name);
        }

        const functionScope = createScope("function", scope);
        scopeMap.set(node, functionScope);

        if (node.id?.name) {
          functionScope.bindings.add(node.id.name);
        }

        for (const parameter of node.params ?? []) {
          addPatternBindings(parameter, functionScope);
        }

        for (const parameter of node.params ?? []) {
          visitDefaultValues(parameter, functionScope, visit);
        }

        visit(node.body, functionScope);
        return;
      }

      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const functionScope = createScope("function", scope);
        scopeMap.set(node, functionScope);

        if (node.type === "FunctionExpression" && node.id?.name) {
          functionScope.bindings.add(node.id.name);
        }

        for (const parameter of node.params ?? []) {
          addPatternBindings(parameter, functionScope);
        }

        for (const parameter of node.params ?? []) {
          visitDefaultValues(parameter, functionScope, visit);
        }

        visit(node.body, functionScope);
        return;
      }

      case "CatchClause": {
        const catchScope = createScope("block", scope);
        scopeMap.set(node, catchScope);
        addPatternBindings(node.param, catchScope);
        visit(node.body, catchScope);
        return;
      }

      case "ImportDeclaration":
        for (const specifier of node.specifiers ?? []) {
          if (specifier.local?.name) {
            scope.bindings.add(specifier.local.name);
          }
        }
        return;

      case "VariableDeclaration": {
        const targetScope =
          node.kind === "var" ? nearestFunctionScope(scope) : scope;

        for (const declaration of node.declarations ?? []) {
          addPatternBindings(declaration.id, targetScope);
        }

        recurseChildren(node, scope, visit);
        return;
      }

      case "ClassDeclaration":
        if (node.id?.name) {
          scope.bindings.add(node.id.name);
        }
        recurseChildren(node, scope, visit);
        return;

      case "ForStatement": {
        const loopScope = createScope("block", scope);
        scopeMap.set(node, loopScope);
        if (node.init) visit(node.init, loopScope);
        if (node.test) visit(node.test, loopScope);
        if (node.update) visit(node.update, loopScope);
        if (node.body) visit(node.body, loopScope);
        return;
      }

      case "ForInStatement":
      case "ForOfStatement": {
        const loopScope = createScope("block", scope);
        scopeMap.set(node, loopScope);
        if (node.left) visit(node.left, loopScope);
        if (node.right) visit(node.right, scope);
        if (node.body) visit(node.body, loopScope);
        return;
      }

      default:
        recurseChildren(node, scope, visit);
    }
  };

  const programScope = createScope("program", null);
  visit(ast as any, programScope);
  return scopeMap;
}

function isBound(scope: Scope, identifier: string): boolean {
  let current: Scope | null = scope;

  while (current) {
    if (current.bindings.has(identifier)) {
      return true;
    }
    current = current.parent;
  }

  return false;
}

// ─── Literal key extraction (shared with worker) ────────────────────

function extractLiteralKey(argument: any): string | undefined {
  if (!argument) {
    return undefined;
  }

  if (argument.type === "Literal" && typeof argument.value === "string") {
    return argument.value;
  }

  if (
    argument.type === "TemplateLiteral" &&
    argument.expressions?.length === 0 &&
    argument.quasis?.length === 1
  ) {
    return argument.quasis[0].value?.cooked;
  }

  return undefined;
}

// ─── AST-based collection (shared with worker) ──────────────────────

function collectHelperCallsWithAst(
  script: string,
  helperNames: readonly HelperName[]
): HelperCall[] {
  const ast = acorn.parse(script, {
    ecmaVersion: 2022,
    sourceType: "module",
  }) as acorn.Node;
  const helperNameSet = new Set(helperNames);
  const scopeMap = buildScopeMap(ast);
  const calls: HelperCall[] = [];

  /** `globalThis.getFile`, called or passed on. */
  const isGlobalHelper = (node: any, scope: Scope): boolean =>
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.object?.type === "Identifier" &&
    node.object.name === "globalThis" &&
    !isBound(scope, "globalThis") &&
    node.property?.type === "Identifier" &&
    helperNameSet.has(node.property.name);

  const visit = (node: any, scope: Scope): void => {
    switch (node.type) {
      case "Program": {
        const programScope = scopeMap.get(node) ?? scope;
        for (const statement of node.body) {
          visit(statement, programScope);
        }
        return;
      }

      case "BlockStatement": {
        const blockScope = scopeMap.get(node) ?? scope;
        for (const statement of node.body) {
          visit(statement, blockScope);
        }
        return;
      }

      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const functionScope = scopeMap.get(node) ?? scope;
        for (const param of node.params ?? []) {
          visitDefaultValues(param, functionScope, visit);
        }
        visit(node.body, functionScope);
        return;
      }

      case "CatchClause": {
        const catchScope = scopeMap.get(node) ?? scope;
        visit(node.body, catchScope);
        return;
      }

      case "UnaryExpression":
        // `typeof readFile` only asks whether the helper exists.
        if (
          node.operator === "typeof" &&
          (node.argument.type === "Identifier" ||
            isGlobalHelper(node.argument, scope))
        ) {
          return;
        }
        recurseChildren(node, scope, visit);
        return;

      case "AssignmentExpression":
        // `globalThis.getFile = …` defines the helper.
        if (!isGlobalHelper(node.left, scope)) visit(node.left, scope);
        visit(node.right, scope);
        return;

      case "MemberExpression":
        if (isGlobalHelper(node, scope)) {
          calls.push({ name: node.property.name });
          return;
        }
        recurseChildren(node, scope, visit);
        return;

      case "Identifier":
        if (helperNameSet.has(node.name) && !isBound(scope, node.name)) {
          calls.push({ name: node.name });
        }
        return;

      case "CallExpression":
        if (
          node.callee?.type === "Identifier" &&
          helperNameSet.has(node.callee.name) &&
          !isBound(scope, node.callee.name)
        ) {
          calls.push({
            name: node.callee.name,
            literalKey: extractLiteralKey(node.arguments?.[0]),
          });
          // Not the callee, which would count as a helper passed on.
          for (const argument of node.arguments) visit(argument, scope);
          return;
        }
        if (isGlobalHelper(node.callee, scope)) {
          calls.push({
            name: node.callee.property.name,
            literalKey: extractLiteralKey(node.arguments?.[0]),
          });
          for (const argument of node.arguments) visit(argument, scope);
          return;
        }
        recurseChildren(node, scope, visit);
        return;

      case "ForStatement": {
        const loopScope = scopeMap.get(node) ?? scope;
        if (node.init) visit(node.init, loopScope);
        if (node.test) visit(node.test, loopScope);
        if (node.update) visit(node.update, loopScope);
        if (node.body) visit(node.body, loopScope);
        return;
      }

      case "ForInStatement":
      case "ForOfStatement": {
        const loopScope = scopeMap.get(node) ?? scope;
        if (node.left) visit(node.left, loopScope);
        if (node.right) visit(node.right, scope);
        if (node.body) visit(node.body, loopScope);
        return;
      }

      default:
        recurseChildren(node, scope, visit);
    }
  };

  const programScope = scopeMap.get(ast);
  if (!programScope) {
    return [];
  }

  visit(ast as any, programScope);
  return calls;
}

// ─── Regex fallback (shared with worker) ─────────────────────────────

function hasLikelyLocalBinding(script: string, helperName: string): boolean {
  const escapedName = helperName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Only suppress for imports (always top-level in ESM).  Function/variable
  // declarations may be in nested scopes, so suppressing globally would hide
  // legitimate helper calls outside those scopes.
  const patterns = [
    new RegExp(String.raw`\bimport\s+${escapedName}\b`),
    new RegExp(
      // The end is checked first, and only once per import, so a script that never closes one stays fast.
      String.raw`\bimport\s+\{(?=[^{}]*\}\s+from\b)[^{}]*\b${escapedName}\b`
    ),
  ];

  return patterns.some((pattern) => pattern.test(script));
}

function collectHelperCallsWithRegex(
  script: string,
  helperNames: readonly HelperName[]
): HelperCall[] {
  const calls: HelperCall[] = [];

  for (const helperName of helperNames) {
    const escapedName = helperName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    // globalThis.helperName(...) always refers to the runtime helper
    // regardless of any local bindings, so collect these unconditionally.
    const globalThisPattern = new RegExp(
      "globalThis\\." +
        escapedName +
        "\\s*\\(\\s*(?:['\"`]([^'\"`]+)['\"`])?",
      "g"
    );

    let match: RegExpExecArray | null = null;
    while ((match = globalThisPattern.exec(script)) !== null) {
      calls.push({
        name: helperName as HelperName,
        literalKey: match[1],
      });
    }

    // For bare helperName(...) calls, suppress only when an import binding
    // exists (imports are always top-level in ESM).
    if (hasLikelyLocalBinding(script, helperName)) {
      continue;
    }

    const barePattern = new RegExp(
      "(?<![.\\w])" + escapedName + "\\s*\\(\\s*(?:['\"`]([^'\"`]+)['\"`])?",
      "g"
    );

    match = null;
    while ((match = barePattern.exec(script)) !== null) {
      calls.push({
        name: helperName as HelperName,
        literalKey: match[1],
      });
    }

    // Passed on instead of called, as in `keys.map(getFile)`.
    const passedOnPattern = new RegExp(
      "\\b" +
        escapedName +
        "\\b(?!\\s*(?:\\(|=(?!=)))(?<=(?:[=(,[:?>]|globalThis\\.|\\breturn\\b)\\s*" +
        escapedName +
        ")"
    );
    if (passedOnPattern.test(script)) {
      calls.push({ name: helperName });
    }
  }

  return calls;
}

// ─── Collection API (shared with worker) ─────────────────────────────

function collectUnboundHelperCalls(
  script: string,
  helperNames: readonly HelperName[] = ["getFile", "readFile"]
): HelperCall[] {
  try {
    return collectHelperCallsWithAst(script, helperNames);
  } catch {
    return collectHelperCallsWithRegex(script, helperNames);
  }
}

// ─── App-specific public API ─────────────────────────────────────────

/**
 * Returns true when `script` calls `helperName`, or passes it on, at least once
 * that is NOT shadowed by a local declaration (function, variable, import).
 */
export function hasUnboundHelperCall(
  script: string,
  helperName: string
): boolean {
  return collectUnboundHelperCalls(script, [helperName as HelperName]).length > 0;
}

/**
 * Literal keys of unshadowed calls to the given helpers, in first-seen order. Calls inside
 * comments or strings are ignored. Throws when the script does not parse as plain JavaScript
 * so the caller can choose its own fallback.
 */
export function collectHelperLiteralKeys(
  script: string,
  helperNames: readonly HelperName[],
): string[] {
  const keys = collectHelperCallsWithAst(script, helperNames)
    .map((call) => call.literalKey)
    .filter((key): key is string => typeof key === "string" && key !== "");
  return [...new Set(keys)];
}
