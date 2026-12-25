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
| `setup-nudge` (setup reminder and setup question) | owners of a trial with nothing set up | app |
| `status-page-verification`, `status-page-welcome` (sent once a subscriber verifies), `incident-notification` | public status-page subscribers | app |
| `incident-update` | team (incident created/assigned/acknowledged/AI finding/resolved/recovered/reopened) | app (`renderIncidentUpdateEmail`) |
| `monitor-alert` (also used for job failure/success/timeout) | alert recipients | worker |

Subjects: account and alert emails are `[Supercheck] <What happened>: <name>` in sentence case
(`alertEmailSubject` keeps acronyms such as SSL); team incident emails are `[SEV2] #15 <title>: <event>`, cut to
about 70 characters (`incidentUpdateSubject`); status-page emails use the page's language and `[STATUS] ...`.
Job and monitor alerts share one field builder in the worker (`buildEmailFields`).

Every email follows the same rules (`transactional-checklist.spec.tsx` checks them):

- a specific preheader, `lang` set, and a plain-text part (`PLAIN_TEXT_RENDER_OPTIONS`);
- one primary `EmailButton` that opens the resource (incident, monitor, run, invitation...), other links as text
  (the setup question has none: it asks for a reply);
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
| Trial ended (`ended`) | after expiry, once resources are paused | | plan page; with nothing set up it asks for a reply |
| Half of browser minutes used (`browserHalf`) | while the trial runs | 50% used, not all | plan page |
| All browser minutes used (`browserFull`) | while the trial runs | allowance used up | plan page |

Ending and ended name what will be, or was, paused and archived, and say something else for an account with
nothing set up (no monitor, status page, test or job).

### Setup reminders

Off unless `LIFECYCLE_NUDGES_START_AT` is set on the app (an ISO date-time with a zone, such as
`2030-01-01T00:00:00Z`; anything else logs one warning and stays off). Only trials started after it qualify, and
self-hosted installs never send them. `sendSetupNudges` (`lib/execution/lifecycle-emails.ts`) runs in the same job,
after the trial emails, so `TRIAL_LIFECYCLE_ENABLED=false` stops them too. The template is `setup-nudge.tsx`.

| Email | When | Also needs | Button |
|---|---|---|---|
| Setup reminder (`setupNudge`) | 48 to 96 hours | | `/setup` |
| Setup question (`setupQuestion`), signed by the founder, replies go to support | day 7 to day 10 | the reminder was sent 3 days or more before | none |

**Who.** Every verified organization owner of a running trial with no monitor, status page, test or job in any
project, or in any other organization they belong to (deleted monitors and jobs do not count). **Never:** an organization that pays or has paid or is being deleted; a banned or unverified
user; a platform administrator; anyone who opted out. There is no separate list of test accounts, but addresses on
a blocked domain (`SMTP_BLOCKED_RECIPIENT_DOMAINS`) are recorded as skipped. A missed window is not made up.

**Limits.** At most one of each per person. A setup reminder is not sent within a day of another setup or trial
email to the same person, and the tip is not sent within a day of a setup reminder; welcome, ending, ended and
browser-minute emails are not held back. Each run sends at most 50 of each kind.

**Send record** (`lifecycle_emails`). A row is claimed, after re-checking the account, before the email goes out.
`sent` and `skipped` are final. `failed` (the message certainly did not go out) is tried again, three times at
most, inside the window. A row left at `claimed` (the process died, or the connection dropped mid-send) is never
sent again. When the mail server itself fails, the run stops there and the next one carries on, without using up a
try. Each run logs counts by kind and outcome, without addresses (`[SETUP_NUDGES]`).

**Opt-out** (`email_opt_outs`). Every setup email has a signed link to `/email/unsubscribe/<token>` and one-click
`List-Unsubscribe` headers (`/api/email/unsubscribe/<token>`); opening the page changes nothing. It stops the setup
emails and the Playwright tip. Replies to these emails go to support. Trial ending, trial ended and browser-minute emails still go out. While setup
reminders are on, the tip carries the same link and is held for a day after a setup reminder.

**Before turning them on**

1. A postal address in the setup email footer (none is set yet).
2. The email provider has confirmed that setup reminders are allowed on the transactional account.
3. SPF, DKIM and DMARC pass for app email.
4. A decision for the UK and EU: whether a notice at signup is enough there, or new accounts need a way to opt out
   at signup.
5. `SECRET_ENCRYPTION_KEY` and SMTP are set (without them nothing is sent).
6. The app release with the notice on the sign-in page (`login-form.tsx`) and the privacy policy that describes these
   emails are live. Set the start date after both, so that everyone who gets a reminder has seen the notice.

To stop at any time, unset `LIFECYCLE_NUDGES_START_AT`.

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
