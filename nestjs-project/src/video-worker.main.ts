import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { VideoWorkerRunner } from './videos/video-worker.runner';
import { VideoWorkerModule } from './videos/video-worker.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(VideoWorkerModule);
  app.enableShutdownHooks();
  const worker = app.get(VideoWorkerRunner);
  try {
    await worker.start();
  } catch (error) {
    await app.close();
    throw error;
  }
}

void bootstrap().catch((error: unknown) => {
  const logger = new Logger('VideoWorkerBootstrap');
  logger.error(
    'Video worker failed to start',
    error instanceof Error ? error.stack : undefined,
  );
  process.exitCode = 1;
});
