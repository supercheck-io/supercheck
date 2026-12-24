import expected from "expo/bundledNativeModules.json";

const minor = (version: string) => version.replace(/^[~^]/, "").split(".").slice(0, 2).join(".");

// `expo-doctor` checks only what package.json lists. A native module that arrives through another package and is newer than the SDK breaks the iOS and Android builds.
it("installs every native module at the version this Expo SDK is built for", () => {
  const wrong = Object.entries(expected as Record<string, string>).flatMap(([name, range]) => {
    let installed: string;
    try {
      installed = (jest.requireActual(`${name}/package.json`) as { version: string }).version;
    } catch {
      return [];
    }
    return minor(installed) === minor(range) ? [] : [`${name} ${installed}, expected ${range}`];
  });
  expect(wrong).toEqual([]);
});
