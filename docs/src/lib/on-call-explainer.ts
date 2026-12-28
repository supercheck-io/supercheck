import type { ExplainerContent, TimeSpec } from "./explainer";

const fail: TimeSpec = { at: -1 };
const answerEnd: TimeSpec = { after: "resolved", plus: 2 };
const sleepEnd: TimeSpec = { after: "resolve", plus: 2 };
const adminsEnd: TimeSpec = { step: 5 };

export const onCallExplainer: ExplainerContent = {
  startMinute: 135,
  waitLabel: "Each step waits",
  waits: [1, 5, 15],
  defaultWait: 5,
  defaultScenarioId: "sleeps",
  scenarios: [
    {
      id: "answers",
      label: "Priya answers",
      rows: [
        { id: "check", label: "The check" },
        { id: "priya", label: "Priya's phone" },
        { id: "sam", label: "Sam's phone" },
      ],
      bars: [
        { row: "check", from: fail, to: { after: "pass", plus: 0 }, tone: "quiet", label: "Failing" },
        { row: "check", from: { after: "pass", plus: 0 }, to: answerEnd, tone: "quiet", label: "Passing" },
        { row: "priya", from: { step: 0 }, to: { after: "ack", plus: 0 }, tone: "alert", label: "Rings" },
        { row: "priya", from: { after: "ack", plus: 0 }, to: answerEnd, tone: "quiet", label: "" },
        { row: "sam", from: fail, to: answerEnd, tone: "quiet", label: "" },
      ],
      moments: [
        { id: "fail", time: fail, text: "The check on the checkout page fails." },
        { id: "ring", time: { step: 0 }, text: "An incident opens. Priya's phone rings." },
        { id: "ack", time: { step: 0, fraction: 0.5 }, text: "Priya acknowledges. The ringing stops and Sam sleeps on." },
        { id: "pass", time: { after: "ack", plus: 9 }, text: "The check passes. The incident stays open for a person to resolve." },
        { id: "resolved", time: { after: "pass", plus: 0 }, text: "Priya resolves the incident." },
      ],
    },
    {
      id: "sleeps",
      label: "Priya sleeps through it",
      rows: [
        { id: "check", label: "The check" },
        { id: "priya", label: "Priya's phone" },
        { id: "sam", label: "Sam's phone" },
      ],
      bars: [
        { row: "check", from: fail, to: { after: "pass", plus: 0 }, tone: "quiet", label: "Failing" },
        { row: "check", from: { after: "pass", plus: 0 }, to: sleepEnd, tone: "quiet", label: "Passing" },
        { row: "priya", from: { step: 0 }, to: { step: 1 }, tone: "alert", label: "Rings" },
        { row: "priya", from: { step: 1 }, to: sleepEnd, tone: "quiet", label: "" },
        { row: "sam", from: fail, to: { step: 1 }, tone: "quiet", label: "" },
        { row: "sam", from: { step: 1 }, to: { after: "ack", plus: 0 }, tone: "alert", label: "Rings" },
        { row: "sam", from: { after: "ack", plus: 0 }, to: sleepEnd, tone: "quiet", label: "" },
      ],
      moments: [
        { id: "fail", time: fail, text: "The check on the checkout page fails." },
        { id: "ringPriya", time: { step: 0 }, text: "An incident opens. Priya's phone rings." },
        { id: "ringSam", time: { step: 1 }, text: "No answer. Sam's phone rings." },
        { id: "ack", time: { after: "ringSam", plus: 2 }, text: "Sam acknowledges. All ringing stops." },
        { id: "pass", time: { after: "ack", plus: 4 }, text: "The check passes. The incident stays open for a person to resolve." },
        { id: "resolve", time: { after: "pass", plus: 8 }, text: "Sam resolves the incident." },
      ],
    },
    {
      id: "nobody",
      label: "Nobody answers",
      rows: [
        { id: "check", label: "The check" },
        { id: "priya", label: "Priya's phone" },
        { id: "sam", label: "Sam's phone" },
        { id: "admins", label: "Project admins" },
      ],
      bars: [
        { row: "check", from: fail, to: adminsEnd, tone: "quiet", label: "Failing" },
        { row: "priya", from: { step: 0 }, to: { step: 1 }, tone: "alert", label: "Rings" },
        { row: "priya", from: { step: 1 }, to: { step: 2 }, tone: "quiet", label: "" },
        { row: "priya", from: { step: 2 }, to: { step: 3 }, tone: "alert", label: "Rings" },
        { row: "priya", from: { step: 3 }, to: adminsEnd, tone: "quiet", label: "" },
        { row: "sam", from: fail, to: { step: 1 }, tone: "quiet", label: "" },
        { row: "sam", from: { step: 1 }, to: { step: 2 }, tone: "alert", label: "Rings" },
        { row: "sam", from: { step: 2 }, to: { step: 3 }, tone: "quiet", label: "" },
        { row: "sam", from: { step: 3 }, to: { step: 4 }, tone: "alert", label: "Rings" },
        { row: "sam", from: { step: 4 }, to: adminsEnd, tone: "quiet", label: "" },
        { row: "admins", from: fail, to: { step: 4 }, tone: "quiet", label: "" },
        { row: "admins", from: { step: 4 }, to: adminsEnd, tone: "alert", label: "Told" },
      ],
      moments: [
        { id: "fail", time: fail, text: "The check on the checkout page fails." },
        { id: "ringPriya", time: { step: 0 }, text: "An incident opens. Priya's phone rings." },
        { id: "ringSam", time: { step: 1 }, text: "No answer. Sam's phone rings." },
        { id: "againPriya", time: { step: 2 }, text: "Still no answer. Priya's phone rings again." },
        { id: "againSam", time: { step: 3 }, text: "Still no answer. Sam's phone rings again." },
        { id: "admins", time: { step: 4 }, text: "Nobody answered. The project admins are told." },
      ],
    },
  ],
  glossary: [
    { term: "Page", definition: "Alert someone until they answer." },
    { term: "Schedule", definition: "Who is on call, and when each shift starts." },
    { term: "Cover", definition: "Someone else takes your shift for a set time." },
    { term: "Escalation policy", definition: "Who is paged first, next and last." },
    { term: "Acknowledge", definition: "Say you have it. Paging stops." },
    { term: "Resolve", definition: "Close the incident after the problem is over." },
    { term: "Severity", definition: "How serious an incident is: SEV1 to SEV4." },
  ],
  link: { label: "Set up on-call", href: "#set-up-on-call" },
};

// shortcut: the landing page says "paged", not "phone rings", while the mobile app is not in the app stores.
// Show onCallExplainer there once people can install it.
const PAGED: [string, string][] = [
  ["Priya's phone rings", "Priya is paged"],
  ["Sam's phone rings", "Sam is paged"],
  ["Priya's phone", "Priya"],
  ["Sam's phone", "Sam"],
  ["The ringing stops and Sam sleeps on.", "Paging stops and Sam sleeps on."],
  ["All ringing stops.", "Paging stops."],
  ["Rings", "Page"],
];

/** The same three stories for the landing page, without the wait control, word list and link. */
export const onCallLandingExplainer: ExplainerContent = {
  startMinute: onCallExplainer.startMinute,
  defaultWait: onCallExplainer.defaultWait,
  defaultScenarioId: onCallExplainer.defaultScenarioId,
  keyLabels: { alert: "Being paged" },
  scenarios: JSON.parse(PAGED.reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(onCallExplainer.scenarios))),
};
