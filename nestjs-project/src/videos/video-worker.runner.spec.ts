import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type {
  ClaimedVideoProcessingJob,
  ClaimedVideoProcessingSource,
} from './video-processing-jobs.service';
import { VideoProcessingJobsService } from './video-processing-jobs.service';
import {
  VideoMediaProcessingError,
  VideoMediaProcessingService,
} from './video-media-processing.service';
import { VideoUploadSessionReconciliationService } from './video-upload-session-reconciliation.service';
import { VideoWorkerRunner } from './video-worker.runner';

const TEST_JOB: ClaimedVideoProcessingJob = {
  id: 'job-123',
  video_id: 'video-123',
  processing_generation: 1,
  attempt_count: 1,
  max_attempts: 3,
};

const TEST_SOURCE: ClaimedVideoProcessingSource = {
  videoId: 'video-123',
  publicId: 'public-video-123',
  processingGeneration: 1,
  sourceBucket: 'private-video',
  sourceKey: 'source/public-video-123/source.mp4',
  originalFilename: 'source.mp4',
  expectedSizeBytes: 4096,
};

describe('VideoWorkerRunner', () => {
  let runner: VideoWorkerRunner;
  let claimNext: jest.Mock;
  let getClaimedVideoSource: jest.Mock;
  let renewLease: jest.Mock;
  let completeSuccessfully: jest.Mock;
  let fail: jest.Mock;
  let releaseUnstartedClaim: jest.Mock;
  let verifyMediaTools: jest.Mock;
  let processMedia: jest.Mock;
  let reconcileExpiredSessions: jest.Mock;

  beforeEach(async () => {
    claimNext = jest.fn().mockResolvedValue(null);
    getClaimedVideoSource = jest.fn().mockResolvedValue(TEST_SOURCE);
    renewLease = jest.fn().mockResolvedValue(undefined);
    completeSuccessfully = jest.fn().mockResolvedValue(undefined);
    fail = jest.fn().mockResolvedValue('failed');
    releaseUnstartedClaim = jest.fn().mockResolvedValue(true);
    verifyMediaTools = jest.fn().mockResolvedValue(undefined);
    processMedia = jest.fn().mockResolvedValue({
      durationSeconds: 30,
      width: 1280,
      height: 720,
      videoCodec: 'h264',
      audioCodec: 'aac',
      container: 'mp4',
      thumbnailBucket: 'private-video',
      thumbnailKey: 'thumbnails/public-video-123/1.jpg',
    });
    reconcileExpiredSessions = jest.fn().mockResolvedValue(undefined);

    const moduleRef = await Test.createTestingModule({
      providers: [
        VideoWorkerRunner,
        {
          provide: VideoProcessingJobsService,
          useValue: {
            claimNext,
            getClaimedVideoSource,
            renewLease,
            completeSuccessfully,
            fail,
            releaseUnstartedClaim,
          },
        },
        {
          provide: VideoMediaProcessingService,
          useValue: { process: processMedia, verifyMediaTools },
        },
        {
          provide: VideoUploadSessionReconciliationService,
          useValue: { reconcileExpiredSessions },
        },
      ],
    }).compile();

    runner = moduleRef.get(VideoWorkerRunner);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('aborts in-flight processing on shutdown and leaves the job for lease recovery', async () => {
    let notifyProcessingStarted!: () => void;
    const processingStarted = new Promise<void>((resolve) => {
      notifyProcessingStarted = resolve;
    });
    let processingSignal: AbortSignal | undefined;
    processMedia.mockImplementation(
      (_source: ClaimedVideoProcessingSource, signal: AbortSignal) => {
        processingSignal = signal;
        notifyProcessingStarted();
        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new Error('processing aborted')),
            { once: true },
          );
        });
      },
    );
    claimNext.mockResolvedValueOnce(TEST_JOB);

    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const startPromise = runner.start();
    await processingStarted;
    await runner.beforeApplicationShutdown();
    await startPromise;

    expect(processingSignal?.aborted).toBe(true);
    expect(completeSuccessfully).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    expect(claimNext).toHaveBeenCalledTimes(1);
  });

  it('does not start polling until media-tool verification finishes', async () => {
    let finishVerification!: () => void;
    verifyMediaTools.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishVerification = resolve;
        }),
    );

    const startPromise = runner.start();
    expect(verifyMediaTools).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(claimNext).not.toHaveBeenCalled();

    const shutdownPromise = runner.beforeApplicationShutdown();
    finishVerification();
    await Promise.all([startPromise, shutdownPromise]);

    expect(claimNext).not.toHaveBeenCalled();
  });

  it('releases a claim that returns after shutdown starts', async () => {
    let returnClaim!: (job: ClaimedVideoProcessingJob) => void;
    let notifyClaimStarted!: () => void;
    const claimStarted = new Promise<void>((resolve) => {
      notifyClaimStarted = resolve;
    });
    claimNext.mockImplementationOnce(
      () =>
        new Promise<ClaimedVideoProcessingJob>((resolve) => {
          returnClaim = resolve;
          notifyClaimStarted();
        }),
    );

    const startPromise = runner.start();
    await claimStarted;
    const shutdownPromise = runner.beforeApplicationShutdown();
    returnClaim(TEST_JOB);
    await Promise.all([startPromise, shutdownPromise]);

    expect(releaseUnstartedClaim).toHaveBeenCalledWith(
      TEST_JOB.id,
      expect.any(String),
      TEST_JOB.attempt_count,
    );
    expect(getClaimedVideoSource).not.toHaveBeenCalled();
    expect(processMedia).not.toHaveBeenCalled();
  });

  it('releases a claim when shutdown interrupts source acquisition', async () => {
    let finishSourceAcquisition!: (
      source: ClaimedVideoProcessingSource,
    ) => void;
    let notifySourceAcquisitionStarted!: () => void;
    const sourceAcquisitionStarted = new Promise<void>((resolve) => {
      notifySourceAcquisitionStarted = resolve;
    });
    claimNext.mockResolvedValueOnce(TEST_JOB);
    getClaimedVideoSource.mockImplementationOnce(
      () =>
        new Promise<ClaimedVideoProcessingSource>((resolve) => {
          finishSourceAcquisition = resolve;
          notifySourceAcquisitionStarted();
        }),
    );

    const startPromise = runner.start();
    await sourceAcquisitionStarted;
    const shutdownPromise = runner.beforeApplicationShutdown();
    finishSourceAcquisition(TEST_SOURCE);
    await Promise.all([startPromise, shutdownPromise]);

    expect(releaseUnstartedClaim).toHaveBeenCalledWith(
      TEST_JOB.id,
      expect.any(String),
      TEST_JOB.attempt_count,
    );
    expect(processMedia).not.toHaveBeenCalled();
  });

  it('uses the media failure classification when finalizing a failed job', async () => {
    let notifyJobFailed!: () => void;
    const jobFailed = new Promise<void>((resolve) => {
      notifyJobFailed = resolve;
    });
    const unsupportedMedia = new VideoMediaProcessingError(
      'MEDIA_PROFILE_UNSUPPORTED',
      false,
      'Unsupported media profile',
    );
    processMedia.mockRejectedValueOnce(unsupportedMedia);
    fail.mockImplementation(() => {
      notifyJobFailed();
      return Promise.resolve('failed');
    });
    claimNext.mockResolvedValueOnce(TEST_JOB);

    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

    const startPromise = runner.start();
    await jobFailed;
    await runner.beforeApplicationShutdown();
    await startPromise;

    expect(renewLease).toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(
      TEST_JOB.id,
      expect.any(String),
      'MEDIA_PROFILE_UNSUPPORTED',
      false,
    );
    expect(completeSuccessfully).not.toHaveBeenCalled();
  });
});
