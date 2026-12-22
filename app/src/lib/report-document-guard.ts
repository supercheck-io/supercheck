/**
 * Playwright's HTML report links a text attachment stored inside the report through a `blob:` URL. This
 * script runs before the report's own code and gives those blobs the plain text type, so they open as text.
 */
const BLOB_GUARD =
  "<script>(()=>{const create=URL.createObjectURL.bind(URL);" +
  "URL.createObjectURL=(o)=>create(o instanceof Blob&&!/^(?:image\\/(?:png|jpeg|gif|webp|avif|bmp)|video\\/|audio\\/)/i.test(o.type)" +
  '?new Blob([o],{type:"text/plain;charset=utf-8"}):o)})()</script>';

const HEAD_TAG = "<head>";
// Playwright's report opens its head in the first 100 bytes.
const MAX_PREFIX_BYTES = 4096;

/**
 * Adds the guard right after the report's opening head tag and streams the rest unchanged.
 * `guarded` is false when the start of the document has no head tag; the caller must then sandbox it.
 */
export async function guardReportDocument(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
): Promise<{ guarded: boolean; body: ReadableStream<Uint8Array<ArrayBuffer>> }> {
  const reader = body.getReader();
  let prefix = Buffer.alloc(0);
  let headEnd = -1;
  let ended = false;
  while (headEnd < 0 && !ended && prefix.length < MAX_PREFIX_BYTES) {
    const { done, value } = await reader.read();
    ended = done;
    if (value) prefix = Buffer.concat([prefix, value]);
    const at = prefix.subarray(0, MAX_PREFIX_BYTES).indexOf(HEAD_TAG);
    if (at >= 0) headEnd = at + HEAD_TAG.length;
  }
  const guarded = headEnd >= 0;
  const start = guarded
    ? Buffer.concat([prefix.subarray(0, headEnd), Buffer.from(BLOB_GUARD), prefix.subarray(headEnd)])
    : prefix;

  return {
    guarded,
    body: new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        start(controller) {
          if (start.length > 0) controller.enqueue(new Uint8Array(start));
        },
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel: (reason) => reader.cancel(reason),
      },
      { highWaterMark: 0 },
    ),
  };
}
