module.exports = {
  preset: "jest-expo",
  setupFilesAfterEnv: ["<rootDir>/jest.setup.ts"],
  moduleNameMapper: {
    "^@/(.*)$": "<rootDir>/src/$1",
    // The server files the tests run are outside this package, and CI installs only this one.
    "^@babel/runtime/(.*)$": "<rootDir>/node_modules/@babel/runtime/$1",
    // Jest does not transform the package's .mjs files.
    "^lucide-react-native/icons/(.*)$": "<rootDir>/node_modules/lucide-react-native/dist/cjs/icons/$1.js",
  },
};
