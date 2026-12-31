/** @jest-environment node */
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("./predicate", () => ({ nextVersion: {} }));
jest.mock("@/lib/status-page-incident-core", () => ({ createIncidentSchema: { parse: jest.fn() }, insertStatusPageIncident: jest.fn() }));

import { maintenanceReminderFields, MAINTENANCE_REMINDER_HOURS } from "@/lib/status-page-incident-update";
import { maintenanceReminderBody, parseReminderLeads } from "./status-page-posts";

describe("parseReminderLeads", () => {
  it("turns stored hours into minutes, longest first", () => {
    expect(parseReminderLeads("[1,24]")).toEqual([1440, 60]);
    expect(parseReminderLeads("[0.5, 3]")).toEqual([180, 30]);
  });

  it("drops anything unusable instead of throwing", () => {
    expect(parseReminderLeads(null)).toEqual([]);
    expect(parseReminderLeads("not json")).toEqual([]);
    expect(parseReminderLeads('{"a":1}')).toEqual([]);
    expect(parseReminderLeads('[0,-2,"3",9999,6,6]')).toEqual([360]);
  });

  it("matches the lead times written on every window post", () => {
    expect(parseReminderLeads(maintenanceReminderFields.reminderIntervals)).toEqual(MAINTENANCE_REMINDER_HOURS.map((h) => h * 60).sort((a, b) => b - a));
    expect(maintenanceReminderFields.scheduledRemindPrior).toBe(true);
  });
});

describe("maintenanceReminderBody", () => {
  const min = 60_000;
  it("names the time that really remains", () => {
    expect(maintenanceReminderBody(24 * 60 * min)).toBe("Reminder: scheduled maintenance starts in 24 hours.");
    expect(maintenanceReminderBody(60 * min)).toBe("Reminder: scheduled maintenance starts in 60 minutes.");
    expect(maintenanceReminderBody(90 * min)).toBe("Reminder: scheduled maintenance starts in 2 hours.");
    expect(maintenanceReminderBody(1 * min)).toBe("Reminder: scheduled maintenance starts in 1 minute.");
  });

  it("never says zero minutes", () => {
    expect(maintenanceReminderBody(5_000)).toBe("Reminder: scheduled maintenance starts in 1 minute.");
  });

  it("uses the page's language, with the word forms its numbers need", () => {
    expect(maintenanceReminderBody(24 * 60 * min, "de")).toBe("Erinnerung: Die geplante Wartung beginnt in 24 Stunden.");
    expect(maintenanceReminderBody(60 * min, "pl")).toBe("Przypomnienie: zaplanowana konserwacja rozpocznie się za 60 minut.");
    expect(maintenanceReminderBody(1 * min, "ru")).toBe("Напоминание: плановое техническое обслуживание начнётся через 1 минуту.");
    expect(maintenanceReminderBody(60 * min, "xx")).toBe("Reminder: scheduled maintenance starts in 60 minutes.");
  });
});
