import nodemailer from "nodemailer";
import { EmailService, smtpSender } from "./email-service";

jest.mock("nodemailer", () => ({
  __esModule: true,
  default: {
    createTransport: jest.fn(),
  },
}));

describe("EmailService", () => {
  const mockedCreateTransport = nodemailer.createTransport as jest.Mock;
  const service = EmailService.getInstance();

  beforeEach(() => {
    jest.clearAllMocks();
    // The singleton caches its pooled transporter; start each test fresh.
    (service as unknown as { transporter?: unknown }).transporter = undefined;
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.SMTP_PORT = "587";
    process.env.SMTP_USER = "user@example.com";
    process.env.SMTP_PASSWORD = "password";
    process.env.SMTP_FROM_EMAIL = "alerts@example.com";
    process.env.SMTP_SECURE = "false";
  });

  afterEach(() => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASSWORD;
    delete process.env.SMTP_FROM_EMAIL;
    delete process.env.SMTP_SECURE;
  });

  it("sends a single email successfully", async () => {
    const mockVerify = jest.fn().mockResolvedValue(true);
    const mockSendMail = jest.fn().mockResolvedValue({ messageId: "msg-123" });

    mockedCreateTransport.mockReturnValue({
      verify: mockVerify,
      sendMail: mockSendMail,
    });

    const result = await service.sendEmail({
      to: "user@test.com",
      subject: "Test",
      text: "Plain text",
      html: "<p>Plain text</p>",
    });

    expect(result).toEqual({
      success: true,
      message: "Email sent successfully via SMTP",
    });
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockSendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: { name: "Supercheck", address: "alerts@example.com" },
        to: "user@test.com",
        subject: "Test",
      }),
    );
  });

  it("sends to all recipients sequentially and records partial failures", async () => {
    const mockSendMail = jest
      .fn()
      .mockResolvedValueOnce({ messageId: "msg-1" })
      .mockRejectedValueOnce(Object.assign(new Error("Recipient rejected"), { code: "EENVELOPE", responseCode: 550 }))
      .mockResolvedValueOnce({ messageId: "msg-3" });

    mockedCreateTransport.mockReturnValue({
      verify: jest.fn().mockResolvedValue(true),
      sendMail: mockSendMail,
    });

    const result = await service.sendEmailToMultiple({
      recipients: ["first@test.com", "bad@test.com", "third@test.com"],
      subject: "Alert",
      text: "Alert body",
      html: "<p>Alert body</p>",
    });

    expect(result).toEqual({
      sentCount: 2,
      failedAddresses: ["bad@test.com"],
      errors: {
        "bad@test.com": "Recipient rejected",
      },
      skippedAddresses: [],
    });
    expect(mockSendMail).toHaveBeenCalledTimes(3);
    expect(mockSendMail).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ to: "first@test.com" }),
    );
    expect(mockSendMail).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ to: "bad@test.com" }),
    );
    expect(mockSendMail).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ to: "third@test.com" }),
    );
  });

  it("never hands undeliverable recipients to SMTP", async () => {
    const mockSendMail = jest.fn().mockResolvedValue({ messageId: "msg-1" });
    mockedCreateTransport.mockReturnValue({
      verify: jest.fn().mockResolvedValue(true),
      sendMail: mockSendMail,
    });

    const single = await service.sendEmail({
      to: "nobody@example.invalid",
      subject: "Hi",
      text: "Hi",
      html: "<p>Hi</p>",
    });
    expect(single).toEqual(expect.objectContaining({ success: true, skipped: true }));

    const multi = await service.sendEmailToMultiple({
      recipients: ["a@example.com", "ok@test.com"],
      subject: "Alert",
      text: "Alert body",
      html: "<p>Alert body</p>",
    });
    expect(multi.sentCount).toBe(1);
    expect(multi.failedAddresses).toEqual([]);
    expect(multi.skippedAddresses).toEqual(["a@example.com"]);
    expect(mockSendMail).toHaveBeenCalledTimes(1);
    expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({ to: "ok@test.com" }));
  });

  it("does not verify() per send and reuses the pooled transporter", async () => {
    const mockVerify = jest.fn();
    mockedCreateTransport.mockReturnValue({ verify: mockVerify, sendMail: jest.fn().mockResolvedValue({}) });
    const message = { recipients: ["a@test.com"], subject: "S", text: "t", html: "<p>t</p>" };

    await service.sendEmailToMultiple(message);
    await service.sendEmailToMultiple(message);

    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockedCreateTransport).toHaveBeenCalledTimes(1);
    expect(mockedCreateTransport).toHaveBeenCalledWith(
      expect.objectContaining({ pool: true, connectionTimeout: 10000, greetingTimeout: 5000 }),
    );
  });

  it("rebuilds the transporter when the SMTP config changes", async () => {
    const close = jest.fn();
    mockedCreateTransport.mockReturnValue({ close, sendMail: jest.fn().mockResolvedValue({}) });
    const message = { recipients: ["a@test.com"], subject: "S", text: "t", html: "<p>t</p>" };

    await service.sendEmailToMultiple(message);
    process.env.SMTP_HOST = "smtp2.example.com";
    await service.sendEmailToMultiple(message);

    expect(mockedCreateTransport).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["read ECONNRESET", { code: "ESOCKET" }, true],
    ["Connection closed unexpectedly", { code: "ECONNECTION" }, true],
    ["Timeout", { code: "ETIMEDOUT" }, true],
    ["connect ETIMEDOUT 192.0.2.1:587", { code: "ESOCKET" }, undefined],
    ["connect EHOSTUNREACH 192.0.2.1:587", { code: "ESOCKET" }, undefined],
    ["Reached maximum number of retries after connection was closed", { code: "ECONNECTION" }, undefined],
    ["Message failed: 451 try later", { code: "EMESSAGE", responseCode: 451 }, undefined],
    ["Message size larger than allowed 1000", { code: "EMESSAGE" }, undefined],
    ["Invalid login", { code: "EAUTH" }, undefined],
    ["self-signed certificate; if the root CA is installed locally, try running Node.js with --use-system-ca", { code: "ESOCKET" }, undefined],
    ["Hostname/IP does not match certificate's altnames: Host: smtp.test. is not in the cert's altnames", { code: "ESOCKET" }, undefined],
    ["C0A1:error:0A00010B:SSL routines:tls_validate_record_header:wrong version number", { code: "ESOCKET" }, undefined],
    ["C0A1:error:0A000410:SSL routines:ssl3_read_bytes:sslv3 alert handshake failure", { code: "ESOCKET" }, undefined],
    ["C0A1:error:0A00042E:SSL routines:ssl3_read_bytes:tlsv1 alert protocol version", { code: "ESOCKET" }, undefined],
    ["C0A1:error:0A000119:SSL routines:tls_get_more_records:decryption failed or bad record mac", { code: "ESOCKET" }, true],
    ["Client network socket disconnected before secure TLS connection was established", { code: "ESOCKET" }, undefined],
  ])("says whether a failed send may have gone out (%s)", async (message, fields, maybeDelivered) => {
    mockedCreateTransport.mockReturnValue({ sendMail: jest.fn().mockRejectedValue(Object.assign(new Error(message), fields)) });
    const result = await service.sendEmailToMultiple({ recipients: ["a@test.com"], subject: "S", text: "T", html: "H" });
    expect(result.failedAddresses).toEqual(["a@test.com"]);
    expect(result.maybeDelivered).toBe(maybeDelivered);
  });

  it("fails the remaining recipients fast after a connection-level error", async () => {
    const mockSendMail = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" }));
    mockedCreateTransport.mockReturnValue({ sendMail: mockSendMail });

    const result = await service.sendEmailToMultiple({
      recipients: ["first@test.com", "second@test.com"],
      subject: "Alert",
      text: "Alert body",
      html: "<p>Alert body</p>",
    });

    expect(mockSendMail).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      sentCount: 0,
      failedAddresses: ["first@test.com", "second@test.com"],
      errors: {
        "first@test.com": "Connection timeout",
        "second@test.com": "Connection timeout",
      },
      skippedAddresses: [],
      serverFailed: true,
    });
  });

  it.each([
    ["a rejected recipient", { responseCode: 550 }, true],
    ["a temporary refusal", { responseCode: 451 }, true],
    ["a failed login", { code: "EAUTH" }, true],
    ["a refused connection", { code: "ESOCKET", message: "connect ECONNREFUSED 127.0.0.1:587" }, true],
    ["a socket timeout mid-send", { code: "ETIMEDOUT", message: "Timeout" }, false],
    ["a reset mid-send", { code: "ESOCKET", message: "read ECONNRESET" }, false],
  ])("says whether %s certainly did not deliver", async (_label, fields, notDelivered) => {
    mockedCreateTransport.mockReturnValue({ sendMail: jest.fn().mockRejectedValue(Object.assign(new Error("failed"), fields)) });
    await expect(service.sendEmail({ to: "user@test.com", subject: "s", text: "t", html: "h" })).resolves.toMatchObject({ success: false, notDelivered });
  });

  it("treats a failed TLS upgrade as the server failing, not the address", async () => {
    mockedCreateTransport.mockReturnValue({ sendMail: jest.fn().mockRejectedValue(Object.assign(new Error("failed"), { code: "ETLS" })) });
    await expect(service.sendEmail({ to: "user@test.com", subject: "s", text: "t", html: "h" })).resolves.toMatchObject({ notDelivered: true, serverFailed: true });
  });

  it("lets one email override the reply address", async () => {
    process.env.SMTP_REPLY_TO = "replies@test.com";
    const sendMail = jest.fn().mockResolvedValue({});
    mockedCreateTransport.mockReturnValue({ sendMail });
    const email = { subject: "s", text: "t", html: "h", replyTo: "hello@test.com" };
    await service.sendEmail({ to: "user@test.com", ...email });
    await service.sendEmailToMultiple({ recipients: ["user@test.com"], ...email });
    expect(sendMail.mock.calls.map(([message]) => message.replyTo)).toEqual(["hello@test.com", "hello@test.com"]);
    delete process.env.SMTP_REPLY_TO;
  });
});

describe("a failed send", () => {
  it("names neither the mail server nor the rejected address", async () => {
    process.env.SMTP_HOST = "smtp.mail-host.com";
    process.env.SMTP_FROM_EMAIL = "alerts@example.com";
    const failing = { sendMail: jest.fn().mockRejectedValue(new Error("getaddrinfo ENOTFOUND smtp.mail-host.com for a@x.io")) };
    (nodemailer.createTransport as jest.Mock).mockReturnValue(failing);
    const service = EmailService.getInstance();
    (service as unknown as { transporter?: unknown }).transporter = undefined;
    const email = { subject: "s", text: "t", html: "h" };
    const texts = [
      (await service.sendEmail({ to: "a@x.io", ...email })).error,
      (await service.sendEmailToMultiple({ recipients: ["a@x.io"], ...email })).errors["a@x.io"],
    ];
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_FROM_EMAIL;
    for (const text of texts) {
      expect(text).toContain("getaddrinfo ENOTFOUND");
      expect(text).not.toMatch(/mail-host|a@x\.io/);
    }
  });
});

describe("smtpSender", () => {
  const env = (e: Record<string, string>) => e as unknown as NodeJS.ProcessEnv;

  it("names the sender Supercheck, with no Reply-To, by default", () => {
    expect(smtpSender(env({ SMTP_FROM_EMAIL: "a@x.io" }))).toEqual({ from: { name: "Supercheck", address: "a@x.io" } });
    expect(smtpSender(env({ SMTP_FROM_EMAIL: "a@x.io", SMTP_FROM_NAME: "  " })).from).toEqual({ name: "Supercheck", address: "a@x.io" });
  });

  it("adds a display name and Reply-To only when configured", () => {
    expect(
      smtpSender(env({ SMTP_FROM_EMAIL: "a@x.io", SMTP_FROM_NAME: " Acme ", SMTP_REPLY_TO: "s@x.io" })),
    ).toEqual({ from: { name: "Acme", address: "a@x.io" }, replyTo: "s@x.io" });
  });

  it("keeps a From that already has a display name", () => {
    expect(
      smtpSender(env({ SMTP_FROM_EMAIL: "Acme <a@x.io>", SMTP_FROM_NAME: "Other" })).from,
    ).toBe("Acme <a@x.io>");
  });
});
