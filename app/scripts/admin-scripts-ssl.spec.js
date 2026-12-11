/** @jest-environment node */
const fs = require("node:fs");
const path = require("node:path");

// The admin scripts must connect with the same TLS posture as the app and migrations (db-ssl.js),
// or they fail with "SSL/TLS required" on Cloud.
test.each(["bootstrap-admin.js", "revoke-admin.js"])("%s uses the shared database TLS config", (file) => {
  const source = fs.readFileSync(path.join(__dirname, file), "utf8");
  expect(source).toContain("require('./db-ssl.js')");
  expect(source).toContain("ssl: getDatabaseSSLConfig()");
  expect(source).not.toContain("DATABASE_SSL");
});
