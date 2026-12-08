import { S3Client } from "@aws-sdk/client-s3";

// Below 6 s on purpose: @smithy/node-http-handler 4.x drops a socketTimeout of 6 s or more once the response headers arrive.
// It also caps the wait for the first response byte.
export const S3_SOCKET_IDLE_TIMEOUT_MS = 5_000;

/**
 * S3 client for app requests: endpoint and credentials from the environment, path-style addressing, bounded timeouts.
 * Background listings of large prefixes pass socketIdleTimeoutMs 0 so a slow first byte is bounded by requestTimeout instead.
 */
export function createS3Client(socketIdleTimeoutMs = S3_SOCKET_IDLE_TIMEOUT_MS): S3Client {
  const timeout = Number.parseInt(process.env.S3_OPERATION_TIMEOUT ?? "", 10) || 10_000;
  return new S3Client({
    region: process.env.AWS_REGION || "us-east-1",
    endpoint: process.env.S3_ENDPOINT || "http://localhost:9000",
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID || "minioadmin",
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "minioadmin",
    },
    forcePathStyle: true, // Required for MinIO/RustFS
    // requestTimeout runs until the response headers, so it also covers the upload body: 6x the operation timeout (60 s by default) lets a 5 MB upload finish on a slow link.
    // Without an idle timeout (streaming reads) it is the only first-byte bound, so it stays at the operation timeout.
    // requestTimeout ends at the response headers and socketTimeout counts only silence, so a slow streamed download that keeps sending bytes is never cut but a stalled one fails.
    requestHandler: { connectionTimeout: timeout, requestTimeout: socketIdleTimeoutMs > 0 ? timeout * 6 : timeout, socketTimeout: socketIdleTimeoutMs, throwOnRequestTimeout: true },
  });
}
