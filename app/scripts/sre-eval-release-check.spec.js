const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// A fake `npm` that passes the deterministic gate and fails the live gate.
function runCheck(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sre-eval-check-"));
  fs.writeFileSync(
    path.join(dir, "npm"),
    // The deterministic run fails if the live suite is left enabled in it (it must be skipped there); the live run
    // exits 5 when its flag is not the literal "true" the suite checks (it would silently skip).
    '#!/bin/sh\n[ "$2" = "test:sre-eval:live" ] && [ "$SRE_EVAL_LIVE_ENABLED" != "true" ] && exit 5\n[ "$2" = "test:sre-eval:live" ] && exit 3\n[ "$2" = "test:sre-eval" ] && [ "$SRE_EVAL_LIVE_ENABLED" = "true" ] && exit 4\nexit 0\n',
    { mode: 0o755 },
  );
  try {
    return spawnSync(process.execPath, [path.join(__dirname, "sre-eval-release-check.js")], {
      env: {
        PATH: `${dir}${path.delimiter}${process.env.PATH}`,
        SRE_EVAL_LIVE_ENABLED: "true",
        SRE_EVAL_BASE_URL: "https://x.test",
        SRE_EVAL_AUTH_TOKEN: "t",
        SRE_EVAL_INCIDENT_IDS: "{}",
        ...env,
      },
      encoding: "utf8",
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The fake npm is a POSIX shell script; on Windows the script spawns npm.cmd through cmd.exe instead.
const describePosix = process.platform === "win32" ? describe.skip : describe;

describePosix("sre-eval-release-check", () => {
  it("does not fail the release when an advisory live gate fails", () => {
    const result = runCheck({ SRE_EVAL_RELEASE_CHANNEL: "canary" });
    expect(result.status).toBe(0);
    expect(result.stderr + result.stdout).toContain("Advisory SRE eval gate failed");
  });

  it("fails the release when a blocking live gate fails", () => {
    const result = runCheck({ SRE_EVAL_RELEASE_CHANNEL: "canary", SRE_EVAL_RELEASE_REQUIRE_LIVE: "true" });
    expect(result.status).toBe(3);
  });

  it("runs a live gate enabled with 1 as enabled, not as a silent skip", () => {
    const result = runCheck({ SRE_EVAL_RELEASE_CHANNEL: "canary", SRE_EVAL_RELEASE_REQUIRE_LIVE: "1", SRE_EVAL_LIVE_ENABLED: "1" });
    expect(result.status).toBe(3);
  });
});
