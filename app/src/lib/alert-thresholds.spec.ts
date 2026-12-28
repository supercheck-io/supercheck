import { newMonitorFailureThreshold } from "./alert-thresholds";

it("starts new monitors at 2 failures, but a heartbeat at its first missed ping", () => {
  expect(["website", "http_request", "mcp_server", "heartbeat"].map(newMonitorFailureThreshold)).toEqual([2, 2, 2, 1]);
});
