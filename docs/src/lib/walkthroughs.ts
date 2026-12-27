/** Someone or something that acts in a story. At most three, so the columns fit a phone. */
export type WalkthroughActor = { id: string; label: string };

/** `from` does it to `to`, or alone without `to`. One short sentence. */
export type WalkthroughStep = { from: string; to?: string; text: string };

export type WalkthroughStory = { id: string; label: string; steps: WalkthroughStep[] };

export type WalkthroughContent = { actors: WalkthroughActor[]; stories: WalkthroughStory[] };

const you: WalkthroughActor = { id: "you", label: "You" };
const app: WalkthroughActor = { id: "app", label: "Supercheck" };
const team: WalkthroughActor = { id: "team", label: "Your team" };

/** One story: its label is only read aloud, because there is nothing to choose. */
const single = (label: string, actors: WalkthroughActor[], steps: WalkthroughStep[]): WalkthroughContent => ({ actors, stories: [{ id: "story", label, steps }] });

export const deploymentsWalkthrough: WalkthroughContent = single("A deploy that is followed by an incident", [{ id: "ci", label: "Your pipeline" }, app, team], [
  { from: "ci", to: "app", text: "Your pipeline deploys, then records it with one command." },
  { from: "app", text: "The deploy appears on the service page." },
  { from: "app", to: "team", text: "Later a check fails and an incident opens." },
  { from: "app", text: "AI SRE lists deploys from the day before as evidence." },
  { from: "team", text: "You see what changed just before the problem." },
]);

export const copilotWalkthrough: WalkthroughContent = {
  actors: [you, { id: "copilot", label: "Copilot" }, { id: "data", label: "Your data" }],
  stories: [
    {
      id: "ask",
      label: "Ask a question",
      steps: [
        { from: "you", to: "copilot", text: "You ask: “Which monitors are down right now?”" },
        { from: "copilot", to: "data", text: "Copilot reads only what your role can view." },
        { from: "copilot", to: "you", text: "You get an answer that says what it looked up." },
      ],
    },
    {
      id: "change",
      label: "Ask for a change",
      steps: [
        { from: "you", to: "copilot", text: "You ask it to acknowledge an incident." },
        { from: "copilot", to: "you", text: "A card shows the change. Nothing has happened yet." },
        { from: "you", to: "copilot", text: "You confirm within 10 minutes, or cancel." },
        { from: "copilot", to: "data", text: "The change runs once and is recorded in the audit log." },
      ],
    },
  ],
};

export const connectorsWalkthrough: WalkthroughContent = {
  actors: [app, { id: "agent", label: "Private Agent" }, { id: "tool", label: "Your tool" }],
  stories: [
    {
      id: "direct",
      label: "Direct",
      steps: [
        { from: "app", text: "An investigation needs evidence, such as logs." },
        { from: "app", to: "tool", text: "Supercheck queries your tool over HTTPS, read-only." },
        { from: "tool", to: "app", text: "The results become evidence that findings can cite." },
      ],
    },
    {
      id: "agent",
      label: "Private Agent",
      steps: [
        { from: "app", text: "An investigation needs evidence from inside your network." },
        { from: "agent", to: "app", text: "Your agent picks up the query. It only connects outward." },
        { from: "agent", to: "tool", text: "It queries your tool inside the network, read-only." },
        { from: "agent", to: "app", text: "It sends back the results as evidence." },
      ],
    },
  ],
};

export const communicateWalkthrough: WalkthroughContent = single("One outage, told to your team and to your users", [app, team, { id: "users", label: "Your users" }], [
  { from: "app", to: "team", text: "A check fails. Your channels get an alert." },
  { from: "team", to: "users", text: "You post an update on the status page." },
  { from: "app", to: "team", text: "The check passes. Your channels get a recovery message." },
  { from: "team", to: "users", text: "You publish that it is resolved." },
]);

export const alertsWalkthrough: WalkthroughContent = {
  actors: [you, app, { id: "channel", label: "Your channel" }],
  stories: [
    {
      id: "setup",
      label: "Set up a channel",
      steps: [
        { from: "you", to: "app", text: "You create a channel, such as Slack or email." },
        { from: "app", to: "channel", text: "Test connection sends a test message." },
        { from: "you", to: "app", text: "You attach the channel to a monitor or job, with its thresholds." },
      ],
    },
    {
      id: "alert",
      label: "Get an alert",
      steps: [
        { from: "app", text: "A check fails often enough to reach its threshold." },
        { from: "app", to: "channel", text: "The channel gets a failure alert, and an incident opens." },
        { from: "you", to: "app", text: "You open the linked monitor, run or incident." },
        { from: "app", to: "channel", text: "When it works again, the channel gets a recovery message." },
      ],
    },
  ],
};

export const organizationWalkthrough: WalkthroughContent = single("Invite someone to your team", [{ id: "admin", label: "Owner or admin" }, app, { id: "member", label: "New member" }], [
  { from: "admin", to: "app", text: "You create a project for a product or team." },
  { from: "admin", to: "app", text: "You invite people and choose their role and projects." },
  { from: "app", to: "member", text: "They get an email. The invitation is open for 7 days." },
  { from: "member", to: "app", text: "They sign up or sign in with that address and accept." },
  { from: "app", to: "admin", text: "You get an email that they joined." },
]);

export const aiSreSetupWalkthrough: WalkthroughContent = single("From setup to the first investigation", [{ id: "admin", label: "Admin" }, app, { id: "tool", label: "Your tools" }], [
  { from: "admin", to: "app", text: "Add your services, such as checkout-service." },
  { from: "admin", to: "app", text: "Link the monitors and jobs that watch each service." },
  { from: "app", to: "tool", text: "Optional: connect tools for logs, metrics or errors, read-only." },
  { from: "app", text: "A linked check fails. An incident opens on the service." },
  { from: "app", to: "admin", text: "An investigation answers with a cause and its evidence." },
]);

export const investigateWalkthrough: WalkthroughContent = single("From an incident to a confirmed recovery", [you, app, { id: "systems", label: "Your systems" }], [
  { from: "you", to: "app", text: "Open an incident, or create one." },
  { from: "you", to: "app", text: "Select Run investigation." },
  { from: "app", to: "you", text: "You get a conclusion, its confidence, ranked causes and cited evidence." },
  { from: "you", to: "app", text: "Mark it Right or Wrong, or run it again with a note." },
  { from: "you", to: "systems", text: "If a fix is needed, you apply it with your own tools." },
  { from: "you", to: "app", text: "Run the tests again and review the new results." },
  { from: "you", to: "app", text: "Resolve the incident and record how you checked the recovery." },
]);

export const statusPageUpdatesWalkthrough: WalkthroughContent = single("Status page updates", [team, { id: "page", label: "Status page" }, { id: "subscriber", label: "Subscriber" }], [
  { from: "subscriber", to: "page", text: "Someone subscribes, and confirms if that is required." },
  { from: "team", to: "page", text: "You create an incident and choose the affected components." },
  { from: "team", to: "page", text: "You select Notify subscribers." },
  { from: "page", to: "subscriber", text: "Subscribers are told about the incident." },
  { from: "team", to: "page", text: "You publish progress and the recovery." },
  { from: "subscriber", to: "page", text: "Anyone can read the whole timeline on the page." },
]);

export const testsWalkthrough: WalkthroughContent = single("Create and reuse a test", [you, app], [
  { from: "you", to: "app", text: "Create a test and write its script." },
  { from: "you", to: "app", text: "Run the test." },
  { from: "app", to: "you", text: "You get the result and its artifacts." },
  { from: "you", to: "app", text: "If it needs changes, edit it and run it again." },
  { from: "you", to: "app", text: "Save it, so jobs and monitors can use it." },
]);

export const jobsWalkthrough: WalkthroughContent = single("Run a job from your pipeline", [you, app, { id: "ci", label: "Your pipeline" }], [
  { from: "you", to: "app", text: "Create a trigger key for the job." },
  { from: "app", to: "you", text: "You get the key and the job ID." },
  { from: "you", to: "ci", text: "Store the keys and a CLI token as secrets." },
  { from: "you", to: "ci", text: "Add the CLI trigger command with --wait." },
  { from: "ci", to: "app", text: "The pipeline starts the job and waits." },
  { from: "app", to: "ci", text: "The finished run comes back." },
  { from: "ci", to: "you", text: "The pipeline passes or fails with it." },
]);

export const playgroundWalkthrough: WalkthroughContent = single("From a script to a saved test", [you, { id: "app", label: "Playground" }], [
  { from: "you", to: "app", text: "Write a script or choose a template." },
  { from: "you", to: "app", text: "Select Run." },
  { from: "app", to: "you", text: "You see the status, the logs and the report." },
  { from: "you", to: "app", text: "If it failed, edit it yourself or review an AI Fix." },
  { from: "you", to: "app", text: "Run it again to check." },
  { from: "you", to: "app", text: "Save the test." },
]);

export const privateAgentWalkthrough: WalkthroughContent = single("Set up a Private Agent", [you, app, { id: "host", label: "Your Docker host" }], [
  { from: "you", to: "app", text: "Register an agent." },
  { from: "app", to: "you", text: "You get its ID and token." },
  { from: "you", to: "host", text: "Fill in .env and start Compose." },
  { from: "you", to: "app", text: "Check that the agent shows as connected." },
  { from: "you", to: "app", text: "Add a connector and select the agent." },
  { from: "app", to: "you", text: "Validate it and test a query." },
  { from: "you", to: "app", text: "Turn on live sources and investigate." },
  { from: "app", to: "you", text: "You get cited findings, and what evidence is missing." },
]);

export const extraWorkerWalkthrough: WalkthroughContent = single("Add a worker server", [{ id: "you", label: "Administrator" }, app, { id: "worker", label: "Worker server" }], [
  { from: "you", to: "app", text: "Add an execution target and enable it." },
  { from: "you", to: "worker", text: "Set the matching WORKER_LOCATION." },
  { from: "you", to: "worker", text: "Set the connections and start Compose." },
  { from: "you", to: "app", text: "Check that the worker is Active." },
  { from: "you", to: "app", text: "Run a k6 test or a monitor check there." },
  { from: "app", to: "you", text: "Check the results." },
]);

export const mcpWalkthrough: WalkthroughContent = single("Connect an AI tool", [{ id: "tool", label: "AI tool" }, app, you], [
  { from: "tool", to: "app", text: "Your AI tool calls /api/mcp without a token." },
  { from: "app", to: "tool", text: "Supercheck answers 401 and says where to sign in." },
  { from: "tool", to: "you", text: "Your browser opens." },
  { from: "you", to: "app", text: "Sign in, pick a project and select Approve." },
  { from: "app", to: "tool", text: "It gets an access token (15 minutes) and a refresh token (30 days)." },
  { from: "tool", to: "app", text: "It calls tools with the token." },
  { from: "app", to: "tool", text: "Results cover that project only, with secrets removed." },
]);

export const cliLoginWalkthrough: WalkthroughContent = single("Sign in from the command line", [{ id: "cli", label: "CLI" }, app, { id: "browser", label: "Browser" }], [
  { from: "cli", to: "app", text: "supercheck login asks for a device code." },
  { from: "app", to: "cli", text: "The CLI gets a URL and a short code." },
  { from: "cli", to: "browser", text: "It opens the URL, or prints it." },
  { from: "browser", to: "app", text: "You sign in, choose a project and approve." },
  { from: "cli", to: "app", text: "The CLI waits for that, or you run login again." },
  { from: "app", to: "cli", text: "It gets a key for that project, valid for 90 days." },
]);
