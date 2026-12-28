import { Redirect } from "expo-router";

/** A link this version does not know opens the app instead of an error. */
export default function NotFoundScreen() {
  return <Redirect href="/" />;
}
