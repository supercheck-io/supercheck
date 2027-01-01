---
name: supercheck-mobile
description: Work on the Supercheck iPhone and Android app (mobile/, Expo and React Native) or the server parts only it uses, such as phone sign-in, app/api/mobile routes, push alerts to phones, Critical Alerts, quiet hours, or the My phones tab under Notifications.
---

# Supercheck mobile app

Read `mobile/README.md` first: it says what is where and how to run it. Check the Expo documentation for the installed SDK before using an Expo API; they change with every SDK.

## Scope

`isMobileAppEnabled()` guards sign-in and the push queue. It is always on for Supercheck Cloud and `next dev`. A self-hosted server has it off until its owner sets `MOBILE_APP_ENABLED=true`, because alert text then passes through Expo, Apple and Google. Turned off again, `requireMobileDevice()` signs each phone out at its next call. Never hand `EXPO_ACCESS_TOKEN` to self-hosted users: it is the Expo project's, and push security on that project would stop their alerts.

Before it signs in to a person's own server, the app reads `hosting` and `mobileApp.enabled` from `GET /api/config/app`. Installed apps depend on both names.

The app is for the person who gets the alert. It reads, and it offers the few actions someone needs away from a desk: report an incident, acknowledge, assign, start an AI investigation, check now, post to a status page, resolve, pause, run again, cancel, hand over or take over a shift, pass on a page. Creating and editing monitors, tests, jobs, on-call schedules and settings stays on the web, and so do billing and administration.

## Server side

| Path | Responsibility |
| --- | --- |
| `app/src/app/api/mobile/` | Routes made for the app: sign-in, Home, incident, run, phones, recent alerts |
| `app/src/lib/mobile/` | Their logic, and the push queue, delivery and receipts |
| `app/src/db/schema/mobile.ts` | Phones and their alert settings |

- Installed apps live for years. Only add to a response, never rename or remove a field, and keep accepting what older versions send.
- Prefer the existing public routes for actions, so the app gets the same permission checks, limits and audit entries as the web.
- A phone belongs to one person. Who gets a push is decided at delivery time from current membership and project access, not when the alert was queued.
- A push is seen on a lock screen and passes through Expo, Apple and Google. Send a short title, text and ids; never secrets, response bodies or customer data.
- Queueing a push must never fail or delay the incident or alert that caused it. `push-queue.ts` stays free of heavy imports for that reason.
- Android hides a push whose channel the installed app does not have. Before the server uses a new `channelId`, make sure the versions people have installed create it.
- On-call pages are the one push that ignores quiet hours, muted projects and severity (event `paged`, Android channel `page`). `app/src/lib/on-call/engine.ts` owns when they ring (`on_call_deliveries.ring_at`, about once a minute while the step lasts); `push-page.ts` sends them, with one `mobile_deliveries` row per phone. While on-call pages an incident, everyone else gets a normal alert. The app reads `GET /api/mobile/on-call` for the person's shifts over all projects and uses the `/api/on-call/*` routes for the rest.
- Local runs must not reach the real push service. Stub `fetch` or leave no registered phones.

## App side

- `src/lib/api.ts` is the only place that calls the server. A 401 signs out; a lost connection never does.
- The server's address belongs to the session (`serverOf` in `src/lib/session.ts`). Never combine the session with another address: `api(..., { server })` leaves the session out. `readCode` in `src/lib/sign-in.ts` refuses a sign-in code of another server (`iss`); without that, a hostile server could pass a sign-in on to Supercheck Cloud and take the session.
- Say "all clear" only when data was loaded and says so. Offline and failed states show what is known and how old it is.
- An action that failed must say so. This matters most for **Acknowledge** on a notification, where nobody is looking at the app.
- Import each icon from its own file through `src/components/icons.ts`.
- Text scales with the system setting, up to `MAX_TEXT_SCALE`, and touch targets are at least `TOUCH` (44 points on iOS, 48 on Android). Check 320 px width, a tablet, light and dark.

## Checks

```bash
cd mobile && npm run typecheck && npm run lint && npm test && npm run bundle
```

These run in Node. Push alerts, Critical Alerts, Face ID, notification buttons and the keychain need a real iPhone and a real Android phone: say so when they were not tried.
