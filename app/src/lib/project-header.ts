/** Sent with UI writes so the server can refuse them when the active project is no longer this one. */
export const PROJECT_HEADER = "x-supercheck-project-id";
/** Sent by the web pages that show people: the answer then has their pictures. Without it, as from the phone, it has none. */
export const PICTURES_HEADER = "x-supercheck-pictures";
