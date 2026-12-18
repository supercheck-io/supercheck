/** What the agent actually gets from a saved diagnostic query; saving a larger budget would promise more than a run delivers. */
export const DIAGNOSTIC_QUERY_LIMITS = { maxRows: 10, maxBytes: 256_000, maxSeconds: 15 } as const;

/** Budget of the built-in recipes: the most a saved query may ask for, with the default 10 s timeout. */
export const DIAGNOSTIC_RECIPE_LIMITS = { ...DIAGNOSTIC_QUERY_LIMITS, maxSeconds: 10 } as const;
