import { buildHoldPayload, encryptHoldValue, type ManifestConversion } from "../../src/dashboard/manifest";

/**
 * Encrypted hold cookie value for a fresh conversion. Test-only: production
 * mints the cookie through `buildHoldCookie`, so the string form lives here.
 */
export async function createHoldValue(
  conversion: ManifestConversion,
  login: string,
  secret: string,
  appId: string,
  workspaceId: string,
  nowMs = Date.now(),
): Promise<string> {
  return encryptHoldValue(buildHoldPayload(conversion, login, appId, workspaceId, nowMs), secret);
}
