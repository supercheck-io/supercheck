import { readFileSync } from "node:fs";
import { join } from "node:path";

import { COMMAND_NAV_SECTIONS } from "@/components/ui/command-search";
import { CREATE_ACTIONS } from "./create-actions";
import { AREA_TEXT, GROUP_ACTIVE_ICON, NAV } from "./nav-areas";

describe("nav areas", () => {
  it("gives every destination its own icon", () => {
    const icons = Object.values(NAV).map((entry) => entry.icon);
    expect(new Set(icons).size).toBe(icons.length);
  });

  it("gives every page of a sidebar group the group's colour, and all others the neutral one", () => {
    const groups: Record<string, string> = { Check: "automate", Respond: "respond", Communicate: "communicate" };
    for (const { heading, items } of COMMAND_NAV_SECTIONS) {
      for (const { id } of items) expect([id, NAV[id].tone]).toEqual([id, groups[heading] ?? "slate"]);
    }
    for (const [group, tone] of Object.entries(groups)) {
      expect(GROUP_ACTIVE_ICON[group]).toBe(`[&[data-active=true]>svg]:${AREA_TEXT[tone as keyof typeof AREA_TEXT]}`);
    }
    expect(Object.keys(GROUP_ACTIVE_ICON)).toEqual(Object.keys(groups));
  });

  it("gives a create action the colour of the page it opens", () => {
    const page = { "respond-incident": NAV.incidents, "respond-maintenance": NAV.monitors, "sre-service": NAV.services, "sre-integration": NAV.integrations, "sre-private-agent": NAV.privateAgents };
    for (const [id, { tone }] of Object.entries(page)) expect([id, CREATE_ACTIONS.find((action) => action.id === id)?.text]).toEqual([id, AREA_TEXT[tone]]);
  });

  it("leaves the sidebar no colour per item", () => {
    expect(readFileSync(join(__dirname, "../components/app-sidebar.tsx"), "utf8")).not.toMatch(/tone:/);
  });
});
