import { Platform, useColorScheme, type TextStyle } from "react-native";

/** The web app's colours (app/src/app/globals.css), as the hex values React Native needs. Coloured text is a little darker in light mode, to be readable at 4.5:1 on a badge. */
const light = {
  page: "#ffffff", text: "#09090b", card: "#f4f4f5", border: "#e4e4e7", muted: "#e4e4e6", mutedText: "#62626c", secondary: "#ebebec",
  primary: "#18181b", onPrimary: "#fafafa", sheet: "#ffffff", selected: "#ffffff",
  success: "#00a63e", failure: "#e7000b", warning: "#f19700", successText: "#007a33", failureText: "#c10007", warningText: "#b04600",
  successWash: "#e0f5e8", failureWash: "#fde9e9", warningWash: "#fdeed6", purpleWash: "#f3e7ff", blueWash: "#e4ecff", cyanWash: "#d9f4f9",
  respond: "#ca3500", communicate: "#4f39f6",
  ai: "#7f22fe", blue: "#1457ee", purple: "#9810fa", cyan: "#007090",
  typeAqua: "#00929f", typeCyan: "#0092b8", typeRose: "#d93382", typeTeal: "#009689", typeSky: "#0084d1", typeFuchsia: "#ce22ad",
  typeCobalt: "#005aba", typeOrchid: "#b325cf", typeOlive: "#62691b", typeSlate: "#45556c",
};
export type Colors = typeof light;
export type ColorName = keyof Colors;

const dark: Colors = {
  page: "#0b0b0d", text: "#fafafa", card: "#161619", border: "#27272a", muted: "#242328", mutedText: "#9f9fa9", secondary: "#212125",
  primary: "#fafafa", onPrimary: "#18181b", sheet: "#1d1d20", selected: "#3d3d41",
  success: "#00bc7d", failure: "#fb2c36", warning: "#fe9a00", successText: "#00bc7d", failureText: "#ff6467", warningText: "#fe9a00",
  successWash: "#092520", failureWash: "#311014", warningWash: "#2f200b", purpleWash: "#26183a", blueWash: "#142238", cyanWash: "#0b2a31",
  respond: "#ff8904", communicate: "#7c86ff",
  ai: "#a684ff", blue: "#51a2ff", purple: "#c27aff", cyan: "#51d8f1",
  typeAqua: "#23d2e2", typeCyan: "#00d3f2", typeRose: "#f87baa", typeTeal: "#00d5be", typeSky: "#00bcff", typeFuchsia: "#f378ce",
  typeCobalt: "#73b0ee", typeOrchid: "#dd77f4", typeOlive: "#abba6f", typeSlate: "#90a1b9",
};

/** The smallest size of anything to tap: 44 points on iOS, 48 on Android. */
export const TOUCH = Platform.OS === "android" ? 48 : 44;

export const useColors = (): Colors => (useColorScheme() === "dark" ? dark : light);

/** Geist has one file per weight, so a weight is chosen by family, never with `fontWeight`. */
export const FONT = { regular: "Geist-Regular", medium: "Geist-Medium", semibold: "Geist-SemiBold", bold: "Geist-Bold" } as const;

export const TEXT = {
  title: { fontFamily: FONT.semibold, fontSize: 27, lineHeight: 32, letterSpacing: -0.6 },
  page: { fontFamily: FONT.semibold, fontSize: 30, lineHeight: 36, letterSpacing: -0.7 },
  heading: { fontFamily: FONT.semibold, fontSize: 17, lineHeight: 24 },
  strong: { fontFamily: FONT.medium, fontSize: 16, lineHeight: 23 },
  body: { fontFamily: FONT.regular, fontSize: 16, lineHeight: 23 },
  small: { fontFamily: FONT.regular, fontSize: 14, lineHeight: 20 },
  badge: { fontFamily: FONT.medium, fontSize: 13, lineHeight: 18 },
} satisfies Record<string, TextStyle>;

/** Text grows to twice its size with the phone's setting. Larger than that, long words break in the middle. */
export const MAX_TEXT_SCALE = 2;
