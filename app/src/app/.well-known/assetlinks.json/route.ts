/**
 * Lets Android open links to this host in the Supercheck app instead of the browser. Android compares the installed
 * app's signing certificate with these fingerprints, which are public. Which links: `intentFilters` in mobile/app.config.ts.
 * Google Play signs the app again with its own key: add that fingerprint before the first Play release.
 */
const FINGERPRINTS = ["9D:C0:33:8C:EC:45:24:22:87:F5:ED:2D:7C:94:9A:02:78:91:EC:BB:58:27:E6:B6:D2:7E:88:11:BF:2B:6E:39"];

export const dynamic = "force-static";

export function GET() {
  return Response.json([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: "io.supercheck.app", sha256_cert_fingerprints: FINGERPRINTS },
    },
  ]);
}
