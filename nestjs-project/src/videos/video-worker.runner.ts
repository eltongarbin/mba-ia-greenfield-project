import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  VideoProcessingLeaseLostException,
  VideoProcessingResultInvalidException,
} from './exceptions/video-domain.exceptions';
import {
  ClaimedVideoProcessingJob,
  VideoProcessingJobsService,
} from './video-processing-jobs.service';
import {
  VideoMediaProcessingError,
  VideoMediaProcessingService,
} from './video-media-processing.service';
import { VideoUploadSessionReconciliationService } from './video-upload-session-reconciliation.service';
import {
  VIDEO_WORKER_LEASE_RENEWAL_INTERVAL_MS,
  VIDEO_WORKER_POLL_INTERVAL_MS,
  VIDEO_WORKER_RECONCILIATION_INTERVAL_MS,
} from './video-worker.constants';

const UNEXPECTED_PROCESSING_ERROR_CODE = 'PROCESSING_UNEXPECTED_ERROR';
const INVALID_PROCESSING_SOURCE_ERROR_CODE = 'PROCESSING_SOURCE_INVALID';

interface LeaseHeartbeat {
  stop(): Promise<void>;
  wasLost(): boolean;
}

@Injectable()
export class VideoWorkerRunner implements BeforeApplicationShutdown {
  private readonly logger = new Logger(VideoWorkerRunner.name);
  private readonly workerId = `${hostname()}-${randomUUID()}`;
  private readonly shutdownController = new AbortController();
  private startPromise: Promise<void> | undefined;
  private loopPromise: Promise<void> | undefined;
  private activeJobAbortController: AbortController | undefined;

  constructor(
    private readonly jobs: VideoProcessingJobsService,
    private readonly mediaProcessor: VideoMediaProcessingService,
    private readonly sessionReconciliation: VideoUploadSessionReconciliationService,
  ) {}

  start(): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = this.startWorker();
    }
    return this.startPromise;
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.shutdownController.abort();
    this.activeJobAbortController?.abort();
    try {
      await this.startPromise;
    } catch (error) {
      this.logger.error(
        'Video worker startup did not complete before shutdown',
        this.errorStack(error),
      );
    }
    await this.loopPromise;
  }

  private async startWorker(): Promise<void> {
    const shutdownSignal = this.shutdownController.signal;
    if (shutdownSignal.aborted) {
      return;
    }

    try {
      await this.mediaProcessor.verifyMediaTools(shutdownSignal);
    } catch (error) {
      if (shutdownSignal.aborted) {
        return;
      }
      throw error;
    }

    if (!shutdownSignal.aborted) {
      this.loopPromise = this.runLoop();
    }
  }

  private async runLoop(): Promise<void> {
    let nextReconciliationAt = 0;
    const shutdownSignal = this.shutdownController.signal;

    while (!shutdownSignal.aborted) {
      if (Date.now() >= nextReconciliationAt) {
        nextReconciliationAt =
          Date.now() + VIDEO_WORKER_RECONCILIATION_INTERVAL_MS;
        try {
          await this.sessionReconciliation.reconcileExpiredSessions();
        } catch (error) {
          this.logger.error(
            'Video upload-session reconciliation failed',
            this.errorStack(error),
          );
        }
      }

      if (shutdownSignal.aborted) {
        break;
      }

      let job: ClaimedVideoProcessingJob | null;
      try {
        job = await this.jobs.claimNext(this.workerId);
      } catch (error) {
        this.logger.error(
          'Failed to claim a video processing job',
          this.errorStack(error),
        );
        await this.wait(VIDEO_WORKER_POLL_INTERVAL_MS, shutdownSignal);
        continue;
      }

      if (shutdownSignal.aborted) {
        if (job) {
          await this.releaseUnstartedClaim(job);
        }
        break;
      }
      if (!job) {
        await this.wait(VIDEO_WORKER_POLL_INTERVAL_MS, shutdownSignal);
        continue;
      }

      await this.processJob(job);
    }
  }

  private async processJob(job: ClaimedVideoProcessingJob): Promise<void> {
    const jobAbortController = new AbortController();
    this.activeJobAbortController = jobAbortController;
    const heartbeat = this.startLeaseHeartbeat(job, jobAbortController);
    let processingError: unknown;
    let mediaProcessingStarted = false;

    let stage = 'source_acquisition';
    try {
      this.logger.log(`Video processing job ${job.id} stage ${stage} started`);
      const source = await this.jobs.getClaimedVideoSource(job, this.workerId);
      this.logger.log(
        `Video processing job ${job.id} stage ${stage} completed`,
      );

      if (jobAbortController.signal.aborted) {
        throw new VideoMediaProcessingError(
          'WORKER_ABORTED',
          true,
          'Video processing was aborted before media processing started',
        );
      }

      stage = 'media_processing';
      mediaProcessingStarted = true;
      this.logger.log(`Video processing job ${job.id} stage ${stage} started`);
      const metadata = await this.mediaProcessor.process(
        source,
        jobAbortController.signal,
        job.id,
      );
      this.logger.log(
        `Video processing job ${job.id} stage ${stage} completed`,
      );

      if (!jobAbortController.signal.aborted) {
        stage = 'final_lease_renewal';
        this.logger.log(
          `Video processing job ${job.id} stage ${stage} started`,
        );
        await this.jobs.renewLease(job.id, this.workerId);
        this.logger.log(
          `Video processing job ${job.id} stage ${stage} completed`,
        );

        stage = 'database_completion';
        this.logger.log(
          `Video processing job ${job.id} stage ${stage} started`,
        );
        await this.jobs.completeSuccessfully(job.id, this.workerId, metadata);
        this.logger.log(
          `Video processing job ${job.id} stage ${stage} completed`,
        );
        this.logger.log(`Video processing job ${job.id} completed`);
      }
    } catch (error) {
      processingError = error;
    } finally {
      await heartbeat.stop();
      this.activeJobAbortController = undefined;
    }

    if (!processingError) {
      return;
    }
    if (jobAbortController.signal.aborted || heartbeat.wasLost()) {
      if (
        jobAbortController.signal.aborted &&
        !heartbeat.wasLost() &&
        !mediaProcessingStarted
      ) {
        await this.releaseUnstartedClaim(job);
        return;
      }
      this.logger.warn(
        `Leaving video processing job ${job.id} for lease recovery after worker shutdown or lease loss`,
      );
      return;
    }

    const failure = this.classifyProcessingError(processingError);
    this.logger.error(
      `Video processing job ${job.id} failed during ${stage} with ${failure.errorCode}`,
      this.errorStack(processingError),
    );

    try {
      await this.jobs.renewLease(job.id, this.workerId);
      await this.jobs.fail(
        job.id,
        this.workerId,
        failure.errorCode,
        failure.retryable,
      );
    } catch (error) {
      this.logger.warn(
        `Could not finalize video processing job ${job.id}; its lease will be recovered`,
      );
      this.logger.debug(this.errorStack(error));
    }
  }

  private async releaseUnstartedClaim(
    job: ClaimedVideoProcessingJob,
  ): Promise<void> {
    try {
      const released = await this.jobs.releaseUnstartedClaim(
        job.id,
        this.workerId,
        job.attempt_count,
      );
      if (released) {
        this.logger.log(
          `Released unstarted video processing job ${job.id} during shutdown`,
        );
        return;
      }
      this.logger.warn(
        `Could not release unstarted video processing job ${job.id}; its lease will be recovered`,
      );
    } catch (error) {
      this.logger.warn(
        `Could not release unstarted video processing job ${job.id}; its lease will be recovered`,
      );
      this.logger.debug(this.errorStack(error));
    }
  }

  private startLeaseHeartbeat(
    job: ClaimedVideoProcessingJob,
    jobAbortController: AbortController,
  ): LeaseHeartbeat {
    const heartbeatController = new AbortController();
    let leaseLost = false;
    this.logger.debug(
      `Video processing job ${job.id} stage lease_heartbeat started`,
    );
    const heartbeatPromise = (async (): Promise<void> => {
      while (!heartbeatController.signal.aborted) {
        await this.wait(
          VIDEO_WORKER_LEASE_RENEWAL_INTERVAL_MS,
          heartbeatController.signal,
        );
        if (heartbeatController.signal.aborted) {
          return;
        }

        try {
          this.logger.debug(
            `Video processing job ${job.id} stage lease_renewal started`,
          );
          await this.jobs.renewLease(job.id, this.workerId);
          this.logger.debug(
            `Video processing job ${job.id} stage lease_renewal completed`,
          );
        } catch (error) {
          leaseLost = true;
          jobAbortController.abort();
          this.logger.error(
            `Lease renewal failed for video processing job ${job.id}; stopping work`,
            this.errorStack(error),
          );
          return;
        }
      }
    })();

    return {
      wasLost: () => leaseLost,
      stop: async (): Promise<void> => {
        heartbeatController.abort();
        await heartbeatPromise;
        this.logger.debug(
          `Video processing job ${job.id} stage lease_heartbeat stopped`,
        );
      },
    };
  }

  private classifyProcessingError(error: unknown): {
    errorCode: string;
    retryable: boolean;
  } {
    if (error instanceof VideoMediaProcessingError) {
      return { errorCode: error.errorCode, retryable: error.retryable };
    }
    if (error instanceof VideoProcessingLeaseLostException) {
      return {
        errorCode: 'PROCESSING_LEASE_LOST',
        retryable: true,
      };
    }
    if (error instanceof VideoProcessingResultInvalidException) {
      return {
        errorCode: INVALID_PROCESSING_SOURCE_ERROR_CODE,
        retryable: false,
      };
    }
    return { errorCode: UNEXPECTED_PROCESSING_ERROR_CODE, retryable: true };
  }

  private async wait(durationMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return;
    }

    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, durationMs);
      timer.unref();
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) {
        finish();
      }
    });
  }

  private errorStack(error: unknown): string | undefined {
    if (!(error instanceof Error) || !error.stack) {
      return undefined;
    }
    return error.stack
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
      .replace(
        /\b(authorization|(?:x-amz-)?(?:credential|signature|security-token)|secret(?:access)?key|password|token)\b(\s*[:=]\s*)[^\s,;]+/gi,
        '$1$2[redacted]',
      )
      .slice(0, 4000);
  }
}
