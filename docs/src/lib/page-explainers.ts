import type { ExplainerContent, ExplainerRow } from "./explainer";

const startMinute = 135;
const keyLabels = { quiet: "Nobody is needed" };

const check: ExplainerRow = { id: "check", label: "The check" };
const team: ExplainerRow = { id: "team", label: "Your team" };
const incident: ExplainerRow = { id: "incident", label: "Incident" };
const alert: ExplainerRow = { id: "alert", label: "Alert" };
const page: ExplainerRow = { id: "page", label: "Status page" };

/** One problem from the failing check to the message for customers. */
export const welcomeExplainer: ExplainerContent = {
  startMinute,
  keyLabels,
  scenarios: [
    {
      id: "story",
      label: "A check fails and is fixed",
      rows: [check, team, page],
      bars: [
        { row: "check", from: { at: -1 }, to: { at: 10 }, tone: "quiet", label: "Failing" },
        { row: "check", from: { at: 10 }, to: { at: 21 }, tone: "quiet", label: "Passing" },
        { row: "team", from: { at: -1 }, to: { at: 0 }, tone: "quiet", label: "" },
        { row: "team", from: { at: 0 }, to: { at: 9 }, tone: "alert", label: "Alerted" },
        { row: "team", from: { at: 9 }, to: { at: 21 }, tone: "quiet", label: "" },
        { row: "page", from: { at: -1 }, to: { at: 11 }, tone: "quiet", label: "" },
        { row: "page", from: { at: 11 }, to: { at: 21 }, tone: "quiet", label: "Updated" },
      ],
      moments: [
        { id: "fail", time: { at: -1 }, text: "The check fails." },
        { id: "open", time: { at: 0 }, text: "It fails again. An incident opens and alerts your team." },
        { id: "ack", time: { at: 9 }, text: "You acknowledge it and fix the problem." },
        { id: "pass", time: { at: 10 }, text: "The check passes. You resolve the incident." },
        { id: "posted", time: { at: 11 }, text: "You tell customers on the status page." },
      ],
    },
  ],
};

/** One failure below the default threshold of 2, and an outage that reaches it. */
export const monitorExplainer: ExplainerContent = {
  startMinute,
  defaultScenarioId: "outage",
  keyLabels,
  scenarios: [
    {
      id: "blip",
      label: "A short blip",
      rows: [check, alert, incident],
      bars: [
        { row: "check", from: { at: -1 }, to: { at: 0 }, tone: "quiet", label: "Fails" },
        { row: "check", from: { at: 0 }, to: { at: 2 }, tone: "quiet", label: "Passing" },
        { row: "alert", from: { at: -1 }, to: { at: 2 }, tone: "quiet", label: "None" },
        { row: "incident", from: { at: -1 }, to: { at: 2 }, tone: "quiet", label: "None" },
      ],
      moments: [
        { id: "fail", time: { at: -1 }, text: "The check fails once." },
        { id: "pass", time: { at: 0 }, text: "The next check passes. Nobody is alerted." },
      ],
    },
    {
      id: "outage",
      label: "A real outage",
      rows: [check, alert, incident],
      bars: [
        { row: "check", from: { at: -1 }, to: { at: 10 }, tone: "quiet", label: "Failing" },
        { row: "check", from: { at: 10 }, to: { at: 20 }, tone: "quiet", label: "Passing" },
        { row: "alert", from: { at: -1 }, to: { at: 0 }, tone: "quiet", label: "" },
        { row: "alert", from: { at: 0 }, to: { at: 10 }, tone: "alert", label: "Down" },
        { row: "alert", from: { at: 10 }, to: { at: 20 }, tone: "quiet", label: "Recovered" },
        { row: "incident", from: { at: -1 }, to: { at: 0 }, tone: "quiet", label: "" },
        { row: "incident", from: { at: 0 }, to: { at: 10 }, tone: "alert", label: "Open" },
        { row: "incident", from: { at: 10 }, to: { at: 20 }, tone: "quiet", label: "Resolved" },
      ],
      moments: [
        { id: "fail", time: { at: -1 }, text: "The check fails once." },
        { id: "alert", time: { at: 0 }, text: "It fails again. An alert goes out, an incident opens." },
        { id: "pass", time: { at: 10 }, text: "The check passes. A recovery alert goes out." },
        { id: "resolved", time: { at: 10 }, text: "If nobody acknowledged the incident, it resolves by itself." },
      ],
    },
  ],
};

/** An incident from an alert can close by itself. One declared by a person cannot. */
export const incidentsExplainer: ExplainerContent = {
  startMinute,
  defaultScenarioId: "monitor",
  keyLabels,
  scenarios: [
    {
      id: "monitor",
      label: "Opened by a monitor",
      rows: [incident, team],
      bars: [
        { row: "incident", from: { at: 0 }, to: { at: 11 }, tone: "alert", label: "Open" },
        { row: "incident", from: { at: 11 }, to: { at: 20 }, tone: "quiet", label: "Resolved" },
        { row: "team", from: { at: 0 }, to: { at: 11 }, tone: "alert", label: "Alerted" },
        { row: "team", from: { at: 11 }, to: { at: 20 }, tone: "quiet", label: "" },
      ],
      moments: [
        { id: "open", time: { at: 0 }, text: "A check keeps failing. An incident opens." },
        { id: "alert", time: { at: 0 }, text: "Your team is alerted." },
        { id: "pass", time: { at: 11 }, text: "The check passes. If nobody acknowledged, it resolves by itself." },
        { id: "acknowledged", time: { at: 11 }, text: "If someone acknowledged, it stays open until you resolve it." },
      ],
    },
    {
      id: "declared",
      label: "Declared by a person",
      rows: [incident, team],
      bars: [
        { row: "incident", from: { at: 0 }, to: { at: 11 }, tone: "alert", label: "Open" },
        { row: "incident", from: { at: 11 }, to: { at: 20 }, tone: "quiet", label: "Resolved" },
        { row: "team", from: { at: 0 }, to: { at: 11 }, tone: "alert", label: "Alerted" },
        { row: "team", from: { at: 11 }, to: { at: 20 }, tone: "quiet", label: "" },
      ],
      moments: [
        { id: "declare", time: { at: 0 }, text: "You see a problem no check caught and declare it." },
        { id: "alert", time: { at: 0 }, text: "The Default policy decides who is alerted." },
        { id: "resolve", time: { at: 11 }, text: "You resolve it. It never resolves by itself." },
      ],
    },
  ],
};

/** The same incident for the team and for the public. */
export const statusPageExplainer: ExplainerContent = {
  startMinute,
  defaultScenarioId: "team",
  keyLabels,
  scenarios: [
    {
      id: "team",
      label: "What your team sees",
      rows: [incident, page],
      bars: [
        { row: "incident", from: { at: 0 }, to: { at: 14 }, tone: "alert", label: "Open" },
        { row: "incident", from: { at: 14 }, to: { at: 22 }, tone: "quiet", label: "Resolved" },
        { row: "page", from: { at: 0 }, to: { at: 2 }, tone: "quiet", label: "" },
        { row: "page", from: { at: 2 }, to: { at: 14 }, tone: "quiet", label: "Investigating" },
        { row: "page", from: { at: 14 }, to: { at: 22 }, tone: "quiet", label: "Resolved" },
      ],
      moments: [
        { id: "open", time: { at: 0 }, text: "An incident opens. Only your team can see it." },
        { id: "post", time: { at: 2 }, text: "You post an update to the status page." },
        { id: "resolve", time: { at: 14 }, text: "You resolve the incident and publish that too." },
      ],
    },
    {
      id: "customers",
      label: "What customers see",
      rows: [incident, page],
      bars: [
        { row: "incident", from: { at: 0 }, to: { at: 22 }, tone: "quiet", label: "Hidden" },
        { row: "page", from: { at: 0 }, to: { at: 2 }, tone: "quiet", label: "" },
        { row: "page", from: { at: 2 }, to: { at: 14 }, tone: "quiet", label: "Investigating" },
        { row: "page", from: { at: 14 }, to: { at: 22 }, tone: "quiet", label: "Resolved" },
      ],
      moments: [
        { id: "post", time: { at: 2 }, text: "Your update appears as Investigating." },
        { id: "notify", time: { at: 2 }, text: "Subscribers are told only if you chose Notify subscribers." },
        { id: "resolve", time: { at: 14 }, text: "The status page shows Resolved." },
      ],
    },
  ],
};

/** A failure during a maintenance window is silent. One that outlasts it is not. */
export const maintenanceExplainer: ExplainerContent = {
  startMinute,
  defaultScenarioId: "back",
  keyLabels,
  scenarios: [
    {
      id: "back",
      label: "Back before it ends",
      rows: [{ id: "window", label: "Window" }, check, team],
      bars: [
        { row: "window", from: { at: 0 }, to: { at: 12 }, tone: "quiet", label: "Maintenance" },
        { row: "window", from: { at: 12 }, to: { at: 22 }, tone: "quiet", label: "Ended" },
        { row: "check", from: { at: 0 }, to: { at: 2 }, tone: "quiet", label: "" },
        { row: "check", from: { at: 2 }, to: { at: 9 }, tone: "quiet", label: "Failing" },
        { row: "check", from: { at: 9 }, to: { at: 22 }, tone: "quiet", label: "Passing" },
        { row: "team", from: { at: 0 }, to: { at: 22 }, tone: "quiet", label: "Not alerted" },
      ],
      moments: [
        { id: "start", time: { at: 0 }, text: "The window starts. Checks keep running." },
        { id: "fail", time: { at: 2 }, text: "The check fails. No alert, no incident." },
        { id: "pass", time: { at: 9 }, text: "The check passes. Uptime is not affected." },
        { id: "end", time: { at: 12 }, text: "The window ends. Nobody was alerted." },
      ],
    },
    {
      id: "down",
      label: "Still down after it",
      rows: [{ id: "window", label: "Window" }, check, team],
      bars: [
        { row: "window", from: { at: 0 }, to: { at: 12 }, tone: "quiet", label: "Maintenance" },
        { row: "window", from: { at: 12 }, to: { at: 22 }, tone: "quiet", label: "Ended" },
        { row: "check", from: { at: 0 }, to: { at: 2 }, tone: "quiet", label: "" },
        { row: "check", from: { at: 2 }, to: { at: 22 }, tone: "quiet", label: "Failing" },
        { row: "team", from: { at: 0 }, to: { at: 14 }, tone: "quiet", label: "Not alerted" },
        { row: "team", from: { at: 14 }, to: { at: 22 }, tone: "alert", label: "Alerted" },
      ],
      moments: [
        { id: "start", time: { at: 0 }, text: "The window starts. Checks keep running." },
        { id: "fail", time: { at: 2 }, text: "The check fails. No alert, no incident." },
        { id: "end", time: { at: 12 }, text: "The window ends. Failures count from zero." },
        { id: "alert", time: { at: 14 }, text: "It failed twice more. Your team is alerted." },
      ],
    },
  ],
};
