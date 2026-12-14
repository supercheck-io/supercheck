import { renderHook } from "@testing-library/react";
import { useDocumentLanguage } from "./use-document-language";

it("sets lang and dir on <html> and restores them on unmount", () => {
  document.documentElement.lang = "en";
  document.documentElement.dir = "";
  const { unmount } = renderHook(() => useDocumentLanguage("ar"));
  expect(document.documentElement.lang).toBe("ar");
  expect(document.documentElement.dir).toBe("rtl");
  unmount();
  expect(document.documentElement.lang).toBe("en");
  expect(document.documentElement.dir).toBe("");
});

it("leaves <html> alone when disabled (the in-app preview)", () => {
  document.documentElement.lang = "en";
  renderHook(() => useDocumentLanguage("de", false));
  expect(document.documentElement.lang).toBe("en");
});

it("labels a language with no translation as the English it renders", () => {
  document.documentElement.lang = "en";
  document.documentElement.dir = "";
  renderHook(() => useDocumentLanguage("he"));
  expect(document.documentElement.lang).toBe("en");
  expect(document.documentElement.dir).toBe("ltr");
});

it("keeps a region variant of a supported language", () => {
  document.documentElement.lang = "en";
  renderHook(() => useDocumentLanguage("ar-SA"));
  expect(document.documentElement.lang).toBe("ar");
  expect(document.documentElement.dir).toBe("rtl");
});
