import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { createBullBoard } from "@bull-board/api";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { Queue } from "bullmq";
import { NextRequest, NextResponse } from "next/server";
import { promises as fs } from "fs";
import path from "path";
import ejs from "ejs";

import { hideMonitorCredentials } from "@/lib/bull-board/hide-credentials";
import { NextBullBoardAdapter } from "@/lib/bull-board/next-adapter";
import {
  getBullBoardState,
  setBullBoardState,
} from "@/lib/bull-board/state";
import {
  getQueueLocationSignature,
  getCapacityQueues,
  getQueues,
  getRedisConnection,
  invalidateQueueMaps,
  locationCodesSignature,
} from "@/lib/queue";
import { getAllEnabledLocationCodes } from "@/lib/location-registry";
import { getCurrentUser } from "@/lib/session";
import { isSuperAdmin } from "@/lib/rbac/super-admin";
import { getSreAlertTriageQueue } from "@/sre/lib/background-alert-triage-queue";
import { getStatusPageQueue } from "@/lib/status-page-scheduler";
import { DELETION_QUEUE } from "@/lib/deletion/queue";
import { SETUP_SCAN_QUEUE } from "@/lib/setup/scan";
import { getMobilePushQueue, MOBILE_PUSH_QUEUE } from "@/lib/mobile/push-queue";
import { getIncidentRenotifyQueue } from "@/lib/sre/incident-renotify";

import type { NextBullBoardAdapterState } from "@/lib/bull-board/next-adapter";
import { DEFAULT_MAX_JSON_BODY_BYTES, isJsonObject, readCappedJson } from "@/lib/http/read-capped-json";

// Configuration constants
const BULL_BOARD_BASE_PATH = "/api/admin/queues";
const INIT_TIMEOUT_MS = 30000; // 30 second timeout for initialization

class HttpError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
  }
}

/**
 * Initialize Bull Board with proper singleton pattern and timeout handling.
 * Uses a promise-based mutex to prevent race conditions during initialization.
 */
const ensureBullBoard = async (): Promise<NextBullBoardAdapterState> => {
  let signature: string;
  try {
    const enabledCodes = await getAllEnabledLocationCodes();
    signature = locationCodesSignature(enabledCodes);
  } catch (error) {
    console.error("[Bull-Board] Failed to read enabled locations:", error);
    const state = getBullBoardState();
    if (state.bullBoardInitialized && state.cachedState) {
      return state.cachedState;
    }
    throw error;
  }
  const state = getBullBoardState();
  const queuesMatchLocations = getQueueLocationSignature() === signature;

  // Each app replica caches its own board. Rebuild when the enabled location
  // set changed so the dashboard does not alternate between replicas.
  if (
    state.bullBoardInitialized &&
    state.cachedState &&
    state.locationSignature === signature &&
    queuesMatchLocations
  ) {
    return state.cachedState;
  }

  // If initialization is in progress, wait for it
  if (state.initializationPromise) {
    return state.initializationPromise;
  }

  // Start initialization with timeout
  let timeout: ReturnType<typeof setTimeout>;
  const promise = Promise.race([
    initializeBullBoard(),
    new Promise<never>((_, reject) => {
      timeout = setTimeout(
        () => reject(new HttpError(503, "Bull Board initialization timed out")),
        INIT_TIMEOUT_MS
      );
    }),
  ]).finally(() => {
    clearTimeout(timeout);
    if (getBullBoardState().initializationPromise === promise) {
      setBullBoardState({ initializationPromise: null });
    }
  });

  setBullBoardState({ initializationPromise: promise });

  return promise;
};

/**
 * Core initialization logic for Bull Board.
 * Separated from ensureBullBoard for cleaner error handling.
 */
// A board built before a scheduler starts gets one memoized handle on the same queue name, reused across rebuilds.
const boardOnlyQueues = new Map<string, Queue>();
async function boardOnlyQueue(name: string): Promise<Queue> {
  let queue = boardOnlyQueues.get(name);
  if (!queue) {
    queue = new Queue(name, { connection: await getRedisConnection() });
    queue.on("error", (error) => console.error(`[Bull-Board] ${name} queue error:`, error.message));
    boardOnlyQueues.set(name, queue);
  }
  return queue;
}

const initializeBullBoard = async (): Promise<NextBullBoardAdapterState> => {
  const enabledCodes = await getAllEnabledLocationCodes();
  const signature = locationCodesSignature(enabledCodes);
  if (getQueueLocationSignature() !== signature) {
    await invalidateQueueMaps({ publish: false });
  }

  const {
    playwrightQueues,
    monitorExecutionQueue,
    jobSchedulerQueue,
    monitorSchedulerQueue,
    dataLifecycleCleanupQueue,
    dataLifecycleUrgentQueue,
  } = await getQueues();
  const { k6Queues } = await getCapacityQueues();
  const sreAlertTriageQueue = await getSreAlertTriageQueue();

  const serverAdapter = new NextBullBoardAdapter().setBasePath(BULL_BOARD_BASE_PATH);
  createBullBoard({
    queues: [
      ...Object.entries(playwrightQueues).map(
        ([region, queue]) =>
          new BullMQAdapter(queue, {
            displayName: `Playwright Execution (${region})`,
            readOnlyMode: true, // Clean/empty/remove would desync capacity counters
          })
      ),
      ...Object.entries(k6Queues).map(
        ([region, queue]) =>
          new BullMQAdapter(queue, {
            displayName: `k6 Execution (${region}${enabledCodes.includes(region) || region === "global" ? "" : "; disabled"})`,
            readOnlyMode: true,
          })
      ),
      ...Object.entries(monitorExecutionQueue).map(
        ([region, queue]) =>
          new BullMQAdapter(queue, {
            displayName: `Monitor Execution (${region})`,
            readOnlyMode: true,
          })
      ),
      new BullMQAdapter(jobSchedulerQueue, {
        displayName: "Playwright Job Scheduler",
      }),
      new BullMQAdapter(monitorSchedulerQueue, {
        displayName: "Monitor Scheduler",
      }),
      new BullMQAdapter(dataLifecycleCleanupQueue, {
        displayName: "Data Lifecycle Cleanup",
      }),
      new BullMQAdapter(dataLifecycleUrgentQueue, {
        displayName: "Data Lifecycle (urgent)",
      }),
      // Incident events: opens/resolves incidents; AI triage runs in the background afterwards.
      new BullMQAdapter(sreAlertTriageQueue, { displayName: "Incident Events" }),
      new BullMQAdapter(getStatusPageQueue() ?? (await boardOnlyQueue("status-page-jobs")), {
        displayName: "Status Page Jobs",
      }),
      new BullMQAdapter(getIncidentRenotifyQueue() ?? (await boardOnlyQueue("sre-incident-renotify")), {
        displayName: "Incident Sweep",
      }),
      new BullMQAdapter(getMobilePushQueue() ?? (await boardOnlyQueue(MOBILE_PUSH_QUEUE)), { displayName: "Mobile Alerts" }),
      new BullMQAdapter(await boardOnlyQueue(DELETION_QUEUE), { displayName: "Deletion Purge" }),
      new BullMQAdapter(await boardOnlyQueue(SETUP_SCAN_QUEUE), { displayName: "Setup Scan" }),
    ],
    serverAdapter,
    options: {
      uiConfig: {
        boardTitle: "Bull Dashboard",
      },
    },
  });

  const result = serverAdapter.getState();
  setBullBoardState({
    cachedState: result,
    bullBoardInitialized: true,
    locationSignature: getQueueLocationSignature(),
  });

  return result;
};

const createNotFoundResponse = () =>
  NextResponse.json({ error: "Not found" }, { status: 404 });

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml; charset=utf-8",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
} as const;

const DEFAULT_MIME_TYPE = "application/octet-stream";

const getMimeType = (filePath: string): string => {
  const extension = path.extname(filePath).toLowerCase();
  return MIME_TYPES[extension] ?? DEFAULT_MIME_TYPE;
};

const toBodyInit = (value: string | Uint8Array): BodyInit => {
  if (typeof value === "string") {
    return value;
  }

  return value.buffer.slice(
    value.byteOffset,
    value.byteOffset + value.byteLength
  ) as ArrayBuffer;
};

const safeJoin = (basePath: string, relativePath: string): string => {
  const normalizedRelative = relativePath.replace(/^[\\/]+/, "");
  const root = path.resolve(basePath);
  const fullPath = path.resolve(root, normalizedRelative);
  const relative = path.relative(root, fullPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new HttpError(404, "File not found");
  }

  return fullPath;
};

const serveStaticAsset = async (
  requestPath: string,
  method: string,
  state: NextBullBoardAdapterState
): Promise<NextResponse | null> => {
  const { staticRoute, staticPath } = state;
  if (method !== "GET" && method !== "HEAD") {
    return null;
  }

  const normalizedRoute =
    staticRoute === "/" ? "/" : `${staticRoute.replace(/\/+$/, "")}/`;

  if (
    requestPath !== staticRoute &&
    requestPath !== `${staticRoute}/` &&
    !requestPath.startsWith(normalizedRoute)
  ) {
    return null;
  }

  const relativePath =
    requestPath.length > staticRoute.length
      ? requestPath.slice(normalizedRoute.length)
      : "";

  try {
    const filePath = safeJoin(staticPath, relativePath || "index.html");
    const file = await fs.readFile(filePath);
    const mimeType = getMimeType(filePath);
    const contentHashed = /\.[a-f0-9]{8,}\.(js|css)$/.test(path.basename(filePath));

    const headers = new Headers({
      "Content-Type": mimeType,
      "Cache-Control": contentHashed
        ? "private, max-age=31536000, immutable"
        : "private, max-age=0, must-revalidate",
    });

    if (method === "HEAD") {
      headers.set("Content-Length", file.length.toString());
      return new NextResponse(null, { status: 200, headers });
    }

    return new NextResponse(file, { status: 200, headers });
  } catch (error) {
    console.error("[Bull-Board] Static asset error:", error);
    return createNotFoundResponse();
  }
};

const renderEntryRoute = async (
  requestPath: string,
  method: string,
  state: NextBullBoardAdapterState
): Promise<NextResponse | null> => {
  const { entryRoute, uiConfig, basePath, viewsPath } = state;
  if (method !== entryRoute.method) {
    return null;
  }

  for (const matcher of entryRoute.matchers) {
    const match = matcher.match(requestPath);
    if (!match) {
      continue;
    }

    const { name, params } = entryRoute.handler({
      basePath,
      uiConfig,
    });

    const templatePath = path.join(viewsPath, name);
    const html = await ejs.renderFile(templatePath, params, { async: true });

    return new NextResponse(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  return null;
};

const parseRequestBody = async (
  request: NextRequest
): Promise<Record<string, unknown>> => {
  if (request.method === "GET" || request.method === "HEAD") {
    return {};
  }

  const contentType = request.headers.get("content-type") || "";

  if (contentType.includes("application/json")) {
    const read = await readCappedJson(request, DEFAULT_MAX_JSON_BODY_BYTES);
    if (read.tooLarge) throw new HttpError(413, "Request body too large");
    if (read.data === undefined) return {};
    if (read.invalid) throw new HttpError(400, "Invalid JSON payload");
    if (!isJsonObject(read.data)) throw new HttpError(400, "Invalid JSON payload: the body must be a JSON object");
    return read.data;
  }

  if (contentType.includes("application/x-www-form-urlencoded")) {
    const formData = await request.formData().catch(() => {
      throw new HttpError(400, "Invalid form data");
    });
    const body: Record<string, string> = {};
    for (const [key, value] of formData.entries()) {
      if (typeof value === "string") {
        body[key] = value;
      }
    }
    return body;
  }

  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData().catch(() => {
      throw new HttpError(400, "Invalid form data");
    });
    const body: Record<string, unknown> = {};
    for (const [key, value] of formData.entries()) {
      body[key] = value;
    }
    return body;
  }

  const text = await request.text();
  return text ? { raw: text } : {};
};

const handleApiRoute = async (
  requestPath: string,
  method: string,
  state: NextBullBoardAdapterState,
  request: NextRequest
): Promise<NextResponse | null> => {
  // Job data is shown without credentials, so data sent back from the dashboard would overwrite the real values.
  if ((method === "PATCH" && requestPath.endsWith("/update-data")) || (method === "POST" && requestPath.endsWith("/add"))) {
    return NextResponse.json({ error: "Job data cannot be edited here", message: "Change the monitor or job instead." }, { status: 403 });
  }
  const query = Object.fromEntries(new URL(request.url).searchParams.entries());
  const headers = Object.fromEntries(
    Array.from(request.headers.entries()).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ])
  );

  for (const route of state.apiRoutes) {
    if (!route.methods.has(method)) {
      continue;
    }

    for (const matcher of route.matchers) {
      const match = matcher.match(requestPath);
      if (!match) {
        continue;
      }

      let body: Record<string, unknown> = {};
      try {
        body = await parseRequestBody(request);
      } catch (error) {
        const handled = state.errorHandler(
          error instanceof Error ? error : new HttpError(400, "Bad Request")
        );

        const status = handled.status ?? 400;
        const responseBody = handled.body ?? { error: "Bad Request" };
        return NextResponse.json(responseBody, { status });
      }

      try {
        const result = await route.handler({
          queues: state.queues,
          uiConfig: state.uiConfig,
          query,
          params: match.params,
          body,
          headers,
        });

        const status = result?.status ?? 200;
        const responseBody = result?.body;

        // The board sends an empty object with a 204, which must have no body.
        if (responseBody === undefined || responseBody === null || status === 204) {
          return new NextResponse(null, { status });
        }

        if (typeof responseBody === "string") {
          return new NextResponse(responseBody, {
            status,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
            },
          });
        }

        if (responseBody instanceof Uint8Array) {
          return new NextResponse(toBodyInit(responseBody), {
            status,
            headers: {
              "Content-Type": "application/octet-stream",
            },
          });
        }

        return NextResponse.json(hideMonitorCredentials(responseBody), { status });
      } catch (error) {
        console.error("[Bull-Board] API route error:", error);
        const handled = state.errorHandler(
          error instanceof Error
            ? error
            : new Error("Bull Board handler failed")
        );

        const status = handled.status ?? 500;
        const responseBody = handled.body ?? { error: "Internal Server Error" };
        return NextResponse.json(responseBody, { status });
      }
    }
  }

  return null;
};

async function handleRequest(
  request: NextRequest,
  { params }: { params: Promise<{ path?: string[] }> }
) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    // The stored role plus the Cloud two-factor rule, read fresh, like every other admin check.
    if (!(await isSuperAdmin(user.id))) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    // Queue actions (retry, clean, pause) are cookie-session writes.
    if (request.method !== "GET" && request.method !== "HEAD") {
      const originError = requireSessionSameOrigin(request);
      if (originError) return originError;
    }
  } catch (error) {
    console.error("[Bull-Board] Auth error:", error);
    return NextResponse.json(
      { error: "Authentication failed" },
      { status: 500 }
    );
  }

  let state: NextBullBoardAdapterState;
  try {
    state = await ensureBullBoard();
  } catch (error) {
    console.error("[Bull-Board] Initialization error:", error);
    return NextResponse.json(
      { error: "Failed to initialize Bull Board" },
      { status: 500 }
    );
  }

  const resolvedParams = await params;
  const pathSegments = resolvedParams.path || [];
  const requestPath =
    pathSegments.length > 0 ? `/${pathSegments.join("/")}` : "/";
  const method = request.method.toUpperCase();

  const staticResponse = await serveStaticAsset(requestPath, method, state);
  if (staticResponse) {
    return staticResponse;
  }

  const viewResponse = await renderEntryRoute(requestPath, method, state);
  if (viewResponse) {
    return viewResponse;
  }

  const apiResponse = await handleApiRoute(requestPath, method, state, request);
  if (apiResponse) {
    return apiResponse;
  }

  return createNotFoundResponse();
}

export const GET = handleRequest;
export const POST = handleRequest;
export const PUT = handleRequest;
export const DELETE = handleRequest;
export const PATCH = handleRequest;
