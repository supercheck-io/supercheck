import {
  SUPPORTED_LANGUAGES,
  getLocaleForLanguage,
  getTranslations,
  resolveStatusPageLanguage,
} from "./status-page-translations";

describe("status page language resolution", () => {
  it("resolves a region variant to its base strings and an untranslated code to English", () => {
    expect(resolveStatusPageLanguage("pt-BR")).toBe("pt");
    expect(resolveStatusPageLanguage("ar-SA")).toBe("ar");
    expect(resolveStatusPageLanguage("nb-NO")).toBe("no");
    expect(resolveStatusPageLanguage("he")).toBe("en");
    expect(getTranslations("pt-BR")).toBe(getTranslations("pt"));
    expect(getTranslations("he")).toBe(getTranslations("en"));
  });

  it("formats a region variant in its region and an untranslated code in English", () => {
    expect(getLocaleForLanguage("en")).toBe("en-US");
    expect(getLocaleForLanguage("pt-BR")).toBe("pt-BR");
    expect(getLocaleForLanguage("ar-SA")).toBe("ar-SA");
    expect(getLocaleForLanguage("he")).toBe("en-US");
  });

  it("never returns a tag Intl rejects, so a malformed stored code cannot break the page", () => {
    const locale = getLocaleForLanguage("pt-not_a_region!");
    expect(locale).toBe("pt-PT");
    expect(() => new Intl.DateTimeFormat(locale)).not.toThrow();
  });

  it("gives every supported language a locale", () => {
    for (const { code } of SUPPORTED_LANGUAGES) {
      expect(getLocaleForLanguage(code)).not.toBe("");
    }
  });
});

it.each(SUPPORTED_LANGUAGES.filter(({ code }) => code !== "en").map(({ code }) => code))(
  "has its own subscription replies in %s, not the English ones",
  (code) => {
    const keys = [
      "toastSubscriptionSuccess", "checkEmailForVerification", "subscribeTooManyRequests", "subscribeNotAvailable",
      "subscribeSelectionGone", "subscribeLimitReached", "subscribeAlreadySubscribed",
    ] as const;
    for (const key of keys) {
      expect(getTranslations(code)[key]).toBeTruthy();
      expect(getTranslations(code)[key]).not.toBe(getTranslations("en")[key]);
    }
  },
);
