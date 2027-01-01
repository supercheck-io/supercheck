import { expect, test } from "../../fixtures/roles.fixture";
import { checkpoint } from "../../fixtures/checkpoint.fixture";
import { requireRbacUser } from "../../utils/env";
import { waitForHydration } from "../../utils/hydration";

type SreService = {
  id: string;
  name: string;
  environment: string | null;
  description: string | null;
  status: string;
};

test.describe("AI SRE service catalog @aisre @critical", () => {
  test.beforeAll(() => requireRbacUser("orgOwner"));

  test("creates, edits, opens, and archives a service through the UI", async ({
    orgOwnerPage: page,
  }) => {
    const projectsResponse = await page.request.get("/api/projects");
    expect(projectsResponse.status()).toBe(200);
    const projectsBody = (await projectsResponse.json()) as {
      currentProject: { id: string };
    };
    const originalProjectId = projectsBody.currentProject.id;
    const createProject = await page.request.post("/api/projects", {
      data: { name: `E2E as ${Date.now()}` },
    });
    expect(createProject.status(), await createProject.text()).toBe(201);
    const isolatedProject = (await createProject.json()) as {
      data: { id: string };
    };

    try {
      // Switch inside the try so a failed selection still cleans up the project.
      const switchResponse = await page.request.post("/api/projects/switch", {
        data: { projectId: isolatedProject.data.id },
      });
      expect(switchResponse.status(), await switchResponse.text()).toBe(200);

      const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const name = `E2E Service ${suffix}`;
      const updatedDescription = `Updated service ${suffix}`;

      await page.goto("/services", { waitUntil: "load" });
      await waitForHydration(page);
      await page.getByTestId("add-service-btn").filter({ visible: true }).click();
      const dialog = page.getByRole("dialog", { name: "Add service" });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel("Title *").fill(name);
      await dialog.getByRole("button", { name: /^Advanced/ }).click();
      await dialog.getByLabel("Environment").fill("staging");
      await dialog.getByLabel("Description").fill(`Created service ${suffix}`);
      await checkpoint(page, "add service dialog");
      await dialog.getByTestId("submit-service-btn").click();
      await expect(dialog).toBeHidden();

      const created = await findService(page.request, name);
      expect(created).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          name,
          environment: "staging",
          status: "active",
        }),
      );
      if (!created) throw new Error(`SRE service ${name} was not persisted`);

      const row = page.getByRole("row").filter({ hasText: name });
      await expect(page.getByRole("columnheader")).toHaveText([
        "Title",
        "Environment",
        "Description",
        "Tier",
        "Owner",
        "Repository",
        "Status",
        "Health",
        "Incidents (30d)",
        "",
      ]);
      await expect(row).toBeVisible();
      await row
        .getByRole("button", { name: `Open actions for ${name}` })
        .click();
      await page.getByRole("menuitem", { name: "Edit service" }).click();
      const editDialog = page.getByRole("dialog", { name: "Edit service" });
      await editDialog.getByLabel("Description").fill(updatedDescription);
      await editDialog.getByTestId("submit-service-btn").click();
      await expect
        .poll(async () => findService(page.request, name))
        .toEqual(
          expect.objectContaining({
            id: created.id,
            description: updatedDescription,
          }),
        );

      await row
        .getByRole("button", { name: `Open actions for ${name}` })
        .click();
      await page.getByRole("menuitem", { name: "View details" }).click();
      await expect(page).toHaveURL(new RegExp(`/services/${created.id}$`));
      await expect(page.getByRole("heading", { name })).toBeVisible();

      await page.goto("/services", { waitUntil: "load" });
      await waitForHydration(page);
      const persistedRow = page.getByRole("row").filter({ hasText: name });
      await expect(persistedRow).toBeVisible();
      // The root hydration flag can precede the table's boundary; retry a click that landed early.
      await expect(async () => {
        if (!(await page.getByRole("menu").isVisible())) {
          await persistedRow.getByRole("button", { name: `Open actions for ${name}` }).click();
        }
        await expect(page.getByRole("menu")).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 15_000 });
      await page.getByRole("menuitem", { name: "Archive service" }).click();
      const archiveDialog = page.getByRole("alertdialog", {
        name: "Archive service?",
      });
      await archiveDialog
        .getByRole("button", { name: "Archive service" })
        .click();
      await expect
        .poll(async () => findService(page.request, name))
        .toEqual(
          expect.objectContaining({ id: created.id, status: "deprecated" }),
        );
    } finally {
      const restore = await page.request.post("/api/projects/switch", {
        data: { projectId: originalProjectId },
      });
      expect(restore.status(), await restore.text()).toBe(200);
      const remove = await page.request.delete(
        `/api/projects/${isolatedProject.data.id}`,
      );
      expect([200, 404]).toContain(remove.status());
    }
  });
});

test.describe("AI SRE investigation surfaces @aisre @critical", () => {
  test("sends a Copilot prompt and renders the saved response", async ({
    projectAdminPage: page,
  }) => {
    const prompt = `Give a read-only service health checklist ${Date.now()}`;
    await page.goto("/copilot", { waitUntil: "load" });
    await page.getByRole("button", { name: "New chat", exact: true }).click();

    const composer = page.getByPlaceholder(
      "Describe a symptom or paste evidence...",
    );
    await expect(composer).toBeEnabled({ timeout: 30_000 });
    await expect(
      page.getByRole("switch", { name: "Live sources" }),
    ).toBeChecked();
    const chatResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes("/api/sre/chat/assistant-ui"),
    );
    await composer.fill(prompt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const response = await chatResponse;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({
      incidentId: null,
      useLiveConnectorTools: true,
    });

    const userMessage = page
      .getByLabel("User message")
      .filter({ hasText: prompt });
    await expect(userMessage).toBeVisible();
    const assistantMessage = page
      .locator('[aria-label="Copilot message"]:not(textarea)')
      .last();
    await expect(assistantMessage).toBeVisible({ timeout: 60_000 });
    await checkpoint(page, "copilot answer");
    await expect(assistantMessage).not.toBeEmpty();
    // The console only adds the session to its in-memory history once the
    // thread finishes and resolves the conversation. New chat unmounts the
    // thread, so wait for that handoff (Archive only renders once the
    // conversation id exists) before leaving the chat.
    await expect(
      page.getByRole("button", { name: "Archive chat", exact: true }),
    ).toBeVisible({ timeout: 60_000 });

    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page.getByLabel("User message")).toHaveCount(0);
    await page.getByRole("button", { name: "History", exact: true }).click();
    const savedSession = page
      .getByRole("dialog", { name: "Chat history" })
      .getByRole("button")
      .filter({ hasText: prompt });
    await expect(savedSession).toBeVisible();
    await savedSession.click();
    await expect(
      page.getByLabel("User message").filter({ hasText: prompt }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Archive chat", exact: true })
      .click();
    await page
      .getByRole("alertdialog", { name: "Archive chat?" })
      .getByRole("button", { name: "Archive", exact: true })
      .click();
    await expect(
      page.getByText("Copilot session archived", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "History", exact: true }).click();
    await expect(savedSession).toHaveCount(0);
  });

  test("stops an in-flight Copilot stream and restores the composer @negative", async ({
    projectAdminPage: page,
  }) => {
    let releaseChatRequest!: () => void;
    const chatRequestStarted = new Promise<void>((resolveStarted) => {
      void page.route("**/api/sre/chat/assistant-ui", async (route) => {
        resolveStarted();
        await new Promise<void>((resolveRelease) => {
          releaseChatRequest = resolveRelease;
        });
        await route.abort("aborted").catch(() => undefined);
      });
    });
    const prompt = `List the next read-only diagnostic checks ${Date.now()}`;
    await page.goto("/copilot", { waitUntil: "load" });
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    const composer = page.getByPlaceholder(
      "Describe a symptom or paste evidence...",
    );
    await expect(composer).toBeEnabled({ timeout: 30_000 });
    await composer.fill(prompt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await chatRequestStarted;

    const stop = page.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeVisible({ timeout: 15_000 });
    await stop.click();
    releaseChatRequest();
    await expect(stop).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Send", exact: true }),
    ).toBeEnabled();
    await expect(
      page.getByLabel("User message").filter({ hasText: prompt }),
    ).toHaveCount(0);
  });

  test("prefills a focused starter without sending and keeps input bounded", async ({
    projectAdminPage: page,
  }) => {
    await page.goto("/copilot", { waitUntil: "load" });
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    const composer = page.getByPlaceholder(
      "Describe a symptom or paste evidence...",
    );
    await expect(composer).toBeEnabled({ timeout: 30_000 });
    await expect(composer).toHaveAttribute("maxlength", "4000");
    await page
      .getByRole("button", { name: "Triage a service issue", exact: true })
      .click();
    await expect(composer).toHaveValue(
      "Help me triage this service issue: ",
    );
    await expect(page.getByLabel("User message")).toHaveCount(0);
    await expect(page.getByText("Asks before changes", { exact: true })).toBeVisible();
  });

  for (const query of [
    "incident=invalid",
    "incident=",
    "incident=invalid&incident=invalid",
  ]) {
    test(`rejects an invalid incident context (${query}) @negative`, async ({ page }) => {
      await page.goto(`/copilot?${query}`);
      // Next.js can return HTTP 200 when notFound() follows streamed headers.
      await expect(
        page.getByRole("heading", { name: "Page not found", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByPlaceholder("Describe a symptom or paste evidence..."),
      ).toHaveCount(0);
    });
  }

  test("uses the dedicated Copilot screen on mobile without an AI popup", async ({
    projectAdminPage: page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/tests", { waitUntil: "load" });
    await expect(
      page.getByRole("button", { name: "Open Copilot", exact: true }),
    ).toHaveCount(0);
    await page.goto("/copilot", { waitUntil: "load" });
    await expect(
      page.getByRole("heading", { name: "Copilot", exact: true }),
    ).toBeVisible();
    const history = page.getByRole("button", { name: "History", exact: true });
    await expect(history).toHaveAttribute("aria-expanded", "false");
    await history.click();
    await expect(
      page.getByRole("dialog", { name: "Chat history" }),
    ).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });
});

test.describe("AI SRE connector catalog @aisre @connectors @critical", () => {
  test.beforeAll(() => requireRbacUser("orgOwner"));

  test("offers every live-search connector and no removed types", async ({
    orgOwnerPage: page,
  }) => {
    await page.goto("/org-admin?tab=integrations");
    await expect(
      page.getByRole("tab", { name: "Integrations", exact: true }),
    ).toHaveAttribute("data-state", "active");
    await page
      .getByRole("button", { name: "Add integration", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "Add integration" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Integration type").click();

    const implemented = [
      "GitHub",
      "GitLab",
      "Kubernetes",
      "Prometheus",
      "Grafana",
      "Sentry",
      "Datadog",
      "Loki",
      "Elasticsearch / OpenSearch",
      "Grafana Tempo",
      "AWS CloudWatch",
      "PagerDuty",
      "Splunk",
      "New Relic",
      "Jaeger",
      "Google Cloud Monitoring",
      "Azure Monitor",
      "Jira",
      "Confluence",
      "Notion",
      "MCP",
    ];
    for (const connector of implemented) {
      await expect(
        page.getByRole("option", { name: connector, exact: true }),
      ).toBeVisible();
    }
    for (const unsupported of [
      "AppDynamics",
      "PostgreSQL",
      "Redis",
      "OpenTelemetry",
      "Slack",
      "Microsoft Teams",
    ]) {
      await expect(
        page.getByRole("option", { name: unsupported, exact: true }),
      ).toHaveCount(0);
    }
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
});

async function findService(
  request: import("@playwright/test").APIRequestContext,
  name: string,
): Promise<SreService | undefined> {
  const response = await request.get("/api/sre/services");
  expect(response.status()).toBe(200);
  const body = (await response.json()) as {
    success: boolean;
    services: SreService[];
  };
  expect(body.success).toBe(true);
  return body.services.find((service) => service.name === name);
}
