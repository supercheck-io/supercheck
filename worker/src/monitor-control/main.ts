import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { MonitorControlRootModule } from './monitor-control-root.module';
import { scrubString } from '../common/sentry-scrub';

/**
 * Control-plane entrypoint: closes monitor check cycles and owns their notification.
 * Runs from the existing worker image with `node dist/src/monitor-control/main.js`.
 * It starts no execution consumers, regional queue workers or cleanup timers.
 */
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(
    MonitorControlRootModule,
    // logger off until pino takes over: Nest would print a failed start raw, connection string and password included.
    { bufferLogs: true, abortOnError: false, logger: false },
  );
  app.useLogger(app.get(Logger));
  // SIGTERM lets the processor finish its in-flight closure transaction before exit.
  app.enableShutdownHooks();
}

bootstrap().catch((error: unknown) => {
  const message =
    error instanceof Error ? error.message || error.name : String(error);
  console.error(`Monitor control failed to start: ${scrubString(message)}`);
  process.exit(1);
});
