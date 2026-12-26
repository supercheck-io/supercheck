import * as LocalAuthentication from "expo-local-authentication";
import { Platform } from "react-native";

import { getPreferences } from "@/lib/session";

/** "Face ID" or "fingerprint", or null when this phone has neither set up. */
export async function identityMethod(): Promise<string | null> {
  if (Platform.OS === "web" || !(await LocalAuthentication.hasHardwareAsync()) || !(await LocalAuthentication.isEnrolledAsync())) return null;
  const types = await LocalAuthentication.supportedAuthenticationTypesAsync();
  const face = types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION);
  if (Platform.OS === "ios") return face ? "Face ID" : "Touch ID";
  return types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT) ? "fingerprint" : "face unlock";
}

/** True when the person may go on: the setting is off, or they proved it is them. The phone's passcode also counts. */
export async function confirmIdentity(reason: string): Promise<boolean> {
  if (!getPreferences().confirmIdentity || Platform.OS === "web") return true;
  return (await LocalAuthentication.authenticateAsync({ promptMessage: reason })).success;
}
