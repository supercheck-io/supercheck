import * as WebBrowser from "expo-web-browser";

import { getSession, serverOf } from "@/lib/session";

/** Opens a page of the web app over the app. The page asks for a sign-in itself; no sign-in is passed in the address. */
export const openWebPage = (path: string) => WebBrowser.openBrowserAsync(`${serverOf(getSession())}${path}`);
