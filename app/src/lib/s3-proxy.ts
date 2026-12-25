import { GetObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { createS3Client, S3_SOCKET_IDLE_TIMEOUT_MS } from "./s3-client";

// Interface for S3 error objects
interface S3Error extends Error {
  Code?: string;
}

const s3Client = createS3Client();
// Bodies streamed to a client: a slow client backpressures the body and the S3 socket goes quiet for as long as it
// likes, so this client has no socket idle timeout and guardS3Stream times only the waits the client is making.
const streamClient = createS3Client(0);

// Helper function to handle various stream types from S3
async function streamToUint8Array(
  stream:
    | ReadableStream
    | NodeJS.ReadableStream
    | ArrayBuffer
    | ArrayBufferView
    | Blob
    | unknown
): Promise<Uint8Array> {
  if (!stream) {
    throw new Error("Stream is undefined or null");
  }

  // For AWS SDK v3 response bodies (Blob with stream methods)
  const awsStream = stream as {
    transformToByteArray?: () => Promise<Uint8Array>;
  };
  if (awsStream.transformToByteArray) {
    // Use AWS SDK's built-in transformation
    const bytes = await awsStream.transformToByteArray();
    return new Uint8Array(bytes);
  }

  // For Web API ReadableStream
  if (stream && typeof (stream as ReadableStream).getReader === "function") {
    const reader = (stream as ReadableStream).getReader();
    const chunks: Uint8Array[] = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }

    // Calculate total length
    const totalLength = chunks.reduce(
      (sum, chunk) => sum + chunk.byteLength,
      0
    );

    // Merge chunks into a single Uint8Array
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return result;
  }

  // For Node.js-like streams that have a .on() method
  if (stream && typeof (stream as NodeJS.ReadableStream).on === "function") {
    return new Promise<Uint8Array>((resolve, reject) => {
      const chunks: Uint8Array[] = [];

      (stream as NodeJS.ReadableStream).on(
        "data",
        (chunk: Uint8Array | ArrayBuffer) => {
          // Convert anything to Uint8Array
          const typedChunk =
            chunk instanceof Uint8Array
              ? chunk
              : new Uint8Array(
                  chunk instanceof ArrayBuffer
                    ? chunk
                    : new Uint8Array(chunk).buffer
                );
          chunks.push(typedChunk);
        }
      );

      (stream as NodeJS.ReadableStream).on("end", () => {
        // Calculate total size
        const totalSize = chunks.reduce(
          (sum, chunk) => sum + chunk.byteLength,
          0
        );

        // Create a new array and copy all chunks into it
        const result = new Uint8Array(totalSize);
        let offset = 0;
        for (const chunk of chunks) {
          result.set(chunk, offset);
          offset += chunk.byteLength;
        }

        resolve(result);
      });

      (stream as NodeJS.ReadableStream).on("error", reject);
    });
  }

  // If the stream is already an ArrayBuffer
  if (stream instanceof ArrayBuffer) {
    return new Uint8Array(stream);
  }

  // If the stream is an ArrayBuffer view (like Uint8Array)
  if (ArrayBuffer.isView(stream)) {
    return new Uint8Array(stream.buffer);
  }

  throw new Error("Unsupported stream type");
}

/**
 * Pass an S3 body to a client, failing it when S3 sends nothing for S3_SOCKET_IDLE_TIMEOUT_MS while the client waits.
 * Failures after the response has started cannot reach a route's catch, so they are logged here.
 */
export function guardS3Stream(source: ReadableStream, label: string): ReadableStream {
  const reader = source.getReader();
  return new ReadableStream({
    // pull runs only when the client wants more, so time spent backpressured never counts as a stall.
    async pull(controller) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const { done, value } = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`S3 sent no data for ${S3_SOCKET_IDLE_TIMEOUT_MS} ms`)), S3_SOCKET_IDLE_TIMEOUT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        console.error("[S3 PROXY] Stream error while reading:", label, error);
        reader.cancel(error).catch(() => undefined); // closes the S3 socket
        controller.error(error);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 }); // no read-ahead: pull, and its stall timer, run only when the client asks for data
}

/**
 * Fetch an object from S3/MinIO and return it as a NextResponse
 * @param bucket - S3 bucket name
 * @param key - S3 object key
 * @param options - Additional options
 * @returns NextResponse with the object content
 */
export async function fetchFromS3(
  bucket: string,
  key: string,
  options: {
    contentType?: string;
    cacheControl?: string;
    contentDisposition?: string;
    range?: string;
  } = {}
): Promise<Response> {
  try {
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      Range: options.range,
    });

    const s3Response = await streamClient.send(command);

    if (!s3Response.Body) {
      throw new Error("Empty response from S3");
    }

    // Stream the body through instead of buffering the whole object in memory.
    const streamable = s3Response.Body as { transformToWebStream?: () => ReadableStream };
    const body =
      typeof streamable.transformToWebStream === "function"
        ? guardS3Stream(streamable.transformToWebStream(), `${bucket}/${key}`)
        : new Blob([(await streamToUint8Array(s3Response.Body)) as BlobPart]);

    const headers: Record<string, string> = {
      "Content-Type":
        options.contentType ||
        s3Response.ContentType ||
        "application/octet-stream",
      "Cache-Control": options.cacheControl || "private, no-store", // public caching must be an explicit opt-in
      "Accept-Ranges": "bytes",
    };

    if (s3Response.ContentRange) {
      headers["Content-Range"] = s3Response.ContentRange;
    }

    if (s3Response.ContentLength) {
      headers["Content-Length"] = s3Response.ContentLength.toString();
    }

    if (s3Response.ETag) {
      headers["ETag"] = s3Response.ETag;
    }

    if (s3Response.LastModified) {
      headers["Last-Modified"] = s3Response.LastModified.toUTCString();
    }

    if (options.contentDisposition) {
      headers["Content-Disposition"] = options.contentDisposition;
    }

    return new Response(body, {
      status: s3Response.ContentRange ? 206 : 200,
      headers,
    });
  } catch (error: unknown) {
    console.error("[S3 PROXY] Error fetching:", `${bucket}/${key}`, error);

    // Handle specific S3 errors
    if (error instanceof Error) {
      const s3Error = error as S3Error;
      if (error.name === "NoSuchKey" || s3Error.Code === "NoSuchKey") {
        return new Response(JSON.stringify({ error: "Object not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (error.name === "InvalidRange" || s3Error.Code === "InvalidRange") {
        return new Response(JSON.stringify({ error: "Range not satisfiable" }), {
          status: 416,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (error.name === "AccessDenied" || s3Error.Code === "AccessDenied") {
        return new Response(JSON.stringify({ error: "Access denied" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

/**
 * Check if an object exists in S3/MinIO
 * @param bucket - S3 bucket name
 * @param key - S3 object key
 * @returns True if object exists
 */
export async function checkObjectExists(
  bucket: string,
  key: string
): Promise<boolean> {
  try {
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
    });

    const response = await s3Client.send(command);
    return !!response.Body;
  } catch (error: unknown) {
    if (error instanceof Error) {
      const s3Error = error as S3Error;
      if (error.name === "NoSuchKey" || s3Error.Code === "NoSuchKey") {
        return false;
      }
    }
    throw error;
  }
}

/**
 * Get the S3 client instance
 * @returns S3Client instance
 */
export function getS3Client(): S3Client {
  return s3Client;
}

/** The client for a GetObject whose body is streamed to a client through guardS3Stream. */
export function getS3StreamingClient(): S3Client {
  return streamClient;
}

// A test script decides how large its run's files are, and one process serves every organization.
const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024;

/**
 * Fetch an object from S3/MinIO and return its content as a string
 * @param bucket - S3 bucket name
 * @param key - S3 object key
 * @param range - HTTP byte range of at most 5 MB, when only a part of the file is needed
 * @returns The file content as a string, or null if the file doesn't exist, is larger than 5 MB or an error occurs
 */
export async function getS3FileContent(
  bucket: string,
  key: string,
  range?: string
): Promise<string | null> {
  try {
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      Range: range ?? `bytes=0-${MAX_TEXT_FILE_BYTES}`,
    });

    const response = await s3Client.send(command);

    if (!response.Body) {
      return null;
    }

    if ((response.ContentLength ?? 0) > MAX_TEXT_FILE_BYTES) {
      console.warn("[S3 Proxy] File too large to read:", `${bucket}/${key}`, response.ContentLength);
      (response.Body as { destroy?: () => void }).destroy?.();
      return null;
    }

    const buffer = await streamToUint8Array(response.Body);
    if (buffer.length > MAX_TEXT_FILE_BYTES) return null;
    return new TextDecoder().decode(buffer);
  } catch (error) {
    // Log error but return null for graceful degradation
    console.error("[S3 Proxy] Error fetching:", `${bucket}/${key}`, error);
    return null;
  }
}

/**
 * Parse an S3 URL and extract bucket and key
 * Supports formats: s3://bucket/key, bucket/key
 * @param s3Url - The S3 URL to parse
 * @returns Object with bucket and key, or null if URL is invalid
 */
export function parseS3Url(s3Url: string): { bucket: string; key: string } | null {
  if (!s3Url) return null;
  
  try {
    let bucket: string;
    let key: string;
    
    if (s3Url.startsWith("s3://")) {
      const urlParts = s3Url.replace("s3://", "").split("/");
      bucket = urlParts[0];
      key = urlParts.slice(1).join("/");
    } else if (s3Url.includes("/")) {
      // Format: bucket/key - split on first "/"
      const firstSlashIndex = s3Url.indexOf("/");
      bucket = s3Url.slice(0, firstSlashIndex);
      key = s3Url.slice(firstSlashIndex + 1);
    } else {
      return null;
    }
    
    if (!bucket || !key) return null;
    
    return { bucket, key };
  } catch {
    return null;
  }
}

/**
 * Fetch content from an S3 URL (combines parseS3Url and getS3FileContent)
 * @param s3Url - The S3 URL (s3://bucket/key or bucket/key format)
 * @returns The file content as a string, or null if the file doesn't exist or an error occurs
 */
export async function getS3FileContentFromUrl(s3Url: string): Promise<string | null> {
  const parsed = parseS3Url(s3Url);
  if (!parsed) return null;
  
  return getS3FileContent(parsed.bucket, parsed.key);
}
