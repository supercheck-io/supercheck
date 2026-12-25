import { db } from "@/utils/db";
import { projectVariables } from "@/db/schema";
import { eq } from "drizzle-orm";
import { decryptValue } from "@/lib/encryption";
import { createLogger } from "@/lib/logger/pino-config";
import { collectHelperLiteralKeys } from "@/lib/helper-call-analysis";

const logger = createLogger({ module: "variable-resolver" });

export interface ResolvedVariable {
  key: string;
  value: string;
}

export interface FileVariableMetadata {
  storagePath: string;
  fileName: string;
  mimeType: string;
  fileSize: number | null;
}

export interface VariableResolutionResult {
  variables: Record<string, string>;
  secrets: Record<string, string>;
  files: Record<string, FileVariableMetadata>;
  errors?: string[];
}

function normalizeFileSize(fileSize: number | null | undefined): number | null {
  return typeof fileSize === "number" && fileSize > 0 ? fileSize : null;
}

/**
 * Resolve all variables for a project
 * This function should be called server-side during job/test creation
 */
export async function resolveProjectVariables(
  projectId: string
): Promise<VariableResolutionResult> {
  try {
    // Fetch all variables for the project
    const variables = await db
      .select()
      .from(projectVariables)
      .where(eq(projectVariables.projectId, projectId));

    const resolvedVariables: Record<string, string> = {};
    const resolvedSecrets: Record<string, string> = {};
    const resolvedFiles: Record<string, FileVariableMetadata> = {};
    const errors: string[] = [];

    for (const variable of variables) {
      try {
        const varType = variable.type || (variable.isSecret ? 'secret' : 'variable');

        if (varType === 'file') {
          if (variable.storagePath && variable.fileName) {
            resolvedFiles[variable.key] = {
              storagePath: variable.storagePath,
              fileName: variable.fileName,
              mimeType: variable.mimeType || 'application/octet-stream',
              // Legacy rows created before file_size was backfilled may still exist.
              // The worker validates the actual object size before buffering it.
              fileSize: normalizeFileSize(variable.fileSize),
            };
          } else {
            errors.push(
              `File variable '${variable.key}' is missing storage path or file name`
            );
          }
          continue;
        }

        let value: string;

        if (variable.isSecret) {
          // Decrypt secret variables
          if (variable.encryptedValue) {
            value = decryptValue(variable.encryptedValue, projectId);
            resolvedSecrets[variable.key] = value;
          } else {
            errors.push(
              `Secret variable '${variable.key}' has no encrypted value`
            );
            continue;
          }
        } else {
          // Use plain text value for non-secret variables
          value = variable.value;
          resolvedVariables[variable.key] = value;
        }
      } catch (error) {
        logger.warn({ key: variable.key, err: error }, "Failed to resolve variable");
        errors.push(
          `Failed to resolve variable '${variable.key}': ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    return {
      variables: resolvedVariables,
      secrets: resolvedSecrets,
      files: resolvedFiles,
      errors: errors.length > 0 ? errors : undefined,
    };
  } catch (error) {
    logger.error(
      { projectId, err: error },
      "Failed to resolve variables for project"
    );
    return {
      variables: {},
      secrets: {},
      files: {},
      errors: [
        `Failed to resolve variables: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ],
    };
  }
}

// The text of a string from its opening quote, without the closing one. Only a template literal may span lines.
const STRING_TEXT: Record<string, RegExp> = {
  '"': /"(?:\\.|[^"\\\n])*/y,
  "'": /'(?:\\.|[^'\\\n])*/y,
  "`": /`(?:\\.|[^`\\])*/y,
};

/**
 * Replaces JS comments with a space and keeps string literals. An unclosed quote or comment is plain text; how far it
 * was searched is remembered, so a script full of them is still read once.
 */
function dropComments(script: string): string {
  const searchedTo: Record<string, number> = {};
  const token = /["'`]|\/[/*]/g;
  let result = "";
  let copiedTo = 0;
  for (let match = token.exec(script); match; match = token.exec(script)) {
    const start = match.index;
    const kind = match[0];
    let end: number;
    if (kind === "//") {
      const newline = script.indexOf("\n", start);
      end = newline < 0 ? script.length : newline;
    } else {
      token.lastIndex = start + 1;
      if (start < (searchedTo[kind] ?? 0)) continue;
      if (kind === "/*") {
        end = script.indexOf("*/", start + 2) + 2;
        if (end < 2) {
          searchedTo[kind] = script.length;
          continue;
        }
      } else {
        const text = STRING_TEXT[kind];
        text.lastIndex = start;
        text.exec(script);
        if (script[text.lastIndex] === kind) token.lastIndex = text.lastIndex + 1;
        else searchedTo[kind] = text.lastIndex;
        continue;
      }
    }
    result += `${script.slice(copiedTo, start)} `;
    copiedTo = token.lastIndex = end;
  }
  return result + script.slice(copiedTo);
}

/**
 * Parse script to find variable helper calls and extract variable names.
 * This is used for validation and optimization
 */
export function extractVariableNames(script: string): string[] {
  try {
    return collectHelperLiteralKeys(script, ["getVariable", "getSecret", "getFile", "readFile"]);
  } catch {
    // Not plain JavaScript (for example TypeScript syntax): fall back to the regex scan below.
  }
  const variableNames = new Set<string>();
  // Commented-out helper calls are not counted.
  script = dropComments(script);

  // Match standalone helper calls only, not methods like fs.readFile().
  const regex =
    /(?<![.\w])(?:getVariable|getSecret|getFile|readFile)\s*\(\s*['"`]([^'"`]+)['"`]/g;
  let match;

  while ((match = regex.exec(script)) !== null) {
    variableNames.add(match[1]);
  }

  return [...variableNames];
}

/**
 * Generate getVariable, getSecret, and getFile function implementations for test execution
 */
export function generateVariableFunctions(
  variables: Record<string, string>,
  secrets: Record<string, string>,
  files?: Record<string, string>, // key -> file path in container
): string {
  // Use JSON.stringify for both keys and values to prevent injection attacks
  // JSON.stringify properly escapes backslashes, quotes, and control characters
  const variableEntries = Object.entries(variables)
    .map(
      ([key, value]) => {
        const safeKey = JSON.stringify(key);
        const safeValue = JSON.stringify(value);
        return `${safeKey}: ${safeValue}`;
      }
    )
    .join(", ");

  const secretEntries = Object.entries(secrets)
    .map(
      ([key, value]) => {
        const safeKey = JSON.stringify(key);
        const safeValue = JSON.stringify(value);
        return `${safeKey}: ${safeValue}`;
      }
    )
    .join(", ");

  const fileEntries = files
    ? Object.entries(files)
        .map(([key, path]) => {
          const safeKey = JSON.stringify(key);
          const safePath = JSON.stringify(path);
          return `${safeKey}: ${safePath}`;
        })
        .join(", ")
    : "";

  return `
function getVariable(key, options = {}) {
  const variables = {${variableEntries}};
  
  const value = variables[key];
  
  if (value === undefined) {
    if (options.required) {
      throw new Error(\`Required variable '\${key}' is not defined\`);
    }
    return options.default !== undefined ? options.default : '';
  }
  
  // Handle type conversion
  if (options.type) {
    switch (options.type) {
      case 'number':
        const num = Number(value);
        if (isNaN(num)) {
          throw new Error(\`Variable '\${key}' cannot be converted to number: \${value}\`);
        }
        return num;
      case 'boolean':
        return value.toLowerCase() === 'true' || value === '1';
      case 'string':
      default:
        return value;
    }
  }
  
  return value;
}

function getSecret(key, options = {}) {
  const secrets = {${secretEntries}};
  
  const value = secrets[key];
  
  if (value === undefined) {
    if (options.required) {
      throw new Error(\`Required secret '\${key}' is not defined\`);
    }
    return options.default !== undefined ? options.default : '';
  }
  
  // Handle type conversion
  if (options.type) {
    switch (options.type) {
      case 'number':
        const num = Number(value);
        if (isNaN(num)) {
          throw new Error(\`Secret '\${key}' cannot be converted to number\`);
        }
        return num;
      case 'boolean':
        return value.toLowerCase() === 'true' || value === '1';
      case 'string':
      default:
        return value;
    }
  }
  
  // Return the actual string value directly
  // This allows secrets to work with template literals, HTTP headers, form fills, etc.
  // Security note: secrets are already embedded in the script at execution time,
  // so returning the raw value doesn't introduce additional exposure
  return value;
}

function getFile(key) {
  const files = {${fileEntries}};
  
  const filePath = files[key];
  
  if (filePath === undefined) {
    throw new Error(\`File variable '\${key}' is not defined. Make sure you have created a file-type variable with this key.\`);
  }
  
  return filePath;
}

function readFile(key, encoding) {
  const files = {${fileEntries}};
  
  const filePath = files[key];
  
  if (filePath === undefined) {
    throw new Error(\`File variable '\${key}' is not defined. Make sure you have created a file-type variable with this key.\`);
  }
  
  const fs = require('fs');
  return fs.readFileSync(filePath, encoding || 'utf-8');
}
`;
}

/**
 * @deprecated Use generateVariableFunctions instead
 * Generate the getVariable function implementation for test execution
 */
export function generateGetVariableFunction(
  variables: Record<string, string>
): string {
  return generateVariableFunctions(variables, {});
}
