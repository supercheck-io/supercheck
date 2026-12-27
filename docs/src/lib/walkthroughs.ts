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

export const projectSetupWalkthrough: WalkthroughContent = {
  actors: [you, app, { id: "site", label: "Your website" }],
  stories: [
    {
      id: "works",
      label: "The site works",
      steps: [
        { from: "you", to: "app", text: "You enter a website address and an alert email." },
        { from: "app", to: "site", text: "The first check starts at once." },
        { from: "app", to: "you", text: "The page shows the result and response time." },
        { from: "app", to: "site", text: "After that, Supercheck checks every 5 minutes." },
        { from: "app", to: "you", text: "You get an email when the site stops working." },
      ],
    },
    {
      id: "fails",
      label: "The check fails",
      steps: [
        { from: "app", to: "site", text: "The first check finds an error page." },
        { from: "app", to: "you", text: "You see: Your site answered with an error." },
        { from: "you", to: "app", text: "Choose Check again, Continue or Change address." },
        { from: "app", to: "site", text: "The website stays watched." },
        { from: "app", to: "you", text: "If the next check fails too, you get an email." },
      ],
    },
  ],
};

export const heartbeatWalkthrough: WalkthroughContent = {
  actors: [{ id: "job", label: "Your job" }, app, you],
  stories: [
    {
      id: "arrives",
      label: "Ping arrives",
      steps: [
        { from: "job", text: "Your job runs on its own schedule." },
        { from: "job", to: "app", text: "When it finishes, it calls the secret ping URL." },
        { from: "app", to: "you", text: "The monitor shows Up." },
      ],
    },
    {
      id: "missed",
      label: "Ping is missed",
      steps: [
        { from: "app", text: "The interval passes without a ping. The monitor is Late." },
        { from: "app", text: "The grace period passes too. The monitor goes Down." },
        { from: "app", to: "you", text: "You get a failure alert, and an incident opens." },
        { from: "job", to: "app", text: "The next ping arrives." },
        { from: "app", to: "you", text: "You get a recovery alert." },
      ],
    },
  ],
};

export const automateWalkthrough: WalkthroughContent = single("From a test to scheduled results", [you, app], [
  { from: "you", to: "app", text: "Write a test in the Playground, with AI help." },
  { from: "you", to: "app", text: "Run it, review the result and save it." },
  { from: "you", to: "app", text: "Add the test to a job." },
  { from: "you", to: "app", text: "Configure alerts for the job." },
  { from: "app", text: "The job runs on its schedule or from CI/CD." },
  { from: "app", to: "you", text: "You review the results, screenshots, traces and logs." },
]);

export const apiTestWalkthrough: WalkthroughContent = single("Check an API", [you, app, { id: "api", label: "Your API" }], [
  { from: "you", to: "app", text: "Go to Create → Test → API Test and write it." },
  { from: "you", to: "app", text: "Select Run." },
  { from: "app", to: "api", text: "The test sends HTTP or GraphQL requests." },
  { from: "api", to: "app", text: "Your checks compare the status, headers and body." },
  { from: "you", to: "app", text: "When it passes, select Save." },
]);

export const browserTestWalkthrough: WalkthroughContent = single("Check a user flow", [you, app, { id: "site", label: "Your site" }], [
  { from: "you", to: "app", text: "Write the flow, or record it with the Recorder." },
  { from: "you", to: "app", text: "Select Run." },
  { from: "app", to: "site", text: "A browser opens pages, fills forms and clicks." },
  { from: "site", to: "app", text: "The test checks what appears on the page." },
  { from: "you", to: "app", text: "When it passes, select Save." },
]);

export const databaseTestWalkthrough: WalkthroughContent = single("Check a database", [you, app, { id: "db", label: "Your database" }], [
  { from: "you", to: "app", text: "Store the password as a secret." },
  { from: "you", to: "app", text: "Write your query and add assertions." },
  { from: "you", to: "app", text: "Select Run." },
  { from: "app", to: "db", text: "The test connects to your publicly reachable database." },
  { from: "db", to: "app", text: "The rows are checked against your assertions." },
  { from: "you", to: "app", text: "When it passes, select Save." },
]);

export const customTestWalkthrough: WalkthroughContent = single("Check a multi-step workflow", [you, app, { id: "services", label: "Your services" }], [
  { from: "you", to: "app", text: "Go to Create → Test → Custom Test." },
  { from: "you", to: "app", text: "Write a TypeScript or JavaScript script, then select Run." },
  { from: "app", to: "services", text: "It runs your steps, such as create, read and delete." },
  { from: "services", to: "app", text: "Your assertions check each answer." },
  { from: "you", to: "app", text: "Debug it until it passes, then save it." },
]);

export const performanceTestWalkthrough: WalkthroughContent = single("Load test your application", [you, app, { id: "target", label: "Your app" }], [
  { from: "you", to: "app", text: "Write a k6 script with virtual users and duration." },
  { from: "you", to: "app", text: "Select Run." },
  { from: "app", to: "target", text: "Virtual users send load to your application." },
  { from: "app", to: "you", text: "You watch the logs live." },
  { from: "app", to: "you", text: "The report shows response time, errors and throughput." },
]);

export const agentTestWalkthrough: WalkthroughContent = single("Test your AI agent", [you, app, { id: "agent", label: "Your agent" }], [
  { from: "you", to: "app", text: "Open Create → Test → Agent Test and pick a template." },
  { from: "you", to: "app", text: "Select Run." },
  { from: "app", to: "agent", text: "The same prompt is sent several times." },
  { from: "agent", to: "app", text: "Your checks decide whether each reply passes." },
  { from: "app", to: "you", text: "Agent results show the pass rate and failures." },
]);

export const requirementsWalkthrough: WalkthroughContent = single("From a requirement to its coverage", [you, app], [
  { from: "you", to: "app", text: "Choose Create requirement, or upload a document." },
  { from: "you", to: "app", text: "Link the tests that verify it." },
  { from: "you", to: "app", text: "Add those tests to a job and run it." },
  { from: "app", text: "Coverage updates when the job completes." },
  { from: "app", to: "you", text: "You see Covered, Failing or Missing." },
]);

export const runsWalkthrough: WalkthroughContent = single("Find out why a run failed", [you, app], [
  { from: "app", text: "A test or job runs and records its results." },
  { from: "you", to: "app", text: "Open Check → Runs and select the run." },
  { from: "app", to: "you", text: "You get logs, screenshots, videos and a step-by-step trace." },
  { from: "you", to: "app", text: "On a job run, select AI Analyze." },
  { from: "app", to: "you", text: "You get a report with failure analysis and recommendations." },
]);

export const variablesWalkthrough: WalkthroughContent = single("Use a secret in a test", [you, app, { id: "test", label: "Your test" }], [
  { from: "you", to: "app", text: "Open Variables and select Add variable." },
  { from: "you", to: "app", text: "Choose the Secret type, then enter a name and value." },
  { from: "you", to: "test", text: "Read it in your script with getSecret()." },
  { from: "app", to: "test", text: "At run time, the test gets the value." },
  { from: "app", to: "you", text: "Execution output masks it. Screenshots and traces do not." },
]);

export const scheduledJobWalkthrough: WalkthroughContent = single("A scheduled job", [you, app, team], [
  { from: "you", to: "app", text: "Select Create job and pick your tests." },
  { from: "you", to: "app", text: "Set a schedule in UTC and your alerts." },
  { from: "app", text: "On schedule, Supercheck runs the tests." },
  { from: "app", to: "team", text: "A failed run sends the alert you turned on." },
  { from: "you", to: "app", text: "Open the report to see what failed." },
]);

export const commandCenterWalkthrough: WalkthroughContent = single("Something needs you", [you, app, team], [
  { from: "you", to: "app", text: "Open the Command Center, your project's home page." },
  { from: "app", to: "you", text: "The top line shows the most important thing first." },
  { from: "you", to: "app", text: "Select Acknowledge on an open incident." },
  { from: "app", to: "team", text: "Your team sees you have it, and paging stops." },
  { from: "app", to: "you", text: "The page refreshes every 30 seconds while open." },
]);

export const rolesWalkthrough: WalkthroughContent = {
  actors: [{ id: "member", label: "You" }, app],
  stories: [
    {
      id: "editor",
      label: "Project Editor",
      steps: [
        { from: "member", to: "app", text: "You open a project assigned to you." },
        { from: "member", to: "app", text: "You create, edit and run tests there." },
        { from: "app", to: "member", text: "Deleting them needs Project Admin or above." },
      ],
    },
    {
      id: "viewer",
      label: "Project Viewer",
      steps: [
        { from: "member", to: "app", text: "You open any project." },
        { from: "app", to: "member", text: "You can view tests, runs and monitors." },
        { from: "app", to: "member", text: "Creating or running needs Project Editor or above." },
      ],
    },
  ],
};

export const twoFactorWalkthrough: WalkthroughContent = {
  actors: [you, app, { id: "phone", label: "Authenticator" }],
  stories: [
    {
      id: "setup",
      label: "Turn it on",
      steps: [
        { from: "you", to: "app", text: "Open Account → Security and select Set up two-factor authentication." },
        { from: "you", to: "phone", text: "Scan the QR code with your authenticator app." },
        { from: "you", to: "app", text: "Type the 6-digit code and select Turn on." },
        { from: "app", to: "you", text: "You get 10 backup codes. Store them safely." },
      ],
    },
    {
      id: "signin",
      label: "Sign in",
      steps: [
        { from: "you", to: "app", text: "Sign in with your password, GitHub or Google." },
        { from: "app", to: "you", text: "Supercheck asks for a code." },
        { from: "phone", to: "you", text: "Your app shows a 6-digit code." },
        { from: "you", to: "app", text: "Enter it, or use a backup code." },
      ],
    },
  ],
};

export const subscriptionWalkthrough: WalkthroughContent = single("Choose a plan and watch usage", [{ id: "owner", label: "Organization owner" }, app], [
  { from: "owner", to: "app", text: "Open Settings → Organization → Subscription." },
  { from: "owner", to: "app", text: "Select Choose a plan and complete checkout." },
  { from: "app", text: "Your projects share the plan's allowances." },
  { from: "app", to: "owner", text: "Subscription shows your usage and estimated bill." },
  { from: "owner", to: "app", text: "Set your cap under Overage cap and alerts." },
  { from: "app", to: "owner", text: "Alert emails tell you when usage nears the cap." },
]);

export const selfHostedWalkthrough: WalkthroughContent = single("From install to first sign-in", [you, { id: "server", label: "Your server" }, app], [
  { from: "you", to: "server", text: "Download the installer." },
  { from: "you", to: "server", text: "Run it with sudo." },
  { from: "server", text: "It installs every service and checks their health." },
  { from: "server", to: "you", text: "It prints the URL to open." },
  { from: "you", to: "app", text: "Open the URL and create your account." },
  { from: "you", to: "server", text: "On a public server, turn off open sign-up." },
]);

export const superAdminWalkthrough: WalkthroughContent = {
  actors: [{ id: "admin", label: "Administrator" }, app, { id: "user", label: "User" }],
  stories: [
    {
      id: "enable",
      label: "Enable",
      steps: [
        { from: "user", to: "app", text: "The person signs up first." },
        { from: "admin", to: "app", text: "Run the bootstrap script with their email." },
        { from: "app", to: "user", text: "They are signed out." },
        { from: "user", to: "app", text: "They sign in again as a super admin." },
      ],
    },
    {
      id: "impersonate",
      label: "Help a user",
      steps: [
        { from: "admin", to: "app", text: "Open Super Admin → Users and select Impersonate." },
        { from: "app", to: "admin", text: "You see the platform as that user does." },
        { from: "app", text: "The session is logged for audit." },
        { from: "admin", to: "app", text: "Select Stop to return to your admin session." },
      ],
    },
  ],
};

export const recorderWalkthrough: WalkthroughContent = single("From clicks to a saved test", [you, { id: "recorder", label: "Recorder" }, { id: "playground", label: "Playground" }], [
  { from: "you", to: "playground", text: "In a browser test, select Start Recording." },
  { from: "you", to: "recorder", text: "Click the recorder icon and use your site." },
  { from: "recorder", to: "you", text: "You see the Playwright code as you go." },
  { from: "recorder", to: "playground", text: "Select Save to send the code to the Playground." },
  { from: "you", to: "playground", text: "In the Playground, select Save to keep the test." },
]);

export const cliWalkthrough: WalkthroughContent = single("From install to your first commands", [you, { id: "cli", label: "CLI" }, app], [
  { from: "you", to: "cli", text: "Install it, then run supercheck login." },
  { from: "you", to: "app", text: "Approve the code in your browser." },
  { from: "you", to: "cli", text: "Run a command, such as supercheck monitor list." },
  { from: "cli", to: "app", text: "The CLI asks Supercheck for your project." },
  { from: "app", to: "cli", text: "You see the answer in your terminal." },
]);

export const ciCdWalkthrough: WalkthroughContent = {
  actors: [{ id: "ci", label: "Your pipeline" }, app],
  stories: [
    {
      id: "passes",
      label: "Run passes",
      steps: [
        { from: "ci", to: "app", text: "The pipeline runs job trigger with --wait." },
        { from: "app", text: "Supercheck runs the job." },
        { from: "app", to: "ci", text: "The run passes and the command exits 0." },
        { from: "ci", text: "Your pipeline continues." },
      ],
    },
    {
      id: "fails",
      label: "Run fails",
      steps: [
        { from: "ci", to: "app", text: "The pipeline runs job trigger with --wait." },
        { from: "app", text: "Supercheck runs the job." },
        { from: "app", to: "ci", text: "The run fails and the command exits 1." },
        { from: "ci", text: "The step fails and the deployment is blocked." },
      ],
    },
  ],
};

export const afterShipWalkthrough: WalkthroughContent = {
  actors: [you, { id: "agent", label: "Coding agent" }, app],
  stories: [
    {
      id: "passes",
      label: "Checks pass",
      steps: [
        { from: "you", to: "agent", text: "You give your agent the prompt and name a job." },
        { from: "agent", to: "app", text: "After each deploy, it runs that job and waits." },
        { from: "app", to: "agent", text: "The run passes." },
        { from: "agent", to: "you", text: "It reports the run URL and continues." },
      ],
    },
    {
      id: "fails",
      label: "A check fails",
      steps: [
        { from: "agent", to: "app", text: "After a deploy, it runs the job and waits." },
        { from: "app", to: "agent", text: "The run fails." },
        { from: "agent", to: "app", text: "It stops and fetches the run details." },
        { from: "agent", to: "you", text: "It tells you which test failed, without retrying." },
      ],
    },
  ],
};

export const agentQuickstartWalkthrough: WalkthroughContent = single("From a repository to a verified run", [you, { id: "agent", label: "Coding agent" }, app], [
  { from: "you", to: "agent", text: "You give your agent the prompt." },
  { from: "agent", text: "It writes tests and runs them locally until they pass." },
  { from: "you", to: "app", text: "You approve the sign-in in your browser." },
  { from: "agent", to: "you", text: "It shows the deploy plan and waits for you." },
  { from: "agent", to: "app", text: "After you confirm, it deploys and verifies." },
  { from: "agent", to: "you", text: "It names the repository secret you add for CI." },
]);
