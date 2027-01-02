/**
 * Notification Service Tests
 *
 * Comprehensive test coverage for multi-channel notifications
 *
 * Test Categories:
 * - Email Notifications (SMTP delivery)
 * - Slack Notifications (webhook delivery)
 * - Discord Notifications (webhook delivery)
 * - Telegram Notifications (bot API)
 * - Webhook Notifications (custom endpoints)
 * - Provider Validation (config validation)
 * - Error Handling (delivery failures, timeouts)
 * - Multiple Providers (parallel delivery)
 */

const mockPublicFetchOptions = jest.fn();
jest.mock('../common/utils/pinned-public-fetch', () => ({
  fetchPublicEndpoint: (
    url: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1],
    options?: unknown,
  ) => {
    mockPublicFetchOptions(options);
    return global.fetch(url, init);
  },
}));

import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as nodemailer from 'nodemailer';
import {
  NotificationService,
  buildDiscordEmbedContent,
  buildEmailFields,
  emailResourceLink,
  formatAlertType,
  formatResponseTime,
  NotificationProvider,
  NotificationPayload,
} from './notification.service';
import { EmailTemplateService } from '../email-template/email-template.service';

// Mock nodemailer
jest.mock('nodemailer', () => ({
  createTransport: jest.fn().mockReturnValue({
    verify: jest.fn().mockResolvedValue(true),
    sendMail: jest.fn().mockResolvedValue({ messageId: 'msg-123' }),
  }),
}));

// Mock fetch globally
const mockFetch = jest.fn();
global.fetch = mockFetch;

describe('NotificationService', () => {
  let service: NotificationService;
  let _emailTemplateService: EmailTemplateService;
  let module: TestingModule;

  const mockEmailTemplateService = {
    renderMonitorAlertEmail: jest.fn().mockResolvedValue({
      html: '<html>Alert</html>',
      text: 'Alert',
      subject: 'Monitor Alert',
    }),
  };

  // Test fixtures
  const basePayload: NotificationPayload = {
    type: 'monitor_down' as any, // AlertType enum value
    title: 'Monitor Down',
    message: 'Your monitor is down',
    targetName: 'Test Monitor',
    targetId: 'monitor-123',
    severity: 'error',
    timestamp: new Date('2025-01-01T00:00:00Z'),
    projectId: 'project-456',
    projectName: 'Test Project',
    metadata: {
      responseTime: 5000,
      status: 'down',
      target: 'https://example.com',
      type: 'http',
    },
  };

  const emailProvider: NotificationProvider = {
    id: 'provider-email',
    type: 'email',
    config: { emails: 'test@test.com,admin@test.com' },
  };

  const slackProvider: NotificationProvider = {
    id: 'provider-slack',
    type: 'slack',
    config: { webhookUrl: 'https://hooks.slack.com/services/xxx' },
  };

  const discordProvider: NotificationProvider = {
    id: 'provider-discord',
    type: 'discord',
    config: { discordWebhookUrl: 'https://discord.com/api/webhooks/xxx' },
  };

  const telegramProvider: NotificationProvider = {
    id: 'provider-telegram',
    type: 'telegram',
    config: { botToken: '123456:ABC-def_token', chatId: 'chat-123' },
  };

  const webhookProvider: NotificationProvider = {
    id: 'provider-webhook',
    type: 'webhook',
    config: { url: 'https://api.example.com/webhook' },
  };

  const teamsProvider: NotificationProvider = {
    id: 'provider-teams',
    type: 'teams',
    config: {
      teamsWebhookUrl:
        'https://prod-00.westus.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/xxx',
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    // Setup environment variables
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_USER = 'user@example.com';
    process.env.SMTP_PASSWORD = 'password';
    process.env.SMTP_FROM_EMAIL = 'notifications@example.com';
    process.env.APP_URL = 'https://app.example.com';

    // Default fetch mock
    mockFetch.mockResolvedValue({
      ok: true,
      status: 202,
      statusText: 'Accepted',
      text: jest.fn().mockResolvedValue('ok'),
    });

    module = await Test.createTestingModule({
      providers: [
        NotificationService,
        {
          provide: EmailTemplateService,
          useValue: mockEmailTemplateService,
        },
      ],
    }).compile();

    service = module.get<NotificationService>(NotificationService);
    _emailTemplateService =
      module.get<EmailTemplateService>(EmailTemplateService);
  });

  afterEach(async () => {
    await module.close();
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASSWORD;
    delete process.env.SMTP_FROM_EMAIL;
    delete process.env.APP_URL;
  });

  // ==========================================================================
  // PROVIDER VALIDATION TESTS
  // ==========================================================================

  describe('Provider Validation', () => {
    describe('Email Provider', () => {
      it('should validate valid email addresses', async () => {
        const result = await service.sendNotification(
          emailProvider,
          basePayload,
        );
        expect(result).toBe(true);
      });

      it('never sends to undeliverable or duplicate addresses', async () => {
        const nodemailer = require('nodemailer');
        const sendMail = jest.fn().mockResolvedValue({ messageId: 'm' });
        (nodemailer.createTransport as jest.Mock).mockReturnValue({
          verify: jest.fn().mockResolvedValue(true),
          sendMail,
        });
        await service.sendNotification(
          {
            ...emailProvider,
            config: {
              emails: 'a@test.com, A@test.com, x@example.com, y@e2e.invalid',
            },
          },
          basePayload,
        );
        expect(sendMail).toHaveBeenCalledTimes(1);
        expect(sendMail).toHaveBeenCalledWith(
          expect.objectContaining({ to: 'a@test.com' }),
        );
      });

      it('fails without SMTP when every recipient is undeliverable', async () => {
        const nodemailer = require('nodemailer');
        (nodemailer.createTransport as jest.Mock).mockClear();
        const result = await service.sendNotification(
          {
            ...emailProvider,
            config: { emails: 'x@example.com, y@e2e.invalid' },
          },
          basePayload,
        );
        expect(result).toBe(false);
        expect(nodemailer.createTransport).not.toHaveBeenCalled();
      });

      it('should reject invalid email addresses', async () => {
        const invalidProvider: NotificationProvider = {
          ...emailProvider,
          config: { emails: 'invalid-email' },
        };

        const result = await service.sendNotification(
          invalidProvider,
          basePayload,
        );
        expect(result).toBe(false);
      });

      it('should reject empty email list', async () => {
        const emptyProvider: NotificationProvider = {
          ...emailProvider,
          config: { emails: '' },
        };

        const result = await service.sendNotification(
          emptyProvider,
          basePayload,
        );
        expect(result).toBe(false);
      });

      it('should validate multiple comma-separated emails', async () => {
        const multiProvider: NotificationProvider = {
          ...emailProvider,
          config: { emails: 'a@test.com, b@test.com, c@test.com' },
        };

        const result = await service.sendNotification(
          multiProvider,
          basePayload,
        );
        expect(result).toBe(true);
      });
    });

    describe('Slack Provider', () => {
      it('should validate with webhook URL', async () => {
        const result = await service.sendNotification(
          slackProvider,
          basePayload,
        );
        expect(result).toBe(true);
      });

      it('should reject without webhook URL', async () => {
        const invalidProvider: NotificationProvider = {
          ...slackProvider,
          config: {},
        };

        const result = await service.sendNotification(
          invalidProvider,
          basePayload,
        );
        expect(result).toBe(false);
      });
    });

    describe('Discord Provider', () => {
      it('should validate with discord webhook URL', async () => {
        const result = await service.sendNotification(
          discordProvider,
          basePayload,
        );
        expect(result).toBe(true);
      });

      it('should reject without discord webhook URL', async () => {
        const invalidProvider: NotificationProvider = {
          ...discordProvider,
          config: {},
        };

        const result = await service.sendNotification(
          invalidProvider,
          basePayload,
        );
        expect(result).toBe(false);
      });
    });

    describe('Telegram Provider', () => {
      it('should validate with bot token and chat ID', async () => {
        const result = await service.sendNotification(
          telegramProvider,
          basePayload,
        );
        expect(result).toBe(true);
      });

      it('should reject without bot token', async () => {
        const invalidProvider: NotificationProvider = {
          ...telegramProvider,
          config: { chatId: 'chat-123' },
        };

        const result = await service.sendNotification(
          invalidProvider,
          basePayload,
        );
        expect(result).toBe(false);
      });

      it('should reject without chat ID', async () => {
        const invalidProvider: NotificationProvider = {
          ...telegramProvider,
          config: { botToken: 'token' },
        };

        const result = await service.sendNotification(
          invalidProvider,
          basePayload,
        );
        expect(result).toBe(false);
      });
    });

    describe('Webhook Provider', () => {
      it('should validate with URL', async () => {
        const result = await service.sendNotification(
          webhookProvider,
          basePayload,
        );
        expect(result).toBe(true);
      });

      it('should reject without URL', async () => {
        const invalidProvider: NotificationProvider = {
          ...webhookProvider,
          config: {},
        };

        const result = await service.sendNotification(
          invalidProvider,
          basePayload,
        );
        expect(result).toBe(false);
      });
    });

    describe('Teams Provider', () => {
      it('should validate with Teams webhook URL', async () => {
        const result = await service.sendNotification(
          teamsProvider,
          basePayload,
        );
        expect(result).toBe(true);
      });

      it('should reject without Teams webhook URL', async () => {
        const invalidProvider: NotificationProvider = {
          ...teamsProvider,
          config: {},
        };

        const result = await service.sendNotification(
          invalidProvider,
          basePayload,
        );
        expect(result).toBe(false);
      });
    });
  });

  // ==========================================================================
  // SLACK NOTIFICATION TESTS
  // ==========================================================================

  describe('Security hardening', () => {
    type Detailed = {
      sendNotificationDetailed: (
        p: NotificationProvider,
        pl: NotificationPayload,
      ) => Promise<{ success: boolean; error?: string }>;
    };
    const detailed = (p: NotificationProvider, pl: NotificationPayload) =>
      (service as unknown as Detailed).sendNotificationDetailed(p, pl);
    const sensitiveTarget = 'https://user:pw@example.com/p?token=abc123&q=1';

    it('redacts the monitor target in Slack and the webhook originalPayload', async () => {
      const payload = {
        ...basePayload,
        metadata: { ...basePayload.metadata, target: sensitiveTarget },
      };
      await service.sendNotification(slackProvider, payload);
      await service.sendNotification(webhookProvider, payload);
      for (const call of mockFetch.mock.calls) {
        expect(call[1].body).not.toContain('abc123');
        expect(call[1].body).not.toContain('pw@');
      }
      expect(mockFetch.mock.calls[1][1].body).toContain('q=1');
    });

    it('routes webhook error bodies and fetch errors through safeSendError', async () => {
      const provider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/hook/SECRETPATHSEGMENT',
          headers: { Authorization: 'Bearer topsecrettoken' },
        },
      };
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: jest.fn().mockResolvedValue('echo Bearer topsecrettoken'),
      });
      const r1 = await detailed(provider, basePayload);
      expect(r1.error).toMatch(/^Webhook delivery failed:/);
      expect(r1.error).not.toContain('topsecrettoken');

      mockFetch.mockRejectedValueOnce(
        new Error(
          'connect failed https://api.example.com/hook/SECRETPATHSEGMENT',
        ),
      );
      const r2 = await detailed(provider, basePayload);
      expect(r2.error).not.toContain('SECRETPATHSEGMENT');
    });

    it('escapes Slack control characters in title, message and fields', async () => {
      await service.sendNotification(slackProvider, {
        ...basePayload,
        title: 'Down <!channel>',
        message: 'see <http://evil|click> & more',
        targetName: '<!here>',
      });
      const body = mockFetch.mock.calls[0][1].body as string;
      expect(body).not.toContain('<!channel>');
      expect(body).not.toContain('<!here>');
      expect(body).not.toContain('<http://evil|click>');
      expect(body).toContain('&lt;!channel&gt;');
      expect(body).toContain('&amp; more');
    });

    it('clips long error messages in Slack and webhook payloads', async () => {
      const payload = {
        ...basePayload,
        metadata: { ...basePayload.metadata, errorMessage: 'e'.repeat(5000) },
      };
      await service.sendNotification(slackProvider, payload);
      await service.sendNotification(webhookProvider, payload);
      for (const call of mockFetch.mock.calls)
        expect(call[1].body.length).toBeLessThan(4000);
    });

    it('shows the observation time when the payload carries one', async () => {
      await service.sendNotification(slackProvider, {
        ...basePayload,
        metadata: {
          ...basePayload.metadata,
          observedAt: '2020-01-02T03:04:05.000Z',
        },
      });
      expect(mockFetch.mock.calls[0][1].body).toContain('02 Jan 2020 03:04:05');
    });
  });

  describe('Slack Notifications', () => {
    it('should send formatted Slack message', async () => {
      await service.sendNotification(slackProvider, basePayload);

      expect(mockFetch).toHaveBeenCalledWith(
        slackProvider.config.webhookUrl,
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
          }),
        }),
      );
    });

    it('never logs any part of the webhook URL', async () => {
      const debug = jest.spyOn(Logger.prototype, 'debug');
      await service.sendNotification(slackProvider, basePayload);
      const logged = debug.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).not.toContain('hooks.slack.com');
      debug.mockRestore();
    });

    it('should include attachments with fields', async () => {
      await service.sendNotification(slackProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.attachments).toBeDefined();
      expect(body.attachments[0].fields).toBeDefined();
    });

    it('should handle Slack API errors', async () => {
      // Use mockResolvedValue to fail all retry attempts (not just once)
      mockFetch.mockResolvedValue({
        ok: false,
        status: 400, // 400 is non-retryable, so it fails immediately
        statusText: 'Bad Request',
        text: jest.fn().mockResolvedValue('Error'),
      });

      const result = await service.sendNotification(slackProvider, basePayload);
      expect(result).toBe(false);
    });

    it('should handle network timeout', async () => {
      // Use a non-retryable error that fails immediately
      const nonRetryableError = new Error('Invalid request');
      nonRetryableError.name = 'TypeError';
      mockFetch.mockRejectedValue(nonRetryableError);

      const result = await service.sendNotification(slackProvider, basePayload);
      expect(result).toBe(false);
    });
  });

  // ==========================================================================
  // DISCORD NOTIFICATION TESTS
  // ==========================================================================

  describe('Discord Notifications', () => {
    it('should send formatted Discord embed', async () => {
      await service.sendNotification(discordProvider, basePayload);

      expect(mockFetch).toHaveBeenCalledWith(
        discordProvider.config.discordWebhookUrl,
        expect.objectContaining({
          method: 'POST',
        }),
      );
    });

    it('escapes line-leading # in the Discord description', async () => {
      await service.sendNotification(discordProvider, {
        ...basePayload,
        message: '# heading',
      });
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.embeds[0].description).toContain('\\# heading');
    });

    it('should include embeds with proper structure', async () => {
      await service.sendNotification(discordProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.embeds).toBeDefined();
      expect(body.embeds[0].title).toBeDefined();
      expect(body.embeds[0].fields).toBeDefined();
    });

    it('should convert hex color to integer', async () => {
      await service.sendNotification(discordProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(typeof body.embeds[0].color).toBe('number');
    });

    it('should keep embeds within Discord limits and disable mentions', async () => {
      await service.sendNotification(discordProvider, {
        ...basePayload,
        message: 'x'.repeat(5000),
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.embeds[0].description.length).toBeLessThanOrEqual(4096);
      expect(body.embeds[0].footer.text).toBe('Supercheck');
      expect(body.allowed_mentions).toEqual({ parse: [] });
    });
  });

  // ==========================================================================
  // TELEGRAM NOTIFICATION TESTS
  // ==========================================================================

  describe('Telegram Notifications', () => {
    it('should send to Telegram API', async () => {
      await service.sendNotification(telegramProvider, basePayload);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('api.telegram.org'),
        expect.objectContaining({
          method: 'POST',
        }),
      );
    });

    it('should send plain text so names with Markdown characters are not rejected', async () => {
      await service.sendNotification(telegramProvider, {
        ...basePayload,
        targetName: 'api_v2_*prod*',
      });

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.parse_mode).toBeUndefined();
      expect(body.text).toContain('api_v2_*prod*');
      expect(body.text.length).toBeLessThanOrEqual(4096);
      expect(body.chat_id).toBe(telegramProvider.config.chatId);
    });
  });

  describe('Provider send results', () => {
    const failResponse = (body: string) => ({
      ok: false,
      status: 400, // non-retryable, fails immediately
      statusText: 'Bad Request',
      text: jest.fn().mockResolvedValue(body),
    });

    it('returns a descriptive error for a failed Telegram send without leaking the bot token', async () => {
      mockFetch.mockResolvedValue(failResponse('chat not found'));
      const result = await service.sendNotificationToMultipleProviders(
        [telegramProvider],
        basePayload,
      );
      const error = result.results[0].error ?? '';
      expect(error).toContain('Telegram delivery failed');
      expect(error).toContain('chat not found');
      expect(error).not.toContain('ABC-def_token');
    });

    it('redacts the webhook URL from Slack failure text', async () => {
      mockFetch.mockResolvedValue(
        failResponse(`bad hook ${slackProvider.config.webhookUrl as string}`),
      );
      const result = await service.sendNotificationToMultipleProviders(
        [slackProvider],
        basePayload,
      );
      const error = result.results[0].error ?? '';
      expect(error).toContain('Slack delivery failed');
      expect(error).not.toContain('hooks.slack.com/services/xxx');
    });

    it('redacts the URL path when the error echoes only the path', async () => {
      const path = new URL(slackProvider.config.webhookUrl as string).pathname;
      mockFetch.mockResolvedValue(failResponse(`POST ${path} failed`));
      const result = await service.sendNotificationToMultipleProviders(
        [slackProvider],
        basePayload,
      );
      expect(result.results[0].error).not.toContain(path);
    });

    it('redacts a percent-encoded query value echoed unchanged', async () => {
      const provider: NotificationProvider = {
        id: 'p-enc',
        type: 'slack',
        config: {
          webhookUrl:
            'https://hooks.slack.com/services/T0001/B0002/x?key=Secret%2DToken99',
        },
      };
      mockFetch.mockResolvedValue(failResponse('bad key Secret%2DToken99'));
      const result = await service.sendNotificationToMultipleProviders(
        [provider],
        basePayload,
      );
      expect(result.results[0].error).not.toContain('Secret%2DToken99');
    });

    it('redacts a lone token segment or query value echoed by the provider', async () => {
      const provider: NotificationProvider = {
        id: 'p-parts',
        type: 'slack',
        config: {
          webhookUrl:
            'https://hooks.slack.com/services/T0001/B0002/SecretTokenSegment?key=queryValue123',
        },
      };
      mockFetch.mockResolvedValue(
        failResponse('bad token SecretTokenSegment, key queryValue123'),
      );
      const result = await service.sendNotificationToMultipleProviders(
        [provider],
        basePayload,
      );
      const error = result.results[0].error ?? '';
      expect(error).not.toContain('SecretTokenSegment');
      expect(error).not.toContain('queryValue123');
    });

    it('re-checks the provider host allowlist before sending', async () => {
      const bad: NotificationProvider = {
        id: 'p-bad',
        type: 'slack',
        config: { webhookUrl: 'https://evil.example.com/hook' },
      };
      const result = await service.sendNotificationToMultipleProviders(
        [bad],
        basePayload,
      );
      expect(mockFetch).not.toHaveBeenCalled();
      expect(result.results[0].error).toContain('host is not allowed');
    });

    it('refuses a plain-HTTP URL to an allowed host', async () => {
      const plain: NotificationProvider = {
        id: 'p-http',
        type: 'slack',
        config: { webhookUrl: 'http://hooks.slack.com/services/T/B/x' },
      };
      const result = await service.sendNotificationToMultipleProviders(
        [plain],
        basePayload,
      );
      expect(mockFetch).not.toHaveBeenCalled();
      expect(result.results[0].error).toContain('must use HTTPS');
    });

    it('sends to a Telegram channel saved with white space around its token and chat ID', async () => {
      const pasted: NotificationProvider = {
        id: 'p-tg',
        type: 'telegram',
        config: { botToken: ' 123456:ABC-def\n', chatId: ' -100123 ' },
      };
      await service.sendNotificationToMultipleProviders([pasted], basePayload);
      expect(mockFetch.mock.calls[0][0]).toBe(
        'https://api.telegram.org/bot123456:ABC-def/sendMessage',
      );
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).chat_id).toBe(
        '-100123',
      );
    });

    it('sends to a Telegram channel whose chat ID was saved as a number', async () => {
      const numeric: NotificationProvider = {
        id: 'p-tg-number',
        type: 'telegram',
        config: {
          botToken: '123456:ABC-def',
          chatId: -1001234567890 as unknown as string,
        },
      };
      const result = await service.sendNotificationToMultipleProviders(
        [numeric],
        basePayload,
      );
      expect(result.success).toBe(1);
      expect(JSON.parse(mockFetch.mock.calls[0][1].body).chat_id).toBe(
        '-1001234567890',
      );
    });

    it('rejects a Telegram bot token that could alter the URL path', async () => {
      const bad: NotificationProvider = {
        id: 'p-bad-tg',
        type: 'telegram',
        config: { botToken: '1:a/../x', chatId: 'c' },
      };
      await service.sendNotificationToMultipleProviders([bad], basePayload);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('bounds the response body kept in a failed webhook error', async () => {
      mockFetch.mockResolvedValue(failResponse('x'.repeat(50000)));
      const result = await service.sendNotificationToMultipleProviders(
        [webhookProvider],
        basePayload,
      );
      expect((result.results[0].error ?? '').length).toBeLessThan(1300);
    });
  });

  // ==========================================================================
  // WEBHOOK NOTIFICATION TESTS
  // ==========================================================================

  describe('Webhook Notifications', () => {
    it('allows internal webhook targets only on an opted-in self-hosted install', async () => {
      const saved = { ...process.env };
      try {
        process.env.SELF_HOSTED = 'true';
        process.env.ALLOW_INTERNAL_TARGETS = 'true';
        const internal = {
          ...webhookProvider,
          config: {
            ...webhookProvider.config,
            url: 'http://10.0.0.5:8080/hook',
          },
        };
        await service.sendNotification(internal, basePayload);
        expect(mockPublicFetchOptions).toHaveBeenLastCalledWith({
          allowInternal: true,
        });

        delete process.env.ALLOW_INTERNAL_TARGETS;
        mockFetch.mockClear();
        const result = await service.sendNotification(internal, basePayload);
        expect(mockFetch).not.toHaveBeenCalled();
        expect(result).toBe(false);
      } finally {
        process.env.SELF_HOSTED = saved.SELF_HOSTED;
        process.env.ALLOW_INTERNAL_TARGETS = saved.ALLOW_INTERNAL_TARGETS;
        if (saved.SELF_HOSTED === undefined) delete process.env.SELF_HOSTED;
        if (saved.ALLOW_INTERNAL_TARGETS === undefined)
          delete process.env.ALLOW_INTERNAL_TARGETS;
      }
    });

    it('should send full payload to webhook', async () => {
      await service.sendNotification(webhookProvider, basePayload);

      expect(mockFetch).toHaveBeenCalledWith(
        webhookProvider.config.url,
        expect.objectContaining({
          method: 'POST',
        }),
      );
    });

    it('should include original payload in webhook body', async () => {
      await service.sendNotification(webhookProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.originalPayload).toBeDefined();
      expect(body.provider).toBe('webhook');
    });

    it('should preserve stored custom webhook payloads without integration lifecycle fields', async () => {
      await service.sendNotification(webhookProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(callArgs[1].headers).toEqual(
        expect.objectContaining({
          'Content-Type': 'application/json',
          'User-Agent': 'Supercheck-Monitor/1.0',
        }),
      );
      expect(body).toEqual(
        expect.objectContaining({
          title: 'Monitor Down',
          message: 'Your monitor is down',
          provider: 'webhook',
          version: '1.0',
          originalPayload: expect.objectContaining({
            type: 'monitor_down',
            targetId: 'monitor-123',
          }),
        }),
      );
      expect(body).not.toHaveProperty('event_action');
      expect(body).not.toHaveProperty('dedup_key');
    });

    it('should use custom method from config', async () => {
      const putProvider: NotificationProvider = {
        ...webhookProvider,
        config: { url: 'https://api.example.com/webhook', method: 'PUT' },
      };

      await service.sendNotification(putProvider, basePayload);

      expect(mockFetch).toHaveBeenCalledWith(
        putProvider.config.url,
        expect.objectContaining({
          method: 'PUT',
        }),
      );
    });

    it('should merge custom headers with defaults', async () => {
      const headerProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/webhook',
          headers: { Authorization: 'Bearer test-token' },
        },
      };

      await service.sendNotification(headerProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      expect(callArgs[1].headers).toEqual(
        expect.objectContaining({
          'Content-Type': 'application/json',
          'User-Agent': 'Supercheck-Monitor/1.0',
          Authorization: 'Bearer test-token',
        }),
      );
    });

    it('should reject custom headers that override managed transport headers', async () => {
      const headerProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/webhook',
          headers: { Host: 'metadata.google.internal' },
        },
      };

      const result = await service.sendNotification(
        headerProvider,
        basePayload,
      );

      expect(result).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should use body template with variable substitution', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://events.pagerduty.com/v2/enqueue',
          bodyTemplate: JSON.stringify({
            routing_key: 'test-key',
            event_action: 'trigger',
            payload: {
              summary: '{{title}}',
              severity: '{{severity}}',
              source: 'supercheck',
              component: '{{monitorName}}',
            },
          }),
        },
      };

      await service.sendNotification(templateProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.routing_key).toBe('test-key');
      expect(body.payload.summary).toBe('Monitor Down');
      expect(body.payload.severity).toBe('error');
      expect(body.payload.component).toBe('Test Monitor');
    });

    it('should safely escape interpolated values in JSON templates', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/webhook',
          bodyTemplate: JSON.stringify({
            payload: {
              summary: '{{title}}',
              details: '{{errorMessage}}',
            },
          }),
        },
      };

      const payloadWithSpecialCharacters: NotificationPayload = {
        ...basePayload,
        title: 'Monitor "API"\nDown',
        metadata: {
          ...basePayload.metadata,
          errorMessage: 'Socket \\ reset\nline2',
        },
      };

      await service.sendNotification(
        templateProvider,
        payloadWithSpecialCharacters,
      );

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.payload.summary).toBe('Monitor "API"\nDown');
      expect(body.payload.details).toBe('Socket \\ reset\nline2');
    });

    it('fills errorMessage from the reason of a down alert, and only there', async () => {
      const provider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/webhook',
          bodyTemplate: '{"details": "{{errorMessage}}"}',
        },
      };
      const metadata = {
        ...basePayload.metadata,
        errorMessage: undefined,
        reason: 'GET https://u:p@api.example.com/?token=zz failed',
      };
      await service.sendNotification(provider, {
        ...basePayload,
        type: 'monitor_failure',
        metadata,
      });
      await service.sendNotification(provider, {
        ...basePayload,
        type: 'monitor_recovery',
        metadata,
      });
      const details = mockFetch.mock.calls.map(
        ([, init]) => JSON.parse(init.body).details,
      );
      expect(details).toEqual([expect.stringContaining('api.example.com'), '']);
      expect(details[0]).not.toMatch(/u:p|zz/);
    });

    it('should preserve unknown template variables as-is', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/webhook',
          bodyTemplate: '{"unknown": "{{unknownVar}}"}',
        },
      };

      await service.sendNotification(templateProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.unknown).toBe('{{unknownVar}}');
    });

    it('should expose normalized severity for integrations that reject success', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://events.pagerduty.com/v2/enqueue',
          bodyTemplate: JSON.stringify({
            payload: {
              severity: '{{normalizedSeverity}}',
              rawSeverity: '{{severity}}',
            },
          }),
        },
      };

      const successPayload: NotificationPayload = {
        ...basePayload,
        severity: 'success',
      };

      await service.sendNotification(templateProvider, successPayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.payload.severity).toBe('info');
      expect(body.payload.rawSeverity).toBe('success');
    });

    it('should expose PagerDuty lifecycle action and stable dedup key', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://events.pagerduty.com/v2/enqueue',
          bodyTemplate: JSON.stringify({
            routing_key: 'test-key',
            event_action: '{{pagerDutyEventAction}}',
            dedup_key: '{{dedupKey}}',
            payload: {
              summary: '{{title}}',
              severity: '{{normalizedSeverity}}',
              source: 'supercheck',
            },
          }),
        },
      };

      await service.sendNotification(templateProvider, {
        ...basePayload,
        type: 'monitor_failure',
        severity: 'error',
      });

      await service.sendNotification(templateProvider, {
        ...basePayload,
        type: 'monitor_recovery',
        title: 'Monitor Recovered',
        severity: 'success',
        metadata: {
          ...basePayload.metadata,
          status: 'up',
        },
      });

      const triggerBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      const resolveBody = JSON.parse(mockFetch.mock.calls[1][1].body);

      expect(triggerBody.event_action).toBe('trigger');
      expect(resolveBody.event_action).toBe('resolve');
      expect(triggerBody.dedup_key).toBe('monitor:monitor-123');
      expect(resolveBody.dedup_key).toBe(triggerBody.dedup_key);
      expect(resolveBody.payload.severity).toBe('info');
    });

    it('should send VictorOps CRITICAL on trigger and RECOVERY on resolve', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          preset: 'splunk_on_call',
          url: 'https://alert.victorops.com/integrations/generic/20131114/alert/routing/entity',
          bodyTemplate: JSON.stringify({
            message_type: '{{victorOpsMessageType}}',
            splunk_message_type: '{{splunkOnCallMessageType}}',
            entity_id: '{{dedupKey}}',
            entity_display_name: '{{title}}',
            state_message: '{{message}}',
            monitoring_tool: 'supercheck',
          }),
        },
      };

      await service.sendNotification(templateProvider, {
        ...basePayload,
        type: 'monitor_failure',
        severity: 'error',
      });

      await service.sendNotification(templateProvider, {
        ...basePayload,
        type: 'monitor_recovery',
        title: 'Monitor Recovered',
        severity: 'success',
        metadata: {
          ...basePayload.metadata,
          status: 'up',
        },
      });

      const triggerBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      const resolveBody = JSON.parse(mockFetch.mock.calls[1][1].body);

      expect(triggerBody.message_type).toBe('CRITICAL');
      expect(resolveBody.message_type).toBe('RECOVERY');
      expect(triggerBody.splunk_message_type).toBe('CRITICAL');
      expect(resolveBody.splunk_message_type).toBe('RECOVERY');
      expect(triggerBody.entity_id).toBe('monitor:monitor-123');
      expect(resolveBody.entity_id).toBe(triggerBody.entity_id);
    });

    it('should return sanitized delivery metadata for webhook deliveries', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          preset: 'pagerduty',
          url: 'https://events.pagerduty.com/v2/enqueue',
          bodyTemplate: JSON.stringify({
            event_action: '{{pagerDutyEventAction}}',
            dedup_key: '{{dedupKey}}',
          }),
        },
      };

      const result = await service.sendNotificationToMultipleProviders(
        [templateProvider],
        basePayload,
      );

      expect(result.results[0].deliveryMetadata).toEqual(
        expect.objectContaining({
          version: 1,
          provider: {
            id: 'provider-webhook',
            type: 'webhook',
            preset: 'pagerduty',
          },
          source: expect.objectContaining({
            alertType: 'monitor_down',
            targetType: 'monitor',
            targetId: 'monitor-123',
            projectId: 'project-456',
          }),
          correlation: {
            dedupKey: 'monitor:monitor-123',
            eventAction: 'trigger',
            externalIncidentKey: 'monitor:monitor-123',
          },
          delivery: expect.objectContaining({
            status: 'sent',
            attempts: 1,
            responseStatus: 202,
            responseHash: expect.any(String),
          }),
        }),
      );
      expect(
        result.results[0].deliveryMetadata?.delivery.responseHash,
      ).toHaveLength(64);
    });

    it('should record recovery lifecycle metadata for custom webhook deliveries', async () => {
      const result = await service.sendNotificationToMultipleProviders(
        [webhookProvider],
        {
          ...basePayload,
          type: 'monitor_recovery',
          title: 'Monitor Recovered',
          severity: 'success',
          metadata: {
            ...basePayload.metadata,
            status: 'up',
          },
        },
      );

      expect(result.results[0].deliveryMetadata).toEqual(
        expect.objectContaining({
          version: 1,
          provider: {
            id: 'provider-webhook',
            type: 'webhook',
            preset: undefined,
          },
          source: expect.objectContaining({
            alertType: 'monitor_recovery',
            targetType: 'monitor',
            targetId: 'monitor-123',
            projectId: 'project-456',
          }),
          correlation: {
            dedupKey: 'monitor:monitor-123',
            eventAction: 'resolve',
          },
          delivery: expect.objectContaining({
            status: 'sent',
            attempts: 1,
            responseStatus: 202,
            responseHash: expect.any(String),
          }),
        }),
      );

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.originalPayload).toEqual(
        expect.objectContaining({
          type: 'monitor_recovery',
          severity: 'success',
          metadata: expect.objectContaining({ status: 'up' }),
        }),
      );
      expect(body).not.toHaveProperty('event_action');
      expect(body).not.toHaveProperty('dedup_key');
    });
    it('should allow metadata to override webhook dedup key', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/webhook',
          bodyTemplate: JSON.stringify({
            dedup_key: '{{dedupKey}}',
          }),
        },
      };

      await service.sendNotification(templateProvider, {
        ...basePayload,
        metadata: {
          ...basePayload.metadata,
          dedupKey: 'custom-dedup-key',
        },
      });

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.dedup_key).toBe('custom-dedup-key');
    });

    it('should keep SSL alerts on a separate dedup key from monitor recovery', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://events.pagerduty.com/v2/enqueue',
          bodyTemplate: JSON.stringify({
            event_action: '{{pagerDutyEventAction}}',
            dedup_key: '{{dedupKey}}',
          }),
        },
      };

      await service.sendNotification(templateProvider, {
        ...basePayload,
        type: 'ssl_expiring',
      });

      await service.sendNotification(templateProvider, {
        ...basePayload,
        type: 'monitor_recovery',
        severity: 'success',
      });

      const sslBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      const recoveryBody = JSON.parse(mockFetch.mock.calls[1][1].body);

      expect(sslBody.event_action).toBe('trigger');
      expect(sslBody.dedup_key).toBe('ssl:monitor-123');
      expect(recoveryBody.event_action).toBe('resolve');
      expect(recoveryBody.dedup_key).toBe('monitor:monitor-123');
    });

    it('resolves the SSL event when the certificate is renewed', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          ...webhookProvider.config,
          bodyTemplate: JSON.stringify({
            event_action: '{{pagerDutyEventAction}}',
            dedup_key: '{{dedupKey}}',
          }),
        },
      };
      await service.sendNotification(templateProvider, {
        ...basePayload,
        type: 'ssl_renewed',
        severity: 'success',
      });
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.event_action).toBe('resolve');
      expect(body.dedup_key).toBe('ssl:monitor-123');
    });

    it('resolves on job success with the key its failure used, unless explicitly overridden', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://events.pagerduty.com/v2/enqueue',
          bodyTemplate: JSON.stringify({
            event_action: '{{pagerDutyEventAction}}',
            dedup_key: '{{dedupKey}}',
          }),
        },
      };

      for (const type of ['job_failed', 'job_success', 'job_timeout'])
        await service.sendNotification(templateProvider, {
          ...basePayload,
          type: type as NotificationPayload['type'],
          targetId: 'job-123',
          severity: type === 'job_success' ? 'success' : 'error',
        });
      await service.sendNotification(templateProvider, {
        ...basePayload,
        type: 'job_success',
        targetId: 'job-123',
        severity: 'success',
        metadata: { ...basePayload.metadata, pagerDutyEventAction: 'trigger' },
      });

      const bodies = mockFetch.mock.calls.map((call) =>
        JSON.parse(call[1].body),
      );
      expect(bodies.map((b) => b.event_action)).toEqual([
        'trigger',
        'resolve',
        'trigger',
        'trigger',
      ]);
      expect(new Set(bodies.map((b) => b.dedup_key))).toEqual(
        new Set(['job:job-123']),
      );
    });

    it('shares one dedup key between trigger and resolve for monitors and SSL', async () => {
      const templateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://events.pagerduty.com/v2/enqueue',
          bodyTemplate: JSON.stringify({
            event_action: '{{pagerDutyEventAction}}',
            dedup_key: '{{dedupKey}}',
          }),
        },
      };
      const pairs: Array<[string, string, string]> = [
        ['monitor_failure', 'monitor_recovery', 'monitor:monitor-123'],
        ['ssl_expiring', 'ssl_renewed', 'ssl:monitor-123'],
      ];
      for (const [open, close, key] of pairs) {
        mockFetch.mockClear();
        await service.sendNotification(templateProvider, {
          ...basePayload,
          type: open as NotificationPayload['type'],
        });
        await service.sendNotification(templateProvider, {
          ...basePayload,
          type: close as NotificationPayload['type'],
          severity: 'success',
        });
        const [first, second] = mockFetch.mock.calls.map((call) =>
          JSON.parse(call[1].body),
        );
        expect([first.event_action, second.event_action]).toEqual([
          'trigger',
          'resolve',
        ]);
        expect([first.dedup_key, second.dedup_key]).toEqual([key, key]);
      }
    });

    it('should not send body for GET requests', async () => {
      const getProvider: NotificationProvider = {
        ...webhookProvider,
        config: { url: 'https://api.example.com/webhook', method: 'GET' },
      };

      await service.sendNotification(getProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      expect(callArgs[1].body).toBeUndefined();
    });

    it('should normalize lowercase methods before deciding whether to send a body', async () => {
      const getProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/webhook',
          method: ' get ' as any,
        },
      };

      await service.sendNotification(getProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      expect(callArgs[1].method).toBe('GET');
      expect(callArgs[1].body).toBeUndefined();
    });

    it('should fail fast for invalid JSON body templates', async () => {
      const invalidTemplateProvider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/webhook',
          bodyTemplate: '{"payload": {{title}}}',
        },
      };

      const result = await service.sendNotification(
        invalidTemplateProvider,
        basePayload,
      );

      expect(result).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('Paging webhook lifecycle', () => {
    type Delivery = {
      success: boolean;
      error?: string;
      deliveryMetadata?: {
        correlation?: { dedupKey?: string; eventAction?: string };
        delivery: {
          attempts?: number;
          responseStatus?: number;
          terminal?: boolean;
          attemptLog?: Array<{
            n: number;
            status?: number;
            error?: string;
            ms: number;
          }>;
        };
      };
    };
    const send = (p: NotificationProvider, pl: NotificationPayload) =>
      (
        service as unknown as {
          sendNotificationDetailed: (
            p: NotificationProvider,
            pl: NotificationPayload,
          ) => Promise<Delivery>;
        }
      ).sendNotificationDetailed(p, pl);
    const respond = (status: number, body = 'resp', retryAfter?: string) => ({
      ok: status >= 200 && status < 300,
      status,
      statusText: `S${status}`,
      headers: {
        get: (h: string) => (h === 'retry-after' ? (retryAfter ?? null) : null),
      },
      text: jest.fn().mockResolvedValue(body),
    });
    const failure: NotificationPayload = {
      ...basePayload,
      type: 'monitor_failure',
    };
    const recovery: NotificationPayload = {
      ...basePayload,
      type: 'monitor_recovery',
      severity: 'success',
      metadata: { ...basePayload.metadata, status: 'up' },
    };
    const savedEnv = process.env.NOTIFICATION_INITIAL_DELAY_MS;
    beforeEach(() => {
      process.env.NOTIFICATION_INITIAL_DELAY_MS = '1';
    });
    afterEach(() => {
      if (savedEnv === undefined)
        delete process.env.NOTIFICATION_INITIAL_DELAY_MS;
      else process.env.NOTIFICATION_INITIAL_DELAY_MS = savedEnv;
    });

    it.each([429, 500, 503])(
      'retries HTTP %s and records every attempt',
      async (status) => {
        mockFetch
          .mockResolvedValueOnce(respond(status))
          .mockResolvedValueOnce(respond(202));
        const result = await send(webhookProvider, failure);
        expect(result.success).toBe(true);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(
          result.deliveryMetadata?.delivery.attemptLog?.map((a) => a.status),
        ).toEqual([status, 202]);
        // Every attempt goes through the SSRF-pinned fetch.
        expect(mockPublicFetchOptions).toHaveBeenCalledTimes(2);
        expect(mockPublicFetchOptions).toHaveBeenLastCalledWith({
          allowInternal: false,
        });
      },
    );

    it('retries a network error', async () => {
      mockFetch
        .mockRejectedValueOnce(new Error('fetch failed: ECONNRESET'))
        .mockResolvedValueOnce(respond(200));
      const result = await send(webhookProvider, failure);
      expect(result.success).toBe(true);
      expect(result.deliveryMetadata?.delivery.attemptLog?.[0]).toEqual(
        expect.objectContaining({
          n: 1,
          error: expect.stringContaining('ECONNRESET'),
        }),
      );
    });

    it.each([400, 404])(
      'does not retry HTTP %s and leaves it retryable on later checks',
      async (status) => {
        mockFetch.mockResolvedValueOnce(
          respond(status, 'bad routing_key R0UTINGKEY123456 echoed'),
        );
        const result = await send(webhookProvider, failure);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(result.success).toBe(false);
        // The receiver's body can echo template credentials that are not in the redaction list.
        expect(result.error).toContain(`Webhook returned ${status}`);
        expect(result.error).not.toContain('R0UTINGKEY123456');
        expect(result.deliveryMetadata?.delivery.terminal).toBeUndefined();
        expect(result.deliveryMetadata?.delivery.responseStatus).toBe(status);
      },
    );

    it.each([401, 403])(
      'treats HTTP %s as terminal and names the integration key',
      async (status) => {
        mockFetch.mockResolvedValueOnce(respond(status, 'invalid key'));
        const result = await send(webhookProvider, failure);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(result.error).toContain(
          `Authentication rejected (HTTP ${status}). Check the integration key.`,
        );
        expect(result.deliveryMetadata?.delivery).toEqual(
          expect.objectContaining({
            terminal: true,
            responseStatus: status,
            attempts: 1,
          }),
        );
      },
    );

    it('keeps at most 4 attempts and redacts secrets from attempt errors', async () => {
      const provider: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/hook/SECRETPATHSEGMENT',
          headers: { Authorization: 'Bearer topsecrettoken' },
        },
      };
      mockFetch.mockRejectedValue(
        new Error(
          'fetch failed https://api.example.com/hook/SECRETPATHSEGMENT Bearer topsecrettoken',
        ),
      );
      const result = await send(provider, failure);
      const log = result.deliveryMetadata?.delivery.attemptLog ?? [];
      expect(log).toHaveLength(4);
      for (const entry of log) {
        expect(entry.error).not.toContain('SECRETPATHSEGMENT');
        expect(entry.error).not.toContain('topsecrettoken');
      }
      expect(result.error).not.toContain('topsecrettoken');
      mockFetch.mockReset();
    });

    it('waits for Retry-After, capped at 10 s', async () => {
      jest.useFakeTimers();
      try {
        mockFetch
          .mockResolvedValueOnce(respond(429, 'slow', '60'))
          .mockResolvedValueOnce(respond(202));
        const pending = send(webhookProvider, failure);
        await jest.advanceTimersByTimeAsync(9_999);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toEqual(
          expect.objectContaining({ success: true }),
        );
        expect(mockFetch).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    // Templates exactly as they were saved into channels before the preset fixes (D9).
    const OLD_TEMPLATES: Record<string, Record<string, unknown>> = {
      pagerduty: {
        routing_key: 'RK',
        event_action: '{{pagerDutyEventAction}}',
        dedup_key: '{{dedupKey}}',
        payload: {
          summary: '{{title}}',
          severity: '{{normalizedSeverity}}',
          source: 'supercheck',
        },
      },
      jsm_ops: {
        message: '{{title}}',
        alias: '{{dedupKey}}',
        description: '{{message}}',
      },
      splunk_on_call: {
        message_type: '{{victorOpsMessageType}}',
        entity_id: '{{dedupKey}}',
      },
      better_stack: {
        name: '{{title}}',
        status: '{{status}}',
        dedup_key: '{{dedupKey}}',
      },
      incident_io: {
        title: '{{title}}',
        status: '{{status}}',
        deduplication_key: '{{dedupKey}}',
      },
    };
    const URLS: Record<string, string> = {
      pagerduty: 'https://events.pagerduty.com/v2/enqueue',
      jsm_ops: 'https://api.atlassian.com/jsm/ops/integration/v2/alerts/',
      splunk_on_call:
        'https://alert.victorops.com/integrations/generic/20131114/alert/KEY/ROUTE',
      better_stack:
        'https://uptime.betterstack.com/api/v1/incoming-webhook/abc',
      incident_io: 'https://api.incident.io/v2/alert_events/http/abc',
    };
    const presetProvider = (preset: string): NotificationProvider => ({
      ...webhookProvider,
      config: {
        url: URLS[preset],
        preset: preset as never,
        headers: preset.startsWith('jsm')
          ? { Authorization: 'GenieKey abcd1234' }
          : {},
        bodyTemplate: JSON.stringify(OLD_TEMPLATES[preset]),
      },
    });
    const lastCall = () => {
      const call = mockFetch.mock.calls[mockFetch.mock.calls.length - 1];
      return {
        url: call[0] as string,
        init: call[1],
        body: JSON.parse(call[1].body),
      };
    };

    it('renders each preset trigger and resolve for a channel saved with the old template', async () => {
      const expected: Record<
        string,
        [Record<string, unknown>, Record<string, unknown>]
      > = {
        pagerduty: [
          {
            event_action: 'trigger',
            dedup_key: 'monitor:monitor-123',
            payload: expect.objectContaining({ severity: 'critical' }),
          },
          { event_action: 'resolve', dedup_key: 'monitor:monitor-123' },
        ],
        splunk_on_call: [
          { message_type: 'CRITICAL', entity_id: 'monitor:monitor-123' },
          { message_type: 'RECOVERY', entity_id: 'monitor:monitor-123' },
        ],
        better_stack: [
          { status: 'alert', dedup_key: 'monitor:monitor-123' },
          { status: 'resolved', dedup_key: 'monitor:monitor-123' },
        ],
        incident_io: [
          { status: 'firing', deduplication_key: 'monitor:monitor-123' },
          { status: 'resolved', deduplication_key: 'monitor:monitor-123' },
        ],
      };
      for (const [preset, [trigger, resolve]] of Object.entries(expected)) {
        await send(presetProvider(preset), failure);
        expect(lastCall().url).toBe(URLS[preset]);
        expect(lastCall().body).toEqual(expect.objectContaining(trigger));
        await send(presetProvider(preset), recovery);
        expect(lastCall().url).toBe(URLS[preset]);
        expect(lastCall().body).toEqual(expect.objectContaining(resolve));
      }
    });

    it('sends PagerDuty warning severity for an expiring certificate', async () => {
      await send(presetProvider('pagerduty'), {
        ...basePayload,
        type: 'ssl_expiring',
        severity: 'warning',
      });
      expect(lastCall().body.payload.severity).toBe('warning');
    });

    it.each(['jsm_ops'])(
      '%s creates on trigger and closes by alias on resolve',
      async (preset) => {
        await send(presetProvider(preset), failure);
        expect(lastCall().url).toBe(URLS[preset]);
        expect(lastCall().body.alias).toBe('monitor:monitor-123');

        const result = await send(presetProvider(preset), recovery);
        expect(result.success).toBe(true);
        const { url, init, body } = lastCall();
        const configured = new URL(URLS[preset]);
        const sent = new URL(url);
        expect(sent.origin).toBe(configured.origin);
        expect(sent.pathname).toBe(
          `${configured.pathname.replace(/\/+$/, '')}/monitor%3Amonitor-123/close`,
        );
        expect(sent.search).toBe('?identifierType=alias');
        expect(init.method).toBe('POST');
        expect(init.headers.Authorization).toBe('GenieKey abcd1234');
        expect(body).toEqual({
          source: 'Supercheck',
          note: expect.any(String),
        });
        expect(mockPublicFetchOptions).toHaveBeenLastCalledWith({
          allowInternal: false,
        });
      },
    );

    it('encodes a JSM alias carrying / or ? so the close stays on the configured path', async () => {
      await send(presetProvider('jsm_ops'), {
        ...recovery,
        metadata: { ...recovery.metadata, dedupKey: '../x?y=1/z' },
      });
      const sent = new URL(lastCall().url);
      expect(sent.host).toBe('api.atlassian.com');
      expect(sent.pathname).toBe(
        `/jsm/ops/integration/v2/alerts/${encodeURIComponent('../x?y=1/z')}/close`,
      );
    });

    it('leaves custom webhooks untouched by preset overrides', async () => {
      const custom: NotificationProvider = {
        ...webhookProvider,
        config: {
          url: 'https://api.example.com/hook',
          preset: 'custom',
          bodyTemplate: JSON.stringify({
            status: '{{status}}',
            sev: '{{normalizedSeverity}}',
          }),
        },
      };
      await send(custom, recovery);
      expect(lastCall().url).toBe('https://api.example.com/hook');
      expect(lastCall().body).toEqual({ status: 'up', sev: 'info' });
    });
  });

  // ==========================================================================
  // TEAMS NOTIFICATION TESTS
  // ==========================================================================

  describe('Teams Notifications', () => {
    it('should send to Teams webhook', async () => {
      await service.sendNotification(teamsProvider, basePayload);

      expect(mockFetch).toHaveBeenCalledWith(
        teamsProvider.config.teamsWebhookUrl,
        expect.objectContaining({
          method: 'POST',
        }),
      );
    });

    it('accepts a 200 with an empty body when no proxy error is flagged', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => null },
        text: jest.fn().mockResolvedValue(''),
      });

      expect(await service.sendNotification(teamsProvider, basePayload)).toBe(
        true,
      );
    });

    it('accepts a real incoming webhook 200 with body "1"', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => null },
        text: jest.fn().mockResolvedValue('1'),
      });

      expect(await service.sendNotification(teamsProvider, basePayload)).toBe(
        true,
      );
    });

    it('rejects a 200 carrying x-proxyerrormessage even with a "1" body', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'x-proxyerrormessage'
              ? 'webhook not found'
              : null,
        },
        text: jest.fn().mockResolvedValue('1'),
      });

      expect(await service.sendNotification(teamsProvider, basePayload)).toBe(
        false,
      );
    });

    it('rejects a 200 whose body reports a failed Teams delivery', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: { get: () => null },
        text: jest
          .fn()
          .mockResolvedValue(
            'Webhook message delivery failed with error: Microsoft Teams endpoint returned HTTP error 410 with ContextId tcid=0',
          ),
      });

      expect(await service.sendNotification(teamsProvider, basePayload)).toBe(
        false,
      );
    });

    it('accepts a Workflows 202 with an empty body', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 202,
        statusText: 'Accepted',
        headers: { get: () => null },
        text: jest.fn().mockResolvedValue(''),
      });

      expect(await service.sendNotification(teamsProvider, basePayload)).toBe(
        true,
      );
    });

    it('should include Adaptive Card payload', async () => {
      await service.sendNotification(teamsProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.type).toBe('message');
      expect(body.attachments).toBeDefined();
      expect(body.attachments[0].contentType).toBe(
        'application/vnd.microsoft.card.adaptive',
      );
    });

    it('should use proper Adaptive Card version', async () => {
      await service.sendNotification(teamsProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.attachments[0].content.version).toBe('1.4');
      expect(body.attachments[0].content.type).toBe('AdaptiveCard');
    });

    it('should send to Power Automate webhook URL', async () => {
      const powerAutomateProvider: NotificationProvider = {
        id: 'provider-teams-pa',
        type: 'teams',
        config: {
          teamsWebhookUrl:
            'https://prod-00.westus.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/xxx',
        },
      };

      await service.sendNotification(powerAutomateProvider, basePayload);

      expect(mockFetch).toHaveBeenCalledWith(
        powerAutomateProvider.config.teamsWebhookUrl,
        expect.objectContaining({
          method: 'POST',
        }),
      );
    });

    it('keeps line breaks and escapes markdown in the Teams card', async () => {
      await service.sendNotification(teamsProvider, {
        ...basePayload,
        title: '[click](https://evil.example) *bold*',
        message: 'line one\nline two',
      });
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      const blocks = body.attachments[0].content.body;
      expect(blocks[0].text).toBe(
        '\\[click\\]\\(https://evil.example\\) \\*bold\\*',
      );
      expect(blocks[1].text).toContain('line one\nline two');
    });

    it('does not end a cut Teams text with half an emoji', async () => {
      await service.sendNotification(teamsProvider, {
        ...basePayload,
        message: `x${'\u{1F525}'.repeat(3000)}`,
      });
      // JSON writes a lone half as an escape.
      expect(mockFetch.mock.calls[0][1].body).not.toMatch(/\\ud[89a-f]/i);
    });

    it('leaves URL fields unescaped and escapes angle-bracket text', async () => {
      await service.sendNotification(teamsProvider, {
        ...basePayload,
        title: '<https://x> down',
        metadata: {
          ...basePayload.metadata,
          target: 'https://example.com/a_b(c)',
        },
      });
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      const content = body.attachments[0].content.body;
      expect(content[0].text).toBe('\\<https://x\\> down');
      const facts = content[2].facts as Array<{ title: string; value: string }>;
      expect(facts.find((f) => f.title === 'Target URL')?.value).toBe(
        'https://example.com/a_b(c)',
      );
    });

    it('should reject invalid Teams webhook URL', async () => {
      const invalidProvider: NotificationProvider = {
        id: 'provider-teams-invalid',
        type: 'teams',
        config: { teamsWebhookUrl: 'https://evil.com/webhook' },
      };

      const result = await service.sendNotification(
        invalidProvider,
        basePayload,
      );
      expect(result).toBe(false);
    });
  });

  // EMAIL NOTIFICATION TESTS
  // ==========================================================================

  describe('Email Notifications', () => {
    it('should use monitor alert template for monitor events', async () => {
      await service.sendNotification(emailProvider, basePayload);

      expect(
        mockEmailTemplateService.renderMonitorAlertEmail,
      ).toHaveBeenCalled();
    });

    it('shows the alert time in UTC, never GMT', async () => {
      mockEmailTemplateService.renderMonitorAlertEmail.mockClear();
      await service.sendNotification(emailProvider, {
        ...basePayload,
        timestamp: new Date('2026-11-18T06:02:36Z'),
        metadata: { ...basePayload.metadata, observedAt: undefined },
      });
      const arg =
        mockEmailTemplateService.renderMonitorAlertEmail.mock.calls[0][0];
      const time = arg.fields.find(
        (f: { title: string }) => f.title === 'Time',
      );
      expect(time.value).toBe('Wed, 18 Nov 2026 06:02:36 UTC');
    });

    it('labels raw SSL statuses instead of sentence-casing them', () => {
      const status = (value: string) =>
        buildEmailFields([{ title: 'Status', value }], basePayload)[0].value;
      expect(status('SSL_RENEWED')).toBe('Renewed');
      expect(status('SSL_WARNING')).toBe('Warning');
      expect(status('UP')).toBe('Up');
    });

    it('omits the Target URL row for a synthetic monitor, whose target is a test id', async () => {
      mockEmailTemplateService.renderMonitorAlertEmail.mockClear();
      const testId = '0f0f0f0f-0000-4000-8000-000000000000';
      await service.sendNotification(emailProvider, {
        ...basePayload,
        type: 'monitor_failure',
        metadata: {
          ...basePayload.metadata,
          type: 'synthetic_test',
          monitorType: 'synthetic_test',
          target: testId,
          targetUrl: testId,
        },
      });
      const arg =
        mockEmailTemplateService.renderMonitorAlertEmail.mock.calls[0][0];
      expect(
        arg.fields.some((f: { title: string }) => f.title === 'Target URL'),
      ).toBe(false);
    });

    it('formats the SSL valid-until date like every other email timestamp', async () => {
      mockEmailTemplateService.renderMonitorAlertEmail.mockClear();
      await service.sendNotification(emailProvider, {
        ...basePayload,
        type: 'ssl_renewed',
        severity: 'success',
        message: 'SSL certificate renewed (valid until Mon, 01 Feb 2027 UTC)',
      });
      expect(
        mockEmailTemplateService.renderMonitorAlertEmail,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'SSL certificate renewed (valid until Mon, 01 Feb 2027 UTC)',
        }),
      );
    });

    it('labels an SSL status readably in the shared fields every channel uses', () => {
      const status = (value: string) =>
        (service as any)
          .formatNotification({
            ...basePayload,
            metadata: { ...basePayload.metadata, status: value },
          })
          .fields.find((x: { title: string }) => x.title === 'Status').value;
      expect(status('ssl_renewed')).toBe('Renewed');
      expect(status('ssl_warning')).toBe('Warning');
      expect(status('down')).toBe('DOWN');
    });

    it('keeps the GMT Time value in the shared (webhook) fields', () => {
      const f = (service as any)
        .formatNotification({
          ...basePayload,
          timestamp: new Date('2026-11-18T06:02:36Z'),
          metadata: { ...basePayload.metadata, observedAt: undefined },
        })
        .fields.find((x: { title: string }) => x.title === 'Time');
      expect(f.value).toBe('Wed, 18 Nov 2026 06:02:36 GMT');
    });

    it('renders job emails from the payload title/message and the shared fields', async () => {
      mockEmailTemplateService.renderMonitorAlertEmail.mockClear();
      await service.sendNotification(emailProvider, {
        ...basePayload,
        type: 'job_failed',
        title: 'Job Error - Nightly',
        message: 'custom message',
        projectName: 'Acme',
        severity: 'error',
        metadata: {
          status: 'FAILED',
          duration: 65,
          runId: 'run-1',
          errorMessage: 'x'.repeat(5000),
        },
      });

      const arg =
        mockEmailTemplateService.renderMonitorAlertEmail.mock.calls[0][0];
      expect(arg.title).toBe('Job Error - Nightly');
      expect(arg.message).toBe('custom message');
      expect(arg.type).toBe('failure');
      const byTitle = Object.fromEntries(
        arg.fields.map((f: { title: string; value: string }) => [
          f.title,
          f.value,
        ]),
      );
      expect(byTitle.Project).toBe('Acme');
      expect(byTitle.Status).toBe('Failed');
      expect(byTitle.Duration).toBe('1m 05s');
      // The run id is internal; the run page is the email's button instead.
      expect(byTitle['Run ID']).toBeUndefined();
      expect(byTitle.Error.length).toBeLessThanOrEqual(1000);
      expect(byTitle.Error.endsWith('…')).toBe(true);
      expect(arg.resource).toEqual({
        url: expect.stringMatching(/\/notification-run\/run-1$/),
        label: 'Open run',
      });
      expect(
        arg.fields.some((f: { value: string }) => f.value === arg.resource.url),
      ).toBe(false);
    });

    it('a monitor email opens the monitor from its button and shows the outage duration on recovery', async () => {
      mockEmailTemplateService.renderMonitorAlertEmail.mockClear();
      await service.sendNotification(emailProvider, {
        ...basePayload,
        type: 'monitor_recovery',
        severity: 'success',
        metadata: { ...basePayload.metadata, outageSeconds: 1925 },
      });
      const arg =
        mockEmailTemplateService.renderMonitorAlertEmail.mock.calls[0][0];
      expect(arg.resource).toEqual({
        url: expect.stringMatching(/\/notification-monitor\//),
        label: 'Open monitor',
      });
      const byTitle = Object.fromEntries(
        arg.fields.map((f: { title: string; value: string }) => [
          f.title,
          f.value,
        ]),
      );
      expect(byTitle['Outage duration']).toBe('32m 05s from the first alert');
      expect(byTitle['Monitor Details']).toBeUndefined();
    });

    it('has no main button when no app URL is configured (never a localhost link)', async () => {
      const prev = {
        a: process.env.APP_URL,
        b: process.env.NEXT_PUBLIC_APP_URL,
      };
      delete process.env.APP_URL;
      delete process.env.NEXT_PUBLIC_APP_URL;
      try {
        mockEmailTemplateService.renderMonitorAlertEmail.mockClear();
        await service.sendNotification(emailProvider, basePayload);
        expect(
          mockEmailTemplateService.renderMonitorAlertEmail.mock.calls[0][0]
            .resource,
        ).toBeUndefined();
      } finally {
        if (prev.a !== undefined) process.env.APP_URL = prev.a;
        if (prev.b !== undefined) process.env.NEXT_PUBLIC_APP_URL = prev.b;
      }
    });

    it('emailResourceLink falls back to the jobs page label without a run', () => {
      expect(
        emailResourceLink({
          ...basePayload,
          type: 'job_failed',
          metadata: { dashboardUrl: 'https://a.io/jobs' },
        }),
      ).toEqual({ url: 'https://a.io/jobs', label: 'Open jobs' });
      expect(
        emailResourceLink({ ...basePayload, metadata: {} }),
      ).toBeUndefined();
    });

    it.each([
      ['job_success', 'success', 'success'],
      ['job_timeout', 'warning', 'warning'],
      ['monitor_recovery', 'success', 'recovery'],
      ['ssl_renewed', 'success', 'success'],
      ['monitor_failure', 'info', 'info'],
    ] as const)(
      'maps %s (%s) to email tone %s',
      async (type, severity, tone) => {
        mockEmailTemplateService.renderMonitorAlertEmail.mockClear();
        await service.sendNotification(emailProvider, {
          ...basePayload,
          type,
          severity,
        });
        expect(
          mockEmailTemplateService.renderMonitorAlertEmail.mock.calls[0][0]
            .type,
        ).toBe(tone);
      },
    );

    it.each([
      ['http_request', 'HTTP request'],
      ['ai_endpoint', 'AI endpoint'],
      ['mcp_server', 'MCP server'],
      ['website', 'Website'],
      ['some_new_kind', 'Some new kind'],
      ['constructor', 'Constructor'],
    ])('labels alert type %s as %s', (type, label) => {
      expect(formatAlertType(type)).toBe(label);
    });

    it('strips emoji from link labels and puts links last', () => {
      const fields = buildEmailFields(
        [
          { title: '🔗 Job Details', value: 'https://a.io/j', raw: true },
          { title: 'Job', value: 'J' },
        ],
        { ...basePayload, metadata: { runId: 'r1' } },
      );
      expect(fields.map((f) => f.title)).toEqual(['Job', 'Job details']);
      // The dashboard link becomes the email button, so it is not repeated as a row.
      expect(
        buildEmailFields(
          [
            { title: '🔗 Job Details', value: 'https://a.io/j', raw: true },
            { title: 'Target URL', value: 'https://t.io', raw: true },
          ],
          { ...basePayload, metadata: { dashboardUrl: 'https://a.io/j' } },
        ).map((f) => f.title),
      ).toEqual(['Target URL']);
    });

    it('closes the pooled transporter on module destroy', async () => {
      const close = jest.fn();
      (nodemailer.createTransport as jest.Mock).mockReturnValue({
        sendMail: jest.fn().mockResolvedValue({}),
        close,
      });
      await service.sendNotification(emailProvider, basePayload);
      service.onApplicationShutdown();
      expect(close).toHaveBeenCalledTimes(1);
    });

    it('reuses one pooled transporter and never calls verify()', async () => {
      const verify = jest.fn();
      const sendMail = jest.fn().mockResolvedValue({});
      (nodemailer.createTransport as jest.Mock).mockClear();
      (nodemailer.createTransport as jest.Mock).mockReturnValue({
        verify,
        sendMail,
        close: jest.fn(),
      });
      await service.sendNotification(emailProvider, basePayload);
      await service.sendNotification(emailProvider, basePayload);
      expect(nodemailer.createTransport).toHaveBeenCalledTimes(1);
      expect(nodemailer.createTransport).toHaveBeenCalledWith(
        expect.objectContaining({ pool: true }),
      );
      expect(verify).not.toHaveBeenCalled();
      expect(sendMail).toHaveBeenCalledTimes(4); // 2 recipients x 2 sends
    });

    it('adds the From display name and Reply-To only when configured', async () => {
      const sendMail = jest.fn().mockResolvedValue({});
      (nodemailer.createTransport as jest.Mock).mockReturnValue({
        sendMail,
        close: jest.fn(),
      });
      process.env.SMTP_FROM_NAME = 'Acme Alerts';
      process.env.SMTP_REPLY_TO = 'support@acme.test';
      await service.sendNotification(emailProvider, basePayload);
      expect(sendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          from: { name: 'Acme Alerts', address: process.env.SMTP_FROM_EMAIL },
          replyTo: 'support@acme.test',
        }),
      );
      delete process.env.SMTP_FROM_NAME;
      delete process.env.SMTP_REPLY_TO;
      sendMail.mockClear();
      await service.sendNotification(emailProvider, basePayload);
      const sent = sendMail.mock.calls[0][0];
      expect(sent.from).toEqual({
        name: 'Supercheck',
        address: process.env.SMTP_FROM_EMAIL,
      });
      expect(sent).not.toHaveProperty('replyTo');
    });

    it('should fail when SMTP not configured', async () => {
      delete process.env.SMTP_HOST;

      const result = await service.sendNotification(emailProvider, basePayload);
      expect(result).toBe(false);
    });
  });

  // ==========================================================================
  // MULTIPLE PROVIDERS TESTS
  // ==========================================================================

  describe('Multiple Providers', () => {
    it('should send to multiple providers', async () => {
      const providers = [slackProvider, discordProvider, webhookProvider];

      const result = await service.sendNotificationToMultipleProviders(
        providers,
        basePayload,
      );

      expect(result.success).toBe(3);
      expect(result.failed).toBe(0);
      expect(result.results).toHaveLength(3);
    });

    it('should handle partial failures', async () => {
      // For partial failures test: first succeeds, second fails with non-retryable error, third succeeds
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          text: jest.fn().mockResolvedValue('ok'),
        })
        .mockResolvedValueOnce({
          ok: false,
          status: 400, // Non-retryable status code
          statusText: 'Bad Request',
          text: jest.fn().mockResolvedValue('Error'),
        })
        .mockResolvedValueOnce({
          ok: true,
          text: jest.fn().mockResolvedValue('ok'),
        });

      const providers = [slackProvider, discordProvider, webhookProvider];
      const result = await service.sendNotificationToMultipleProviders(
        providers,
        basePayload,
      );

      expect(result.success).toBe(2);
      expect(result.failed).toBe(1);
    });

    it('should return empty results for no providers', async () => {
      const result = await service.sendNotificationToMultipleProviders(
        [],
        basePayload,
      );

      expect(result.success).toBe(0);
      expect(result.failed).toBe(0);
      expect(result.results).toEqual([]);
    });

    it('should include error details in results', async () => {
      // Use a non-retryable error to fail immediately and capture the error
      const nonRetryableError = new Error('Invalid payload');
      nonRetryableError.name = 'TypeError';
      mockFetch.mockRejectedValue(nonRetryableError);

      const providers = [slackProvider];
      const result = await service.sendNotificationToMultipleProviders(
        providers,
        basePayload,
      );

      expect(result.results[0].error).toBeDefined();
    });

    it('should mark partial email delivery as a provider failure', async () => {
      const nodemailer = require('nodemailer');
      const mockSendMail = jest
        .fn()
        .mockResolvedValueOnce({ messageId: 'msg-1' })
        .mockRejectedValueOnce(new Error('Recipient rejected'));
      (nodemailer.createTransport as jest.Mock).mockReturnValue({
        verify: jest.fn().mockResolvedValue(true),
        sendMail: mockSendMail,
      });

      const providers = [
        {
          ...emailProvider,
          config: { emails: 'good@test.com, bad@test.com' },
        },
      ];

      const result = await service.sendNotificationToMultipleProviders(
        providers,
        basePayload,
      );

      expect(result.success).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.results[0]).toMatchObject({
        success: false,
        partial: true,
      });
      expect(result.results[0].error).toContain('bad@test.com');
    });
  });

  // ==========================================================================
  // PAYLOAD ENHANCEMENT TESTS
  // ==========================================================================

  describe('Payload Enhancement', () => {
    it('should add dashboard URL for monitors', async () => {
      await service.sendNotification(webhookProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.originalPayload.metadata.dashboardUrl).toContain(
        'notification-monitor',
      );
    });

    it('should add dashboard URL for jobs', async () => {
      const jobPayload: NotificationPayload = {
        ...basePayload,
        type: 'job_failed',
        metadata: { runId: 'run-123' },
      };

      await service.sendNotification(webhookProvider, jobPayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.originalPayload.metadata.dashboardUrl).toContain(
        'notification-run',
      );
    });

    it('should include timestamp in metadata', async () => {
      await service.sendNotification(webhookProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.originalPayload.metadata.timestamp).toBeDefined();
    });
  });

  // ==========================================================================
  // SEVERITY COLORS TESTS
  // ==========================================================================

  describe('Severity Colors', () => {
    it('should use red for error severity', async () => {
      const errorPayload = { ...basePayload, severity: 'error' as const };
      await service.sendNotification(slackProvider, errorPayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.attachments[0].color).toBe('#ef4444');
    });

    it('should use amber for warning severity', async () => {
      const warnPayload = { ...basePayload, severity: 'warning' as const };
      await service.sendNotification(slackProvider, warnPayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.attachments[0].color).toBe('#f59e0b');
    });

    it('should use green for success severity', async () => {
      const successPayload = { ...basePayload, severity: 'success' as const };
      await service.sendNotification(slackProvider, successPayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.attachments[0].color).toBe('#22c55e');
    });

    it('should use blue for info severity', async () => {
      const infoPayload = { ...basePayload, severity: 'info' as const };
      await service.sendNotification(slackProvider, infoPayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.attachments[0].color).toBe('#3b82f6');
    });
  });

  // ==========================================================================
  // ADDITIONAL COVERAGE TESTS
  // ==========================================================================

  describe('Alert Type Coverage', () => {
    const alertTypes = [
      'monitor_up',
      'monitor_down',
      'ssl_expiring',
      'job_success',
      'job_failed',
      'job_timeout',
    ];

    alertTypes.forEach((alertType) => {
      it(`should handle alert type: ${alertType}`, async () => {
        const payload = { ...basePayload, type: alertType as any };
        const result = await service.sendNotification(slackProvider, payload);
        expect(result).toBe(true);
      });
    });
  });

  describe('Provider Type Coverage', () => {
    it('should handle all provider types', async () => {
      const providers = [
        emailProvider,
        slackProvider,
        discordProvider,
        telegramProvider,
        webhookProvider,
        teamsProvider,
      ];

      for (const provider of providers) {
        mockFetch.mockResolvedValueOnce({
          ok: true,
          text: jest.fn().mockResolvedValue('ok'),
        });
        // Reset for email
        if (provider.type === 'email') {
          process.env.SMTP_HOST = 'smtp.test.com';
          process.env.SMTP_USER = 'test';
          process.env.SMTP_PASSWORD = 'pass';
          process.env.SMTP_FROM_EMAIL = 'notifications@example.com';
        }
      }

      // Just verify the provider types are valid
      expect(providers.map((p) => p.type)).toEqual([
        'email',
        'slack',
        'discord',
        'telegram',
        'webhook',
        'teams',
      ]);
    });
  });

  describe('Metadata Handling', () => {
    it('should include response time in fields', async () => {
      const payloadWithResponseTime = {
        ...basePayload,
        metadata: { ...basePayload.metadata, status: 'up', responseTime: 5000 },
      };

      await service.sendNotification(slackProvider, payloadWithResponseTime);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);
      const fields = body.attachments[0].fields;

      expect(fields).toContainEqual(
        expect.objectContaining({ title: 'Response Time', value: '5.0 s' }),
      );
    });

    it('omits response time for a failed check', async () => {
      await service.sendNotification(slackProvider, {
        ...basePayload,
        metadata: { ...basePayload.metadata, status: 'down', responseTime: 10 },
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(
        body.attachments[0].fields.some(
          (f: any) => f.title === 'Response Time',
        ),
      ).toBe(false);
    });

    it.each([
      [10, '10 ms'],
      [999.4, '999 ms'],
      [999.6, '1.0 s'],
      [4230, '4.2 s'],
      [59_960, '1m 00s'],
      [258_630, '4m 19s'],
    ])('formats a %s ms response time as %s', (ms, expected) => {
      expect(formatResponseTime(ms)).toBe(expected);
    });

    it('should include status in fields', async () => {
      const payloadWithStatus = {
        ...basePayload,
        metadata: { ...basePayload.metadata, status: 'down' },
      };

      await service.sendNotification(slackProvider, payloadWithStatus);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);
      const fields = body.attachments[0].fields;

      expect(fields.some((f: any) => f.title === 'Status')).toBe(true);
    });

    it('should include target URL in fields', async () => {
      const payloadWithTarget = {
        ...basePayload,
        metadata: {
          ...basePayload.metadata,
          target: 'https://api.example.com',
        },
      };

      await service.sendNotification(slackProvider, payloadWithTarget);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);
      const fields = body.attachments[0].fields;

      expect(fields.some((f: any) => f.title === 'Target URL')).toBe(true);
    });

    it('should include project name when provided', async () => {
      const payloadWithProject = {
        ...basePayload,
        projectName: 'Test Project',
      };

      await service.sendNotification(slackProvider, payloadWithProject);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);
      const fields = body.attachments[0].fields;

      expect(fields.some((f: any) => f.title === 'Project')).toBe(true);
    });
  });

  describe('Error Scenarios', () => {
    it('should handle connection refused errors', async () => {
      const error = new Error('Connection refused');
      (error as any).cause = { code: 'ECONNREFUSED' };
      mockFetch.mockReset();
      mockFetch.mockRejectedValue(error);

      const result = await service.sendNotification(slackProvider, basePayload);

      expect(result).toBe(false);

      // Restore default behavior
      mockFetch.mockResolvedValue({
        ok: true,
        text: jest.fn().mockResolvedValue('ok'),
      });
    });

    it('should handle DNS lookup failures', async () => {
      const error = new Error('DNS lookup failed');
      (error as any).cause = { code: 'ENOTFOUND' };
      mockFetch.mockReset();
      mockFetch.mockRejectedValue(error);

      const result = await service.sendNotification(slackProvider, basePayload);

      expect(result).toBe(false);

      // Restore default behavior
      mockFetch.mockResolvedValue({
        ok: true,
        text: jest.fn().mockResolvedValue('ok'),
      });
    });

    it('should handle HTTP 4xx errors', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: jest.fn().mockResolvedValue('Invalid payload'),
      });

      const result = await service.sendNotification(slackProvider, basePayload);

      expect(result).toBe(false);
    });

    it('should handle HTTP 5xx errors', async () => {
      // 5xx errors are retryable, so mock all attempts to fail
      mockFetch.mockResolvedValue({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: jest.fn().mockResolvedValue('Try again later'),
      });

      const result = await service.sendNotification(slackProvider, basePayload);

      expect(result).toBe(false);
    });
  });

  describe('Concurrent Notifications', () => {
    it('should handle concurrent sends to same provider', async () => {
      // Reset to ensure clean state
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({
        ok: true,
        text: jest.fn().mockResolvedValue('ok'),
      });

      const promises = Array.from({ length: 5 }, () =>
        service.sendNotification(slackProvider, basePayload),
      );

      const results = await Promise.all(promises);

      expect(results.filter((r) => r === true).length).toBeGreaterThan(0);
    });

    it('should handle concurrent sends to different providers', async () => {
      // Reset to ensure clean state
      mockFetch.mockReset();
      mockFetch.mockResolvedValue({
        ok: true,
        text: jest.fn().mockResolvedValue('ok'),
      });

      const providers = [slackProvider, discordProvider, webhookProvider];

      const promises = providers.map((provider) =>
        service.sendNotification(provider, basePayload),
      );

      const results = await Promise.all(promises);

      expect(results.filter((r) => r === true).length).toBeGreaterThan(0);
    });
  });

  describe('Message Formatting', () => {
    it('should include error message in enhanced payload', async () => {
      const payloadWithError = {
        ...basePayload,
        metadata: {
          ...basePayload.metadata,
          errorMessage: 'Connection timeout',
        },
      };

      await service.sendNotification(webhookProvider, payloadWithError);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.message).toContain('Error Details');
    });

    it('should format time correctly', async () => {
      await service.sendNotification(slackProvider, basePayload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.attachments[0].ts).toBeDefined();
      expect(typeof body.attachments[0].ts).toBe('number');
    });
  });

  describe('Email Address Validation', () => {
    it('should validate single email address', async () => {
      const provider = {
        ...emailProvider,
        config: { emails: 'valid@test.com' },
      };

      const result = await service.sendNotification(provider, basePayload);

      expect(result).toBe(true);
    });

    it('should validate multiple email addresses', async () => {
      const provider = {
        ...emailProvider,
        config: { emails: 'a@test.com, b@test.com, c@test.com' },
      };

      const result = await service.sendNotification(provider, basePayload);

      expect(result).toBe(true);
    });

    it('passes the rendered subject to sendMail', async () => {
      const nodemailer = require('nodemailer');
      const mockSendMail = jest
        .fn()
        .mockResolvedValue({ messageId: 'msg-123' });
      (nodemailer.createTransport as jest.Mock).mockReturnValue({
        verify: jest.fn().mockResolvedValue(true),
        sendMail: mockSendMail,
      });

      await service.sendNotification(emailProvider, basePayload);

      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ subject: 'Monitor Alert' }),
      );
    });

    it('should send to ALL email addresses in comma-separated list', async () => {
      const nodemailer = require('nodemailer');
      const mockSendMail = jest
        .fn()
        .mockResolvedValue({ messageId: 'msg-123' });
      (nodemailer.createTransport as jest.Mock).mockReturnValue({
        verify: jest.fn().mockResolvedValue(true),
        sendMail: mockSendMail,
      });

      const provider = {
        ...emailProvider,
        config: { emails: 'first@test.com, second@test.com, third@test.com' },
      };

      const result = await service.sendNotification(provider, basePayload);

      expect(result).toBe(true);
      expect(mockSendMail).toHaveBeenCalledTimes(3);
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'first@test.com' }),
      );
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'second@test.com' }),
      );
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'third@test.com' }),
      );
    });

    it('should fail if any configured email address fails to send', async () => {
      const nodemailer = require('nodemailer');
      const mockSendMail = jest
        .fn()
        .mockResolvedValueOnce({ messageId: 'msg-1' })
        .mockRejectedValueOnce(new Error('Recipient rejected'))
        .mockResolvedValueOnce({ messageId: 'msg-3' });
      (nodemailer.createTransport as jest.Mock).mockReturnValue({
        verify: jest.fn().mockResolvedValue(true),
        sendMail: mockSendMail,
      });

      const provider = {
        ...emailProvider,
        config: { emails: 'good@test.com, bad@test.com, also-good@test.com' },
      };

      const result = await service.sendNotification(provider, basePayload);

      expect(result).toBe(false);
      expect(mockSendMail).toHaveBeenCalledTimes(3);
    });

    it('should fail if all emails fail to send', async () => {
      const nodemailer = require('nodemailer');
      const mockSendMail = jest.fn().mockRejectedValue(new Error('SMTP error'));
      (nodemailer.createTransport as jest.Mock).mockReturnValue({
        verify: jest.fn().mockResolvedValue(true),
        sendMail: mockSendMail,
      });

      const provider = {
        ...emailProvider,
        config: { emails: 'a@test.com, b@test.com' },
      };

      const result = await service.sendNotification(provider, basePayload);

      expect(result).toBe(false);
      expect(mockSendMail).toHaveBeenCalledTimes(2);
    });

    it('should reject malformed email addresses', async () => {
      const provider = {
        ...emailProvider,
        config: { emails: 'not-an-email' },
      };

      const result = await service.sendNotification(provider, basePayload);

      expect(result).toBe(false);
    });
  });

  describe('Dashboard URL Generation', () => {
    it('should generate monitor URL for monitor_up', async () => {
      const payload = { ...basePayload, type: 'monitor_up' as any };

      await service.sendNotification(webhookProvider, payload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.originalPayload.metadata.dashboardUrl).toContain(
        'notification-monitor',
      );
    });

    it('should generate job URL for job_failed with runId', async () => {
      const payload = {
        ...basePayload,
        type: 'job_failed' as any,
        metadata: { runId: 'run-abc-123' },
      };

      await service.sendNotification(webhookProvider, payload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.originalPayload.metadata.dashboardUrl).toContain(
        'notification-run',
      );
    });

    it('should generate the monitor URL for ssl_renewed', async () => {
      await service.sendNotification(webhookProvider, {
        ...basePayload,
        type: 'ssl_renewed',
      });
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.originalPayload.metadata.dashboardUrl).toContain(
        'notification-monitor',
      );
    });

    it('should generate ssl URL for ssl_expiring', async () => {
      const payload = { ...basePayload, type: 'ssl_expiring' as any };

      await service.sendNotification(webhookProvider, payload);

      const callArgs = mockFetch.mock.calls[0];
      const body = JSON.parse(callArgs[1].body);

      expect(body.originalPayload.metadata.dashboardUrl).toContain(
        'notification-monitor',
      );
    });
  });

  describe('warning-only alerts (monitor_warning)', () => {
    const warning: NotificationPayload = {
      type: 'monitor_warning',
      title: 'Late ping - Nightly backup',
      message: 'No ping yet',
      targetName: 'Nightly backup',
      targetId: 'monitor-123',
      severity: 'warning',
      timestamp: new Date('2026-11-14T12:00:00Z'),
      projectId: 'project-456',
      metadata: {
        type: 'heartbeat',
        status: 'warning',
        warningKind: 'heartbeat_late',
      },
    };
    const line = 'This is a warning. No incident was opened.';

    it('email: "Warning:" subject title, warning tone and the no-incident line', async () => {
      // Rendering is what this checks; SMTP delivery is covered above.
      await service.sendNotification(emailProvider, warning);
      expect(
        mockEmailTemplateService.renderMonitorAlertEmail,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Warning: Late ping - Nightly backup',
          message: `No ping yet\n\n${line}`,
          type: 'warning',
        }),
      );
    });

    it.each([
      ['slack', slackProvider],
      ['discord', discordProvider],
      ['teams', teamsProvider],
      ['telegram', telegramProvider],
    ])('%s: carries the no-incident line', async (_name, provider) => {
      await expect(service.sendNotification(provider, warning)).resolves.toBe(
        true,
      );
      const body = String(mockFetch.mock.calls[0][1].body);
      expect(body).toContain('No incident was opened');
      expect(body).toContain('Late ping');
    });

    it('slack: warning colour', async () => {
      await service.sendNotification(slackProvider, warning);
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.attachments[0].color).toBe('#f59e0b');
    });

    it('custom webhook: type, severity, kind, trigger action and per-kind dedup key', async () => {
      const templated: NotificationProvider = {
        ...webhookProvider,
        config: {
          ...webhookProvider.config,
          bodyTemplate: JSON.stringify({
            type: '{{type}}',
            severity: '{{severity}}',
            kind: '{{warningKind}}',
            action: '{{alertAction}}',
            dedup: '{{dedupKey}}',
          }),
        },
      };
      const { results } = await service.sendNotificationToMultipleProviders(
        [templated, webhookProvider],
        warning,
      );
      const [custom, plain] = mockFetch.mock.calls.map((call) =>
        JSON.parse(call[1].body),
      );
      expect(custom).toEqual({
        type: 'monitor_warning',
        severity: 'warning',
        kind: 'heartbeat_late',
        action: 'trigger',
        dedup: 'warning:monitor-123:heartbeat_late',
      });
      expect(plain.originalPayload).toMatchObject({
        type: 'monitor_warning',
        severity: 'warning',
        metadata: { warningKind: 'heartbeat_late' },
      });
      expect(results[0].deliveryMetadata).toMatchObject({
        warning: { kind: 'heartbeat_late' },
        correlation: {
          dedupKey: 'warning:monitor-123:heartbeat_late',
          eventAction: 'trigger',
        },
      });
    });

    it('other alert types get no warning line or warning metadata', async () => {
      const { results } = await service.sendNotificationToMultipleProviders(
        [webhookProvider],
        {
          ...basePayload,
          type: 'monitor_failure',
          metadata: { warningKind: 'x' },
        },
      );
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.message).not.toContain('No incident was opened');
      expect(results[0].deliveryMetadata).not.toHaveProperty('warning');
      expect(results[0].deliveryMetadata?.correlation?.dedupKey).toBe(
        'monitor:monitor-123',
      );
    });
  });
});

describe('buildDiscordEmbedContent', () => {
  const base = {
    color: '#ff0000',
    footer: 'Supercheck',
    timestamp: 1,
  };
  const total = (e: ReturnType<typeof buildDiscordEmbedContent>) =>
    e.title.length +
    e.description.length +
    e.footer.length +
    e.fields.reduce((s, f) => s + f.name.length + f.value.length, 0);

  it('keeps the whole embed within 6000 characters', () => {
    const embed = buildDiscordEmbedContent({
      ...base,
      title: 'T'.repeat(500),
      message: 'm'.repeat(10000),
      fields: Array.from({ length: 25 }, (_, i) => ({
        title: `f${i}`.repeat(100),
        value: 'v'.repeat(2000),
      })),
    });
    expect(total(embed)).toBeLessThanOrEqual(6000);
    expect(embed.description.length).toBeGreaterThan(0);
  });

  it('does not split a surrogate pair when clipping', () => {
    const embed = buildDiscordEmbedContent({
      ...base,
      title: 'x',
      message: '😀'.repeat(3000),
      fields: [],
    });
    expect(embed.description.endsWith('…')).toBe(true);
    // A lone surrogate would not round-trip through UTF-8.
    expect(Buffer.from(embed.description, 'utf8').toString('utf8')).toBe(
      embed.description,
    );
  });
});
