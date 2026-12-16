import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { Logger } from 'nestjs-pino';
import { startPrivateAgentRunner } from './private-agent/private-agent-runner';

import { assertSecretKeyUsable } from './common/security/secret-crypto';
import { isCloudWorkerRuntime } from './common/runtime-mode';
import { initSentry } from './common/sentry-reporter';
import { scrubString } from './common/sentry-scrub';

async function bootstrap() {
  // No-op unless SENTRY_DSN is set and SELF_HOSTED is not true.
  initSentry();
  // Cloud production must not boot on the compose placeholder key.
  if (isCloudWorkerRuntime()) assertSecretKeyUsable();
  // Create the application with buffer logs until logger is ready
  const app = await NestFactory.create(AppModule, {
    bufferLogs: true,
    // Without this Nest logs the raw error and exits itself, before exitOnStartupFailure can scrub it.
    abortOnError: false,
    // Nest logs a failed create raw before rejecting; pino takes over below once the app exists.
    logger: false,
  });

  // Use Pino logger for the entire application
  app.useLogger(app.get(Logger));

  // Without this, Nest never installs SIGTERM/SIGINT listeners and every
  // onModuleDestroy hook (queue workers, heartbeat, redis, executors) is skipped.
  app.enableShutdownHooks();

  // Start the server
  const port = process.env.PORT ?? 8000;
  await app.listen(port);

  // Log startup message using Pino
  const logger = app.get(Logger);
  logger.log(`Worker service running on port ${port}`, 'Bootstrap');
  // Optional so an upgraded remote worker still boots, but without them encrypted alert channels and
  // secret variables cannot be used, and alert links point at localhost.
  for (const name of ['SECRET_ENCRYPTION_KEY', 'APP_URL']) {
    if (!process.env[name]?.trim()) {
      logger.warn(
        `${name} is not set; copy it from the main server's .env`,
        'Bootstrap',
      );
    }
  }
}
// Message only, scrubbed: a startup error can quote a connection string and its password.
function exitOnStartupFailure(error: unknown): void {
  // An AggregateError (every address refused) has an empty message, so fall back to its name.
  const message =
    error instanceof Error ? error.message || error.name : String(error);
  console.error(`Worker failed to start: ${scrubString(message)}`);
  process.exit(1);
}

const start =
  process.env.SUPERCHECK_RUNTIME_MODE === 'private-agent'
    ? startPrivateAgentRunner
    : bootstrap;
start().catch(exitOnStartupFailure);
