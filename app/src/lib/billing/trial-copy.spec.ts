import catalog from "./plan-catalog.json";
import { fillTrialText, trialFaqs, trialHighlights, trialValues } from "./trial-copy";

describe("trial copy", () => {
  it("fills every placeholder in the catalog FAQs from the catalog limits", () => {
    const faqs = trialFaqs();
    expect(faqs).toHaveLength(catalog.trial.faqs.length);
    for (const faq of faqs) expect(`${faq.question} ${faq.answer}`).not.toMatch(/[{}]/);
    const first = faqs[0].answer;
    const { limits, durationDays } = catalog.trial;
    expect(first).toContain(`${durationDays}-day free trial`);
    expect(first).toContain("Eligible new Cloud accounts get one");
    expect(first).not.toContain("Every new Cloud organization");
    expect(first).toContain(`${limits.playwrightMinutes.toLocaleString("en-US")} browser minutes`);
    expect(first).toContain(`${limits.k6VuMinutes} virtual-user minutes`);
    expect(first).toContain(`${limits.k6MaxVus} virtual users per run`);
  });

  it("refuses a placeholder that does not exist instead of printing a blank", () => {
    expect(() => fillTrialText("up to {nonsense} things")).toThrow("{nonsense}");
  });

  it("lists the same limits in the highlights", () => {
    const text = trialHighlights().join(" | ");
    const v = trialValues();
    for (const needle of [v.maxMonitors, v.maxStatusPages, v.playwrightMinutes, v.k6VuMinutes, v.sreInvestigations, v.triageRuns, v.aiCredits]) {
      expect(text).toContain(needle.toLocaleString("en-US"));
    }
  });

  it("discloses the triage cap and the paid-only AI SRE chat", () => {
    const first = trialFaqs()[0].answer;
    expect(first).toContain(`${catalog.trial.limits.triageRuns} AI triage runs`);
    expect(first).toContain("AI SRE chat and evidence briefs");
  });

  it("keeps the end-of-trial question last, so the subscribe page can drop only the offer questions", () => {
    expect(trialFaqs().at(-1)?.question).toBe("What happens when the free trial ends?");
  });

  it("says what happens at the end of the trial", () => {
    const text = trialFaqs().map((faq) => faq.answer).join(" ");
    const free = catalog.free.limits;
    expect(text).toContain("You move to the Free plan");
    expect(text).toContain(`${free.maxMonitors} oldest uptime monitors keep running, checked every ${free.minCheckIntervalMinutes} minutes from one location`);
    expect(text).toContain("oldest status page stays online on its Supercheck address");
    expect(text).toContain("paused or archived, not deleted");
    expect(text).toContain("Tests, jobs, load tests, browser monitors and AI need a paid plan");
    // History past the trial's raw window is deleted, so the answer must not promise otherwise.
    expect(text).toContain(`last ${catalog.trial.retention.dataRetentionDays} days`);
    expect(text).not.toContain("Nothing is deleted");
  });
});
