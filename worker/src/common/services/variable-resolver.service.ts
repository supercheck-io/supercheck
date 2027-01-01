/**
 * Variable Resolver Service
 *
 * Provides secure variable and secret resolution for synthetic monitor execution.
 * Mirrors the logic from app/src/lib/variable-resolver.ts for DRY consistency.
 *
 * Security Considerations:
 * - Secrets are decrypted in-memory only when needed
 * - Secrets are never logged or exposed in error messages
 * - Project-scoped encryption ensures cross-project isolation
 */

import { Injectable, Logger } from '@nestjs/common';
import { DbService } from '../../db/db.service';
import { decryptSecret, type SecretEnvelope } from '../security/secret-crypto';
import { filterSecretVariablesToUsedKeys } from '../utils/script-analysis';

// Encrypted value format used by the app
const ENCRYPTED_PREFIX = 'enc:v1:';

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

/**
 * Decodes the encrypted envelope from the serialized format
 */
function decodeEnvelope(serialized: string): SecretEnvelope {
  const payload = serialized.slice(ENCRYPTED_PREFIX.length);
  const json = Buffer.from(payload, 'base64').toString('utf8');
  return JSON.parse(json) as SecretEnvelope;
}

/**
 * Decrypts a value that was encrypted by the app's encryptValue function
 * @param encryptedValue The encrypted value string (starting with enc:v1:)
 * @param projectId The project ID used as encryption context
 */
export function decryptValue(
  encryptedValue: string,
  projectId: string,
): string {
  if (!encryptedValue.startsWith(ENCRYPTED_PREFIX)) {
    throw new Error('Unsupported encrypted value format');
  }

  const envelope = decodeEnvelope(encryptedValue);
  // The app can have saved the id in capitals: same project, other spelling.
  const sameProject =
    envelope.context?.toLowerCase() === projectId.toLowerCase();
  return decryptSecret(envelope, {
    context: sameProject ? envelope.context : projectId,
  });
}

function normalizeFileSize(fileSize: number | null | undefined): number | null {
  return typeof fileSize === 'number' && fileSize > 0 ? fileSize : null;
}

@Injectable()
export class VariableResolverService {
  private readonly logger = new Logger(VariableResolverService.name);

  constructor(private readonly dbService: DbService) {}

  /**
   * Resolve all variables for a project
   * This method fetches variables from the database and decrypts secrets securely
   *
   * @param projectId The project ID to resolve variables for
   * @param scripts When given, only secrets these scripts use are decrypted, so an
   *   unreadable unused secret cannot fail the run
   * @returns Object containing resolved variables and secrets
   */
  async resolveProjectVariables(
    projectId: string,
    scripts?: string[],
  ): Promise<VariableResolutionResult> {
    const errors: string[] = [];
    let result: VariableResolutionResult;
    try {
      // Fetch all variables for the project
      const variables = await this.dbService.getProjectVariables(projectId);

      const resolvedVariables: Record<string, string> = {};
      const resolvedSecrets: Record<string, string> = {};
      const resolvedFiles: Record<string, FileVariableMetadata> = {};

      const usedSecretKeys = scripts
        ? new Set(
            Object.keys(
              filterSecretVariablesToUsedKeys(
                Object.fromEntries(
                  variables
                    .filter((v) => v.isSecret || v.type === 'secret')
                    .map((v) => [v.key, '']),
                ),
                scripts,
              ),
            ),
          )
        : null;

      for (const variable of variables) {
        try {
          const varType =
            variable.type || (variable.isSecret ? 'secret' : 'variable');

          if (varType === 'file') {
            if (variable.storagePath && variable.fileName) {
              resolvedFiles[variable.key] = {
                storagePath: variable.storagePath,
                fileName: variable.fileName,
                mimeType: variable.mimeType || 'application/octet-stream',
                // Legacy rows may not have persisted file_size metadata yet.
                // The download layer validates the actual object size.
                fileSize: normalizeFileSize(variable.fileSize),
              };
            } else {
              errors.push(
                `File variable '${variable.key}' is missing storage path or file name`,
              );
            }
            continue;
          }

          if (variable.isSecret || varType === 'secret') {
            // Skip secrets no script references; they are never injected
            if (usedSecretKeys && !usedSecretKeys.has(variable.key)) continue;
            if (variable.encryptedValue) {
              const value = decryptValue(variable.encryptedValue, projectId);
              resolvedSecrets[variable.key] = value;
            } else {
              errors.push(
                `Secret variable '${variable.key}' has no encrypted value`,
              );
            }
          } else {
            // Use plain text value for non-secret variables
            resolvedVariables[variable.key] = variable.value;
          }
        } catch (error) {
          // Log error without exposing secret details
          this.logger.error(
            `Failed to resolve variable '${variable.key}': ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
          errors.push(
            variable.isSecret || variable.type === 'secret'
              ? `secret '${variable.key}' could not be decrypted`
              : `variable '${variable.key}' could not be resolved`,
          );
        }
      }

      this.logger.log(
        `Resolved ${Object.keys(resolvedVariables).length} variables, ${Object.keys(resolvedSecrets).length} secrets, and ${Object.keys(resolvedFiles).length} files for project ${projectId}`,
      );

      result = {
        variables: resolvedVariables,
        secrets: resolvedSecrets,
        files: resolvedFiles,
      };
    } catch (error) {
      this.logger.error(
        `Failed to resolve variables for project ${projectId}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      // Queue payloads intentionally contain no decrypted secrets. Continuing
      // with empty values would execute a tenant test with different semantics
      // and could target the wrong system, so resolution uncertainty is fatal.
      // The cause tells a failed read, which is our fault, from a variable that needs fixing.
      throw new Error('Failed to securely resolve project variables', {
        cause: error,
      });
    }
    if (errors.length > 0) {
      // Keys only, never values, so this message is safe to surface to the user.
      throw new Error(
        `Failed to securely resolve project variables: ${errors.join('; ')}`,
      );
    }
    return result;
  }

  /**
   * Generate both getVariable and getSecret function implementations for test execution
   *
   * Security: This embeds resolved values into JavaScript code that runs in an isolated container.
   * The generated functions provide a type-safe API for accessing configuration values.
   *
   * @param variables Plain text configuration variables
   * @param secrets Decrypted secret values (handled securely in-memory)
   * @returns JavaScript code defining getVariable() and getSecret() functions
   */
  generateVariableFunctions(
    variables: Record<string, string>,
    secrets: Record<string, string>,
    files?: Record<string, string>, // key -> file path in container
  ): string {
    // Use JSON.stringify for both keys and values to prevent injection attacks
    // JSON.stringify properly escapes backslashes, quotes, and control characters
    const variableEntries = Object.entries(variables)
      .map(([key, value]) => {
        const safeKey = JSON.stringify(key);
        const safeValue = JSON.stringify(value);
        return `${safeKey}: ${safeValue}`;
      })
      .join(', ');

    const secretEntries = Object.entries(secrets)
      .map(([key, value]) => {
        const safeKey = JSON.stringify(key);
        const safeValue = JSON.stringify(value);
        return `${safeKey}: ${safeValue}`;
      })
      .join(', ');

    const variableFunctions = `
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
  return value;
}
`;

    // Generate getFile function if files are provided
    const fileEntries = files
      ? Object.entries(files)
          .map(([key, path]) => {
            const safeKey = JSON.stringify(key);
            const safePath = JSON.stringify(path);
            return `${safeKey}: ${safePath}`;
          })
          .join(', ')
      : '';

    const getFileFunction = `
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

    return variableFunctions + getFileFunction;
  }
}
