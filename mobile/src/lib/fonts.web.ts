import { Geist_400Regular } from "@expo-google-fonts/geist/400Regular";
import { Geist_500Medium } from "@expo-google-fonts/geist/500Medium";
import { Geist_600SemiBold } from "@expo-google-fonts/geist/600SemiBold";
import { Geist_700Bold } from "@expo-google-fonts/geist/700Bold";
import { useFonts } from "expo-font";

/** The browser preview has no built-in fonts. */
export function usePreviewFonts() {
  const [loaded, error] = useFonts({ "Geist-Regular": Geist_400Regular, "Geist-Medium": Geist_500Medium, "Geist-SemiBold": Geist_600SemiBold, "Geist-Bold": Geist_700Bold });
  return loaded || error !== null;
}
