# Email templates

All transactional emails are React Email components in this folder. Every template
renders inside `BaseLayout` (Supercheck wordmark, header, `EmailButton`, `DetailsTable`,
footer, preheader), so changes to the look happen in one place.

House style (the `incident-update` email is the reference): one neutral header (`PALETTE.neutral`, white
text) for every email, never a per-type colour. Severity shows only in the body: a small `StatusBadge` (tones in
`palette.ts`) or a tinted `Callout`. Body text is left-aligned 15px `#4b5563`, buttons are `EmailButton`
(`#111827`), details go in `DetailsTable`. Every email starts with the same header shape: a logo,
then the title. Supercheck emails use the Supercheck lockup (logo tile beside the wordmark, as on the landing page).
Status-page subscriber emails are the customer's brand: they pass `showBrand={false}` and the page's own logo
(`headerLogoUrl`, from the page's Logo setting) when it has one, otherwise only the page name; the "Powered by"
footer stays.

```
app (Next.js)                         worker (NestJS)
  src/emails/*.tsx  --sync script-->    src/emails/{base-layout,monitor-alert,palette}
  src/lib/email-renderer.ts             src/email-template/email-template.service.ts
    render() -> {subject,html,text}       render() locally, basic-HTML fallback on error
    used by auth, billing, status           used by notification.service.ts for
    pages, incident notifier                monitor / job alert emails
```

The worker renders its alert emails itself: no queue, no Redis round trip, no
dependency on the app being up.

## Templates

| Template | Audience | Rendered by |
|---|---|---|
| `password-reset`, `email-verification`, `organization-invitation`, `test-email` | user | app |
| `usage-notification`, `trial-notification` | org owners | app |
| `status-page-verification`, `status-page-welcome` (sent once a subscriber verifies), `incident-notification` | public status-page subscribers | app |
| `incident-update` | team (incident created/assigned/acknowledged/AI finding/resolved/recovered/reopened) | app (`renderIncidentUpdateEmail`) |
| `monitor-alert` (also used for job failure/success/timeout) | alert recipients | worker |

Subjects: account and alert emails are `[Supercheck] <What happened>: <name>` in sentence case
(`alertEmailSubject` keeps acronyms such as SSL); team incident emails are `[SEV2] #15 <title>: <event>`, cut to
about 70 characters (`incidentUpdateSubject`); status-page emails use the page's language and `[STATUS] ...`.
Job and monitor alerts share one field builder in the worker (`buildEmailFields`).

Every email follows the same rules (`transactional-checklist.spec.tsx` checks them):

- a specific preheader, `lang` set, and a plain-text part (`PLAIN_TEXT_RENDER_OPTIONS`);
- one primary `EmailButton` that opens the resource (incident, monitor, run, invitation...), other links as text;
- absolute links built from `emailAppUrl()` (never a relative or `undefined/...` link);
- timestamps with an explicit zone (`formatEmailTime`, or the status page's own zone);
- a `reason` line saying why it was sent, and a manage link where one exists;
- sentence case, no emoji, no exclamation marks, no internal ids;
- on self-hosted installs (`SELF_HOSTED`) the footer has no supercheck.io legal links;
- subscriber emails are never sent without a signed unsubscribe link and `List-Unsubscribe` header.

`monitor-alert` takes `resourceUrl`/`resourceLabel` (the monitor or run, the main button) and an optional
`incidentsUrl` (failure and warning emails link "View incidents" as text); every alert shows a status badge
(recovery: "Resolved").

## Onboarding and trial emails

Supercheck Cloud only (self-hosted installs create no trial). The `trial_lifecycle` job
(`TrialLifecycleStrategy` in `lib/data-lifecycle-service.ts`, every 15 minutes) sends them through
`sendTrialReminders` (`lib/execution/trial-lifecycle.ts`: who and when) and `deliverTrialReminder`
(`lib/execution/trial-reminder-delivery.ts`: button and reply address). The template is `trial-notification.tsx`.

All of them go to verified, unbanned organization owners (org admins when no owner qualifies), once per trial
(a `*_notified_at` column on `execution_entitlements`). All of them stop when the organization pays or has a
deletion pending. Times are measured from the trial start.

| Email | When | Also needs | Button |
|---|---|---|---|
| Welcome (`welcome`) | first 2 days | | `/setup` |
| Playwright tip (`day3Tip`) | day 3 to day 6 | a monitor or test, and no synthetic monitor | synthetic monitor docs |
| Trial ending (`ending`) | last 3 days | | plan page; `/setup` with nothing set up |
| Trial ended (`ended`) | after expiry, once resources are paused, for up to 7 days | | plan page; with nothing set up it asks for a reply |
| Half of browser minutes used (`browserHalf`) | while the trial runs | 50% used, not all | plan page |
| All browser minutes used (`browserFull`) | while the trial runs | allowance used up | plan page |

Ending and ended name what will be, or was, paused and archived, and say something else for an account with
nothing set up (no monitor, status page, test or job).

## Changing a worker-rendered template

1. Edit the file in `app/src/emails/`.
2. Run `node app/scripts/sync-email-templates.mjs` (copies byte for byte to `worker/src/emails/`).
3. `app/src/emails/worker-copy.spec.ts` fails if the copies differ.

To make another template worker-rendered, add it to `FILES` in the sync script and
the drift spec. Templates must not import from `app/src/lib`.

## Adding a template

1. Create `my-template.tsx` using `BaseLayout` and `EmailButton`; give every prop a default so it previews.
2. Export it from `index.ts` and add a `renderMyTemplateEmail` to `lib/email-renderer.ts` returning `{ subject, html, text }`.
3. Add a case to `templates.spec.tsx`.
