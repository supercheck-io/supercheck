import catalog from "./plan-catalog.json";

type TrialLimits = typeof catalog.trial.limits;
type TrialValues = TrialLimits & typeof catalog.trial.retention & { durationDays: number; freeMonitors: number; freeInterval: number };

/** The numbers trial copy may mention, taken from the plan catalog so the text can never disagree with the limits. */
export function trialValues(source: typeof catalog.trial = catalog.trial): TrialValues {
  return {
    ...source.limits,
    ...source.retention,
    durationDays: source.durationDays,
    freeMonitors: catalog.free.limits.maxMonitors,
    freeInterval: catalog.free.limits.minCheckIntervalMinutes,
  };
}

/** Replaces every `{name}` in the text; an unknown name is an error, never a silent blank. */
export function fillTrialText(text: string, values: TrialValues = trialValues()): string {
  return text.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = (values as Record<string, unknown>)[name];
    if (value === undefined) throw new Error(`Unknown trial copy placeholder: {${name}}`);
    return typeof value === "number" ? value.toLocaleString("en-US") : String(value);
  });
}

/** The trial questions and answers shown on the pricing pages (app and docs). */
export function trialFaqs(): Array<{ question: string; answer: string }> {
  return catalog.trial.faqs.map((faq) => ({ question: faq.question, answer: fillTrialText(faq.answer) }));
}

/** Short list for the trial card. */
export function trialHighlights(values: TrialValues = trialValues()): string[] {
  return [
    `${values.maxMonitors} monitors, checked at most every ${values.minCheckIntervalMinutes} minutes`,
    `${values.maxStatusPages} status pages with up to ${values.maxStatusPageSubscribers} subscribers each`,
    `${values.playwrightMinutes.toLocaleString("en-US")} browser minutes for Playwright tests and synthetic monitors`,
    `k6 load tests of up to ${values.k6MaxVus} virtual users per run (${values.k6VuMinutes} virtual-user minutes in total)`,
    `${values.sreInvestigations} AI SRE investigations, ${values.triageRuns} AI triage runs and ${values.aiCredits} AI credits (AI SRE chat and evidence briefs are on paid plans)`,
    `${values.maxTeamMembers} team members and ${values.maxProjects} projects`,
  ];
}

/** What an ended trial means for the account, shown on the plan picker and the Subscription page. */
export function trialEndedText(values: TrialValues = trialValues()): string {
  return `${freePlanText()} Check details are kept for ${values.dataRetentionDays} days, and outage records for longer.`;
}

/** What the Free plan runs, and what happens to the rest. Shown wherever an account without a plan is explained. */
export function freePlanText(limits: typeof catalog.free.limits = catalog.free.limits): string {
  return `You are on the Free plan: up to ${limits.maxMonitors} uptime monitors, checked every ${limits.minCheckIntervalMinutes} minutes from one location, and ${limits.maxStatusPages} status page. Anything over that is paused, not deleted. Choose a plan and it is restored.`;
}
