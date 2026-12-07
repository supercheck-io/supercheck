/** Dates on marketing pages read as "7 December 2026", in UTC so builds are stable. */
export const formatDate = (date: Date) =>
  date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
