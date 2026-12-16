#!/usr/bin/env node

const { spawnSync } = require("node:child_process");
const {
  buildSreEvalReleasePolicy,
  summarizeSreEvalReleasePolicy,
  validateSreEvalReleasePolicy,
} = require("./sre-eval-release-policy");

function run(command, args, { blocking = true, env = process.env } = {}) {
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  if (result.error) {
    throw result.error;
  }

  if (result.status !== 0) {
    if (!blocking) {
      console.warn(`Advisory SRE eval gate failed (${result.status === null ? `signal ${result.signal}` : `exit ${result.status}`}); not blocking release.`);
      return;
    }
    process.exit(result.status ?? 1);
  }
}

function main() {
  const policy = buildSreEvalReleasePolicy();
  validateSreEvalReleasePolicy(policy);

  console.log(`SRE eval release policy: ${summarizeSreEvalReleasePolicy(policy)}`);
  console.log("Running deterministic SRE eval release gate...");
  // `test:sre-eval` also holds the live and model suites; they run below under their own policy, so keep them
  // out of this blocking run.
  run("npm", ["run", "test:sre-eval"], {
    env: { ...process.env, SRE_EVAL_LIVE_ENABLED: "false", SRE_EVAL_MODEL_GRADE_ENABLED: "false" },
  });

  // The suites only accept the literal "true"; the policy also accepts "1"/"yes", so pass the normalized flags
  // or a required gate would skip its tests and still pass. Model grading is only enabled with live.
  if (policy.live.enabled) {
    console.log(`Running seeded live SRE eval release gate (${policy.live.mode})...`);
    run("npm", ["run", "test:sre-eval:live"], {
      blocking: policy.live.mode === "blocking",
      env: { ...process.env, SRE_EVAL_LIVE_ENABLED: "true" },
    });
  } else {
    console.log(`Skipping seeded live SRE eval release gate (${policy.live.mode}).`);
  }

  if (policy.modelGrade.enabled) {
    console.log(`Running model-graded SRE eval release gate (${policy.modelGrade.mode})...`);
    run("npm", ["run", "test:sre-eval:model"], {
      blocking: policy.modelGrade.mode === "blocking",
      env: { ...process.env, SRE_EVAL_LIVE_ENABLED: "true", SRE_EVAL_MODEL_GRADE_ENABLED: "true" },
    });
  } else {
    console.log(`Skipping model-graded SRE eval release gate (${policy.modelGrade.mode}).`);
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
