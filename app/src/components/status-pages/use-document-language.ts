"use client";

import { useEffect } from "react";

/**
 * Sets the page's language and direction on <html>, which the root layout fixes to English, so screen readers,
 * translation and punctuation follow the status page's language. Restores the previous values on unmount.
 */
export function useDocumentLanguage(language: string, enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    const previous = { lang: root.lang, dir: root.dir };
    root.lang = language;
    root.dir = language === "ar" ? "rtl" : "ltr";
    return () => {
      root.lang = previous.lang;
      root.dir = previous.dir;
    };
  }, [language, enabled]);
}
