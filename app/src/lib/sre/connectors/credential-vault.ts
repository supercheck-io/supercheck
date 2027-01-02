import { decryptSecret, encryptSecret, maskSecret, type SecretEnvelope } from "@/lib/security/secret-crypto";

export type ConnectorCredentialPrimitive = string | number | boolean | null;
export type ConnectorCredentialValue = {
  [key: string]: ConnectorCredentialPrimitive | ConnectorCredentialValue;
};

export type ConnectorCredentialContext = {
  organizationId: string;
  connectorId: string;
  projectId?: string | null;
};

/** The stored credential does not decrypt, for example because the encryption key was changed. Safe to show. */
export class ConnectorCredentialUnreadableError extends Error {
  constructor() {
    super("The stored integration credential cannot be read. Enter it again.");
    this.name = "ConnectorCredentialUnreadableError";
  }
}

export type EncryptedConnectorCredential = {
  encryptedCredential: string;
  encryptionVersion: 1;
  encryptionKeyContext: string;
};

export function buildConnectorCredentialContext(context: ConnectorCredentialContext): string {
  return ["sre_connector", context.organizationId, context.projectId ?? "org", context.connectorId].join(":");
}

export function encryptConnectorCredential(
  credential: ConnectorCredentialValue,
  context: ConnectorCredentialContext
): EncryptedConnectorCredential {
  const encryptionKeyContext = buildConnectorCredentialContext(context);
  const envelope = encryptSecret(JSON.stringify(credential), { context: encryptionKeyContext });

  return {
    encryptedCredential: JSON.stringify(envelope),
    encryptionVersion: 1,
    encryptionKeyContext,
  };
}

export function decryptConnectorCredential<T extends ConnectorCredentialValue = ConnectorCredentialValue>(
  encryptedCredential: string,
  context: ConnectorCredentialContext
): T {
  try {
    const envelope = JSON.parse(encryptedCredential) as SecretEnvelope;
    return JSON.parse(decryptSecret(envelope, { context: buildConnectorCredentialContext(context) })) as T;
  } catch {
    throw new ConnectorCredentialUnreadableError();
  }
}

export function maskConnectorCredential(credential: ConnectorCredentialValue): ConnectorCredentialValue {
  return Object.fromEntries(
    Object.entries(credential).map(([key, value]) => {
      if (value && typeof value === "object") {
        return [key, maskConnectorCredential(value)];
      }

      if (typeof value === "string") {
        return [key, maskSecret(value)];
      }

      return [key, value];
    })
  );
}
