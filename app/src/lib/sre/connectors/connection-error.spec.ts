import { describeConnectionError } from "./connection-error";

const withCause = (code: string) =>
  Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code }) });

describe("describeConnectionError", () => {
  it.each([
    ["ECONNREFUSED", "Connection refused"],
    ["ETIMEDOUT", "timed out"],
    ["ENOTFOUND", "Could not resolve"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed"],
    ["CERT_HAS_EXPIRED", "expired"],
  ])("maps a fetch failure caused by %s", (code, text) => {
    const message = describeConnectionError(withCause(code), "failed");
    expect(message).toContain(text);
    expect(message).toContain(code);
  });

  it("hides raw OpenSSL text behind a short TLS message", () => {
    const raw = "write EPROTO 40ED:error:0A000438:SSL routines:ssl3_read_bytes:tlsv1 alert internal error:../deps/openssl/ssl/record/rec_layer_s3.c:918:SSL alert number 80";
    const message = describeConnectionError(Object.assign(new Error(raw), { code: "EPROTO" }), "failed");
    expect(message).toContain("TLS handshake failed");
    expect(message).not.toMatch(/openssl|rec_layer/i);
    const ssl = describeConnectionError(withCause("ERR_SSL_WRONG_VERSION_NUMBER"), "failed");
    expect(ssl).toBe("TLS handshake failed (ERR_SSL_WRONG_VERSION_NUMBER)");
  });

  it("keeps ordinary messages and names timeouts", () => {
    expect(describeConnectionError(new Error("credentials rejected with HTTP 401"), "failed")).toBe("credentials rejected with HTTP 401");
    expect(describeConnectionError(Object.assign(new Error("aborted"), { name: "TimeoutError" }), "failed")).toContain("timed out");
    expect(describeConnectionError("weird", "failed")).toBe("failed");
  });
});
