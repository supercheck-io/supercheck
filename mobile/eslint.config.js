const { defineConfig } = require("eslint/config");
const expo = require("eslint-config-expo/flat");

module.exports = defineConfig([
  expo,
  { ignores: ["dist/*", ".expo/*", "ios/*", "android/*"] },
  // TypeScript checks this, and the rule cannot follow the ".types" files that Expo packages export from.
  { rules: { "import/namespace": "off" } },
]);
