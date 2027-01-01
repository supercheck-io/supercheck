# Supercheck for iPhone and Android

A native app for the person who gets the alert: see what is wrong, report or take the incident, check again, tell customers, resolve. Setting up monitors, tests and jobs stays on the web. Built with [Expo](https://docs.expo.dev/) SDK 58 and React Native.

The app signs in to Supercheck Cloud, or to a self-hosted server whose owner turned it on with `MOBILE_APP_ENABLED=true`. It is not in the App Store or Google Play yet.

## Run it

```bash
npm ci
EXPO_PUBLIC_SERVER_URL=http://192.168.1.10:3000 npm run ios      # or: npm run android
```

`EXPO_PUBLIC_SERVER_URL` is the development server to use, by an address the phone can reach. Run it with `npm run dev`; a production build with `SELF_HOSTED=true` also needs `MOBILE_APP_ENABLED=true`. Without the variable the app uses Supercheck Cloud. The app contains native modules, so use a development build as above, not Expo Go. `npm run ios` needs Xcode and `npm run android` needs Android Studio.

`npm run web` opens the screens in a browser for quick layout work. There are no alerts, Face ID or keychain there, and a browser cannot call a server on another origin unless you put both behind one address.

Push alerts need a real phone, and on Android also the Firebase file (see below).

## Checks

```bash
npm run typecheck && npm run lint && npm test
npm run bundle   # what CI builds: the JavaScript for both systems
```

## How it is put together

| Path | What is there |
| --- | --- |
| `src/app/` | Screens. The file path is the route ([Expo Router](https://docs.expo.dev/router/introduction/)) |
| `src/components/` | Shared parts, and the sheets that ask something |
| `src/lib/api.ts` | The only place that calls the server |
| `src/lib/queries.ts` | What each screen loads and changes, and how often it refreshes |
| `src/lib/notifications.ts` | Permission, Android channels, and registering the phone |
| `src/lib/notification-actions.ts` | **Acknowledge** on an iPhone notification. Android has no button: it would work on a locked phone |

- **Sign-in** happens in the system browser on the server's own page, so every sign-in method and two-factor works. The app gets a one-time code, protected with PKCE, and swaps it for a session of its own. The session is kept in the keychain or keystore, never in a backup, and can be ended from the web under **Notifications**, **My phones**.
- **Own server.** **Use your own server** on the sign-in screen asks the address for `/api/config/app` first, and says why when the app cannot sign in there. The address is kept with the session, so each request goes to the server that gave the session. Redirects are refused, and only development builds accept `http://`. The sign-in page adds its own address to its answer (`iss`, RFC 9207), and the app refuses a code from any other server than the one it asked. One server at a time. Links in emails open the app only for the server of the build, and the browser for any other.
- **The server decides.** Screens hide what a role may not do, but every request is checked again on the server.
- **Alerts** are sent by the Supercheck server through [Expo's push service](https://docs.expo.dev/push-notifications/overview/). They carry a short title, a short text and ids, never credentials. A self-hosted server sends without an Expo access token, so turning on push security for the Expo project would stop its alerts.
- **The alarm** (`assets/page_alarm.wav`) can ring for 28 seconds when an urgent incident is escalated to you. Turn on **Break through silent mode** and allow sound and urgent notifications in your phone settings. The tone was made for this app. Android keeps a channel's first sound, so a different sound needs a new channel id.

## Build for the stores

Builds and store uploads are made by the maintainers with [EAS](https://docs.expo.dev/build/introduction/). `eas build --profile preview` makes a build to install on registered phones, `production` one for the stores. Each profile reads its settings from the EAS environment with the same name:

| Variable | Purpose |
| --- | --- |
| `CRITICAL_ALERTS` | `1` once Apple has granted the Critical Alerts entitlement. Without the grant such a build cannot be signed |
| `GOOGLE_SERVICES_JSON` | The Firebase file, as a file variable. Needed for push alerts on Android |
| `EXPO_PUBLIC_SERVER_URL` | A development or staging server instead of Supercheck Cloud |

Signing keys and the Firebase file never belong in this repository.

## Upgrade Expo

Expo decides which React Native packages fit an SDK: run `npx expo install expo@latest --fix`, then the checks above, then try sign-in and an alert on a real iPhone and a real Android phone.
