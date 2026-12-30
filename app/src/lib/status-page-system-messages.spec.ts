import { SUPPORTED_LANGUAGES } from "./status-page-translations";
import {
  formatSystemMessage,
  getSystemMessages,
  postCreatedBodies,
  postCreatedBody,
} from "./status-page-system-messages";

describe("status page system messages", () => {
  it("generates English messages", () => {
    const messages = getSystemMessages("en");
    expect(
      formatSystemMessage(messages.autoOutageTitle, { component: "API" }),
    ).toBe("API is experiencing an outage");
    expect(messages.recoveryBody).toBe(
      "Monitoring confirms that service has recovered.",
    );
  });

  it.each([
    ["es", "La monitorización confirma que el servicio se ha recuperado."],
    ["de", "Die Überwachung bestätigt, dass der Dienst wiederhergestellt ist."],
    ["ja", "監視により、サービスが復旧したことを確認しました。"],
  ])("uses the page language (%s) for recovery updates", (language, body) => {
    expect(getSystemMessages(language).recoveryBody).toBe(body);
  });

  it("falls back to English for unknown languages", () => {
    expect(getSystemMessages("xx").autoOutageBody).toBe(
      "Monitoring detected an availability issue.",
    );
    expect(getSystemMessages("en-GB").maintenanceStartBody).toBe(
      "Scheduled maintenance is in progress.",
    );
  });

  it("interpolates every placeholder occurrence", () => {
    expect(
      formatSystemMessage("{name} / {name}", { name: "API" }),
    ).toBe("API / API");
  });

  it("leaves unknown placeholders untouched", () => {
    expect(formatSystemMessage("Hello {missing}", {})).toBe("Hello {missing}");
  });

  it("has its own maintenance reminder and cancellation text in every language", () => {
    const languages = SUPPORTED_LANGUAGES.map((language) => language.code);
    const all = languages.map((code) => getSystemMessages(code));
    expect(new Set(all.map((m) => m.maintenanceReminderBody)).size).toBe(languages.length);
    expect(new Set(all.map((m) => m.maintenanceCancelledBody)).size).toBe(languages.length);
    for (const m of all) expect(m.maintenanceReminderBody).toContain("{time}");
  });

  it("never calls planned maintenance an incident, and still recognises posts written before", () => {
    expect(postCreatedBody("en", "DB upgrade", true)).toBe("Scheduled Maintenance: DB upgrade");
    expect(postCreatedBody("de", "DB", true)).toBe("Geplante Wartung: DB");
    expect(postCreatedBody("en", "DB", false)).toBe("Incident created: DB");
    const known = postCreatedBodies("DB");
    expect(known.get("Incident created: DB")).toBe("en");
    expect(known.get("Geplante Wartung: DB")).toBe("de");
  });
});
