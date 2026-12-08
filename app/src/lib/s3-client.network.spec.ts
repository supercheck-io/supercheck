/** @jest-environment node */
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { createS3Client, S3_SOCKET_IDLE_TIMEOUT_MS } from "./s3-client";

const env = { ...process.env };
afterEach(() => { process.env = { ...env }; });

async function download(handler: RequestListener, socketIdleTimeoutMs?: number) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  process.env.S3_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.S3_OPERATION_TIMEOUT = "500"; // requestTimeout is 6x: 3 s
  process.env.AWS_MAX_ATTEMPTS = "3"; // the timing assertions assume the SDK default
  const client = createS3Client(socketIdleTimeoutMs);
  const started = Date.now();
  try {
    const res = await client.send(new GetObjectCommand({ Bucket: "bucket", Key: "key" }));
    return { body: await res.Body!.transformToString(), ms: Date.now() - started };
  } catch (error) {
    return { error: error as Error, ms: Date.now() - started };
  } finally {
    client.destroy();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

it("fails a download that stalls after the headers", async () => {
  const result = await download((req, res) => {
    res.writeHead(200, { "content-length": "100" });
    res.write("x"); // then nothing
  });
  expect(result.error).toBeDefined();
  expect(result.ms).toBeGreaterThanOrEqual(S3_SOCKET_IDLE_TIMEOUT_MS - 100);
  expect(result.ms).toBeLessThan(S3_SOCKET_IDLE_TIMEOUT_MS + 2000);
}, 15_000);

it("keeps a slow download that keeps sending bytes, past both timeouts", async () => {
  let path = "";
  const result = await download((req, res) => {
    path = req.url ?? "";
    res.writeHead(200, { "content-length": "4" });
    res.flushHeaders();
    let sent = 0;
    const timer = setInterval(() => {
      res.write("y");
      if (++sent === 4) { clearInterval(timer); res.end(); }
    }, 1500);
  });
  expect(result.error).toBeUndefined();
  expect(result.body).toBe("yyyy");
  expect(result.ms).toBeGreaterThan(S3_SOCKET_IDLE_TIMEOUT_MS); // and well past the 3 s request timeout
  expect(path.startsWith("/bucket/key")).toBe(true); // path-style addressing
}, 15_000);

it("bounds a slow first byte by requestTimeout alone when the idle timeout is off", async () => {
  const result = await download(() => { /* never answers */ }, 0);
  expect(result.error?.name).toBe("TimeoutError");
  expect(result.error?.message).toContain("requestTimeout");
  expect(result.ms).toBeLessThan(14_000); // three 3 s attempts plus retry backoff
}, 20_000);
