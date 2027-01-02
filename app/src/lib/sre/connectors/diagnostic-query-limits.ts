/** The most the agent gets from one search, whatever the query or its integration asks for. */
export const DIAGNOSTIC_QUERY_LIMITS = { maxRows: 10, maxBytes: 256_000, maxSeconds: 15 } as const;

/** The most a saved query may ask for, and the budget of the built-in recipes. Integrations stop a run after 10 s, so more would promise time no run gets. */
export const DIAGNOSTIC_RECIPE_LIMITS = { ...DIAGNOSTIC_QUERY_LIMITS, maxSeconds: 10 } as const;
