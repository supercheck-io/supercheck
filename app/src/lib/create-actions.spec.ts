import { monitorTypes } from "@/components/monitors/data";
import { CREATE_GROUPS, createAction, createActionsFor } from "./create-actions";

it("the Create page Service links to the services page with the form open", () => {
  expect(createAction("sre-service").url).toBe("/services?create=true");
});

it("lists groups and actions in sidebar order", () => {
  expect(CREATE_GROUPS.map((g) => g.id)).toEqual(["monitors", "tests", "jobs", "respond", "statusPages", "notifications", "setup", "admin"]);
  expect(createActionsFor("respond").map((a) => a.title)).toEqual(["Declare incident", "Schedule maintenance", "On-call schedule"]);
  expect(createActionsFor("setup").map((a) => a.title)).toEqual(["Service", "Variable", "Secret", "File", "Integration", "Private Agent"]);
  expect(createActionsFor("admin").map((a) => a.title)).toEqual(["Project", "Member", "CLI Token"]);
});

it("puts Website first in both monitor type lists", () => {
  const order = ["website", "http_request", "ping_host", "port_check", "heartbeat", "synthetic_test", "mcp_server", "ai_endpoint"];
  expect(monitorTypes.map((t) => t.value)).toEqual(order);
  expect(createActionsFor("monitors").map((a) => a.id)).toEqual(order.map((t) => `monitor-${t}`));
});
