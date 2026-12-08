/** @jest-environment node */
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { S3_SOCKET_IDLE_TIMEOUT_MS } from "./s3-client";

const env = { ...process.env };
afterEach(() => { process.env = { ...env }; });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const SIZE = 16 * 1024 * 1024; // well past the socket and stream buffers, so a paused reader backpressures the S3 socket

async function proxy(handler: RequestListener, consume: (body: ReadableStream<Uint8Array>) => Promise<number>) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  process.env.S3_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.S3_OPERATION_TIMEOUT = "1000";
  let fetchFromS3!: typeof import("./s3-proxy").fetchFromS3;
  jest.isolateModules(() => { ({ fetchFromS3 } = jest.requireActual("./s3-proxy")); });
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const res = await fetchFromS3("bucket", "report.zip");
    expect(res.status).toBe(200); // outside the catch below: a non-200 fails the test instead of counting as a stream error
    try {
      return { bytes: await consume(res.body!) };
    } catch (error) {
      return { error: error as Error };
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

it("keeps a large download alive while a slow client backpressures it", async () => {
  const result = await proxy((req, res) => {
    res.writeHead(200, { "content-length": String(SIZE) });
    res.end(Buffer.alloc(SIZE, 1));
  }, async (body) => {
    const reader = body.getReader();
    let bytes = (await reader.read()).value!.byteLength;
    await sleep(S3_SOCKET_IDLE_TIMEOUT_MS + 2000); // the client stops reading for longer than the idle timeout
    for (let r = await reader.read(); !r.done; r = await reader.read()) bytes += r.value.byteLength;
    return bytes;
  });
  expect(result.error).toBeUndefined();
  expect(result.bytes).toBe(SIZE);
}, 30_000);

it("fails a download whose upstream stalls while the client is waiting", async () => {
  const started = Date.now();
  const result = await proxy((req, res) => {
    res.writeHead(200, { "content-length": "100" });
    res.write("x"); // then nothing
  }, async (body) => {
    const reader = body.getReader();
    let bytes = 0;
    for (let r = await reader.read(); !r.done; r = await reader.read()) bytes += r.value.byteLength;
    return bytes;
  });
  expect(result.error).toBeDefined();
  expect(Date.now() - started).toBeLessThan(S3_SOCKET_IDLE_TIMEOUT_MS + 3000);
}, 30_000);
