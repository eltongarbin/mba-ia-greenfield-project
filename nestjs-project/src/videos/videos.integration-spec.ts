import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import storageConfig from '../config/storage.config';
import { S3ObjectStorageService } from '../storage/s3-object-storage.service';
import { StorageModule } from '../storage/storage.module';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { VideoProcessingJob } from './entities/video-processing-job.entity';
import { VideoUploadSession } from './entities/video-upload-session.entity';
import { Video } from './entities/video.entity';
import {
  VideoNotFoundException,
  VideoProcessingLeaseLostException,
  VideoProcessingResultInvalidException,
} from './exceptions/video-domain.exceptions';
import { VideoProcessingJobsService } from './video-processing-jobs.service';
import { VideoUploadSessionReconciliationService } from './video-upload-session-reconciliation.service';
import { VideoWorkerModule } from './video-worker.module';
import { VideoWorkerRunner } from './video-worker.runner';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [
  User,
  Channel,
  RefreshToken,
  VerificationToken,
  Video,
  VideoProcessingJob,
  VideoUploadSession,
];

interface VideoSourceCoordinatesRow {
  source_bucket: string | null;
  source_key: string | null;
}

const objectStorageMock = {
  beginMultipartUpload: jest.fn((publicVideoId: string) =>
    Promise.resolve({
      bucket: 'private-video',
      key: `source/${publicVideoId}/${randomUUID()}.mp4`,
      uploadId: randomUUID(),
    }),
  ),
  createPartUploadUrl: jest.fn(() =>
    Promise.resolve({
      url: 'https://storage.example.test/signed-part',
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    }),
  ),
  listUploadedParts: jest.fn(() =>
    Promise.resolve([{ partNumber: 1, sizeBytes: 4096, etag: '"part-etag"' }]),
  ),
  completeMultipartUpload: jest.fn(() =>
    Promise.resolve({
      sizeBytes: 4096,
      contentType: 'video/mp4',
      etag: '"object-etag"',
    }),
  ),
  abortMultipartUpload: jest.fn(() => Promise.resolve(undefined)),
};

describe('VideosModule and VideosService (integration)', () => {
  let moduleRef: TestingModule;
  let dataSource: DataSource;
  let videosService: VideosService;
  let processingJobsService: VideoProcessingJobsService;
  let uploadSessionReconciliationService: VideoUploadSessionReconciliationService;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        StorageModule,
        VideosModule,
      ],
    })
      .overrideProvider(S3ObjectStorageService)
      .useValue(objectStorageMock)
      .compile();

    dataSource = moduleRef.get(DataSource);
    videosService = moduleRef.get(VideosService);
    processingJobsService = moduleRef.get(VideoProcessingJobsService);
    uploadSessionReconciliationService = moduleRef.get(
      VideoUploadSessionReconciliationService,
    );
  }, 30000);

  beforeEach(async () => {
    jest.clearAllMocks();
    await cleanAllTables(dataSource);
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  it('compiles the feature module with its registered entities and service', () => {
    expect(videosService).toBeDefined();
    expect(dataSource.isInitialized).toBe(true);
  });

  it('compiles the worker module with its database and storage providers', async () => {
    const workerModule = await Test.createTestingModule({
      imports: [VideoWorkerModule],
    }).compile();

    try {
      expect(workerModule.get(VideoWorkerRunner)).toBeDefined();
    } finally {
      await workerModule.close();
    }
  });

  it('creates private drafts and only returns them to their owner', async () => {
    const owner = await createOwner(dataSource);
    const otherOwner = await createOwner(dataSource);

    const draft = await videosService.createDraft(owner.id, {
      title: 'Phase 03 integration draft',
      description: 'Private until a later phase publishes it.',
    });

    expect(draft.status).toBe('draft');
    expect(draft.visibility).toBe('private');
    expect(draft.channel_id).toBe(owner.channelId);
    expect(draft.source_bucket).toBeNull();
    expect(draft.source_key).toBeNull();

    await expect(
      videosService.findOwnedVideo(owner.id, draft.public_id),
    ).resolves.toMatchObject({ id: draft.id, status: 'draft' });
    await expect(
      videosService.findOwnedVideo(otherOwner.id, draft.public_id),
    ).rejects.toBeInstanceOf(VideoNotFoundException);
  });

  it('keeps persisted storage coordinates out of default entity queries', async () => {
    const owner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Storage metadata visibility test',
    });
    const upload = await startUpload(owner.id, draft.public_id);

    const persistedSecrets = await dataSource.query<
      Array<{
        source_bucket: string | null;
        source_key: string | null;
        storage_upload_id: string;
        session_bucket: string;
        session_key: string;
      }>
    >(
      `SELECT video.source_bucket, video.source_key,
              session.storage_upload_id, session.source_bucket AS session_bucket,
              session.source_key AS session_key
       FROM "videos" video
       INNER JOIN "video_upload_sessions" session ON session.video_id = video.id
       WHERE video.id = $1 AND session.id = $2`,
      [draft.id, upload.uploadSession.id],
    );
    const loadedVideo = await dataSource
      .getRepository(Video)
      .findOneBy({ id: draft.id });
    const loadedSession = await dataSource
      .getRepository(VideoUploadSession)
      .findOneBy({ id: upload.uploadSession.id });

    expect(persistedSecrets[0]).toMatchObject({
      source_bucket: 'private-video',
      session_bucket: 'private-video',
    });
    expect(persistedSecrets[0].source_key).toBeTruthy();
    expect(persistedSecrets[0].session_key).toBeTruthy();
    expect(persistedSecrets[0].storage_upload_id).toBeTruthy();
    expect(loadedVideo?.source_bucket).toBeUndefined();
    expect(loadedVideo?.source_key).toBeUndefined();
    expect(loadedSession?.storage_upload_id).toBeUndefined();
    expect(loadedSession?.source_bucket).toBeUndefined();
    expect(loadedSession?.source_key).toBeUndefined();
  });

  it('enforces the unique public id and single active upload session constraints', async () => {
    const owner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Constraint test video',
    });
    const upload = await startUpload(owner.id, draft.public_id);

    await expect(
      dataSource.query(
        'INSERT INTO "videos" ("public_id", "channel_id", "title") VALUES ($1, $2, $3)',
        [draft.public_id, owner.channelId, 'Duplicate public id'],
      ),
    ).rejects.toMatchObject({ code: '23505' });

    const duplicateSession = dataSource
      .getRepository(VideoUploadSession)
      .create({
        video_id: draft.id,
        storage_upload_id: 'another-storage-upload',
        source_bucket: 'private-video',
        source_key: `source/${draft.public_id}/another-upload`,
        expected_size_bytes: '4096',
        part_size_bytes: '67108864',
        part_count: 1,
        state: 'active',
        expires_at: new Date(Date.now() + 60 * 60 * 1000),
        completed_at: null,
      });

    expect(upload.uploadSession.id).toBeDefined();
    await expect(
      dataSource.getRepository(VideoUploadSession).save(duplicateSession),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('rejects invalid video, upload-session, and processing-job lifecycle states', async () => {
    const owner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Lifecycle constraint test',
    });
    const sourceCoordinatesRows = await dataSource.query<
      VideoSourceCoordinatesRow[]
    >('SELECT "source_bucket", "source_key" FROM "videos" WHERE "id" = $1', [
      draft.id,
    ]);
    const [sourceCoordinates] = sourceCoordinatesRows;
    expect(sourceCoordinates).toEqual({
      source_bucket: null,
      source_key: null,
    });
    await expect(
      dataSource.query(
        'UPDATE "videos" SET "source_bucket" = $1 WHERE "id" = $2',
        ['private-video', draft.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const upload = await startUpload(owner.id, draft.public_id);
    const queued = await createQueuedVideo(
      owner.id,
      'Partial lease constraint',
    );
    await expect(
      dataSource.query('UPDATE "videos" SET "status" = $1 WHERE "id" = $2', [
        'ready',
        draft.id,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      dataSource.query(
        'UPDATE "video_upload_sessions" SET "part_size_bytes" = 0 WHERE "id" = $1',
        [upload.uploadSession.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      dataSource.query(
        'UPDATE "video_processing_jobs" SET "lease_owner" = $1 WHERE "id" = $2',
        ['orphaned-worker', queued.job.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('recovers the current owner session without returning storage credentials', async () => {
    const owner = await createOwner(dataSource);
    const otherOwner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Upload recovery status test',
    });
    const upload = await startUpload(owner.id, draft.public_id);

    const [storageMetadata] = await dataSource.query<
      Array<{
        source_bucket: string;
        source_key: string;
        storage_upload_id: string;
      }>
    >(
      `SELECT "source_bucket", "source_key", "storage_upload_id"
       FROM "video_upload_sessions" WHERE "id" = $1`,
      [upload.uploadSession.id],
    );
    const progress = await videosService.getCurrentUploadProgress(
      owner.id,
      draft.public_id,
    );
    await expect(
      videosService.getCurrentUploadProgress(otherOwner.id, draft.public_id),
    ).rejects.toBeInstanceOf(VideoNotFoundException);

    expect(progress).toMatchObject({
      session: {
        id: upload.uploadSession.id,
        state: 'active',
        partSizeBytes: 64 * 1024 * 1024,
        partCount: 1,
      },
      uploadedParts: [{ partNumber: 1, sizeBytes: 4096 }],
    });
    expect(objectStorageMock.listUploadedParts).toHaveBeenCalledWith(
      storageMetadata.source_bucket,
      storageMetadata.source_key,
      storageMetadata.storage_upload_id,
    );
    expect(JSON.stringify(progress)).not.toContain('storage_upload_id');
    expect(JSON.stringify(progress)).not.toContain('private-video');
    expect(JSON.stringify(progress)).not.toContain('part-etag');
  });

  it('cancels an upload safely and allows an idempotent cleanup retry', async () => {
    const owner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Cancel upload test',
    });
    const upload = await startUpload(owner.id, draft.public_id);
    const [storageMetadata] = await dataSource.query<
      Array<{
        source_bucket: string;
        source_key: string;
        storage_upload_id: string;
      }>
    >(
      `SELECT "source_bucket", "source_key", "storage_upload_id"
       FROM "video_upload_sessions" WHERE "id" = $1`,
      [upload.uploadSession.id],
    );
    objectStorageMock.abortMultipartUpload.mockClear();

    await videosService.cancelUploadSession(
      owner.id,
      draft.public_id,
      upload.uploadSession.id,
    );
    await videosService.cancelUploadSession(
      owner.id,
      draft.public_id,
      upload.uploadSession.id,
    );

    const canceledVideo = await dataSource
      .getRepository(Video)
      .findOneBy({ id: draft.id });
    const canceledSession = await dataSource
      .getRepository(VideoUploadSession)
      .findOneBy({ id: upload.uploadSession.id });
    expect(canceledVideo).toMatchObject({
      status: 'draft',
      declared_size_bytes: null,
      original_filename: null,
    });
    expect(canceledSession?.state).toBe('aborted');
    expect(objectStorageMock.abortMultipartUpload).toHaveBeenCalledTimes(2);
    expect(objectStorageMock.abortMultipartUpload).toHaveBeenNthCalledWith(
      1,
      storageMetadata.source_bucket,
      storageMetadata.source_key,
      storageMetadata.storage_upload_id,
    );
  });

  it('retries a failed abort for a stale aborted upload session', async () => {
    const owner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Aborted upload cleanup retry',
    });
    const upload = await startUpload(owner.id, draft.public_id);
    objectStorageMock.abortMultipartUpload.mockRejectedValueOnce(
      new Error('injected storage abort failure'),
    );

    await expect(
      videosService.cancelUploadSession(
        owner.id,
        draft.public_id,
        upload.uploadSession.id,
      ),
    ).rejects.toThrow('injected storage abort failure');

    const abortedSession = await dataSource
      .getRepository(VideoUploadSession)
      .findOneBy({ id: upload.uploadSession.id });
    expect(abortedSession?.state).toBe('aborted');

    await dataSource.query(
      `UPDATE "video_upload_sessions"
       SET "updated_at" = CURRENT_TIMESTAMP - INTERVAL '10 minutes'
       WHERE "id" = $1`,
      [upload.uploadSession.id],
    );
    objectStorageMock.abortMultipartUpload.mockClear();

    await uploadSessionReconciliationService.reconcileExpiredSessions();

    const retriedSession = await dataSource
      .getRepository(VideoUploadSession)
      .findOneBy({ id: upload.uploadSession.id });
    expect(retriedSession?.state).toBe('aborted');
    expect(objectStorageMock.abortMultipartUpload).toHaveBeenCalledTimes(1);
  });

  it('reconciles expired upload sessions using their persisted storage bucket', async () => {
    const owner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Expired upload reconciliation',
    });
    const upload = await startUpload(owner.id, draft.public_id);
    const [storageMetadata] = await dataSource.query<
      Array<{
        source_bucket: string;
        source_key: string;
        storage_upload_id: string;
      }>
    >(
      `SELECT "source_bucket", "source_key", "storage_upload_id"
       FROM "video_upload_sessions" WHERE "id" = $1`,
      [upload.uploadSession.id],
    );
    await dataSource.query(
      `UPDATE "video_upload_sessions"
       SET "expires_at" = CURRENT_TIMESTAMP - INTERVAL '1 second'
       WHERE "id" = $1`,
      [upload.uploadSession.id],
    );
    objectStorageMock.abortMultipartUpload.mockClear();

    await Promise.all([
      uploadSessionReconciliationService.reconcileExpiredSessions(),
      uploadSessionReconciliationService.reconcileExpiredSessions(),
    ]);

    const reconciledSession = await dataSource
      .getRepository(VideoUploadSession)
      .findOneBy({ id: upload.uploadSession.id });
    const [reconciledVideo] = await dataSource.query<
      Array<{
        status: string;
        source_bucket: string | null;
        source_key: string | null;
      }>
    >(
      `SELECT "status", "source_bucket", "source_key"
       FROM "videos" WHERE "id" = $1`,
      [draft.id],
    );
    expect(reconciledSession?.state).toBe('expired');
    expect(reconciledVideo).toMatchObject({
      status: 'draft',
      source_bucket: null,
      source_key: null,
    });
    expect(objectStorageMock.abortMultipartUpload).toHaveBeenCalledTimes(1);
    expect(objectStorageMock.abortMultipartUpload).toHaveBeenCalledWith(
      storageMetadata.source_bucket,
      storageMetadata.source_key,
      storageMetadata.storage_upload_id,
    );
  });

  it('returns lifecycle status only for the owning user', async () => {
    const owner = await createOwner(dataSource);
    const otherOwner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Owner processing status test',
    });

    await expect(
      videosService.getProcessingStatus(owner.id, draft.public_id),
    ).resolves.toMatchObject({ videoId: draft.public_id, status: 'draft' });
    await expect(
      videosService.getProcessingStatus(otherOwner.id, draft.public_id),
    ).rejects.toBeInstanceOf(VideoNotFoundException);
  });

  it('completes an upload atomically and creates only one processing job on retry', async () => {
    const owner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Atomic completion test',
    });
    const upload = await startUpload(owner.id, draft.public_id);
    const completed = await videosService.completeUpload(
      owner.id,
      draft.public_id,
      upload.uploadSession.id,
    );
    const retried = await videosService.completeUpload(
      owner.id,
      draft.public_id,
      upload.uploadSession.id,
    );
    const [storageMetadata] = await dataSource.query<
      Array<{ source_bucket: string; source_key: string }>
    >(
      `SELECT "source_bucket", "source_key"
       FROM "video_upload_sessions" WHERE "id" = $1`,
      [upload.uploadSession.id],
    );

    expect(completed.status).toBe('processing');
    expect(completed.processing_generation).toBe(1);
    expect(retried.status).toBe('processing');
    expect(objectStorageMock.completeMultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({
        bucket: storageMetadata.source_bucket,
        key: storageMetadata.source_key,
      }),
    );
    expect(
      await dataSource.getRepository(VideoUploadSession).countBy({
        id: upload.uploadSession.id,
        state: 'completed',
      }),
    ).toBe(1);
    expect(
      await dataSource.getRepository(VideoProcessingJob).countBy({
        video_id: draft.id,
        processing_generation: 1,
      }),
    ).toBe(1);
  });

  it('serializes concurrent completion requests into one processing job', async () => {
    const owner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Concurrent completion test',
    });
    const upload = await startUpload(owner.id, draft.public_id);
    const results = await Promise.all([
      videosService.completeUpload(
        owner.id,
        draft.public_id,
        upload.uploadSession.id,
      ),
      videosService.completeUpload(
        owner.id,
        draft.public_id,
        upload.uploadSession.id,
      ),
    ]);

    expect(results).toHaveLength(2);
    expect(results.every((video) => video.status === 'processing')).toBe(true);
    expect(results.every((video) => video.processing_generation === 1)).toBe(
      true,
    );
    expect(
      await dataSource.getRepository(VideoProcessingJob).countBy({
        video_id: draft.id,
        processing_generation: 1,
      }),
    ).toBe(1);
  });

  it('claims distinct eligible jobs concurrently with worker leases', async () => {
    const owner = await createOwner(dataSource);
    const first = await createQueuedVideo(owner.id, 'First queued video');
    const second = await createQueuedVideo(owner.id, 'Second queued video');

    const claims = await Promise.all([
      processingJobsService.claimNext('worker-one'),
      processingJobsService.claimNext('worker-two'),
    ]);

    expect(claims[0]).not.toBeNull();
    expect(claims[1]).not.toBeNull();
    expect(new Set(claims.map((claim) => claim?.id)).size).toBe(2);
    expect(new Set(claims.map((claim) => claim?.video_id))).toEqual(
      new Set([first.draft.id, second.draft.id]),
    );
    expect(claims.map((claim) => claim?.attempt_count)).toEqual([1, 1]);
  });

  it('releases an unstarted initial claim without consuming an attempt', async () => {
    const owner = await createOwner(dataSource);
    const queued = await createQueuedVideo(owner.id, 'Unstarted claim release');
    const claim = await processingJobsService.claimNext('worker-shutdown');

    expect(claim?.id).toBe(queued.job.id);
    expect(
      await processingJobsService.releaseUnstartedClaim(
        queued.job.id,
        'worker-shutdown',
        claim!.attempt_count,
      ),
    ).toBe(true);

    const releasedJob = await dataSource
      .getRepository(VideoProcessingJob)
      .findOneBy({ id: queued.job.id });
    expect(releasedJob).toMatchObject({
      state: 'pending',
      attempt_count: 0,
      started_at: null,
      lease_owner: null,
      lease_expires_at: null,
    });

    const reclaimed = await processingJobsService.claimNext('worker-restarted');
    expect(reclaimed).toMatchObject({
      id: queued.job.id,
      attempt_count: 1,
    });
  });

  it('preserves earlier attempt history when releasing a later unstarted claim', async () => {
    const owner = await createOwner(dataSource);
    const queued = await createQueuedVideo(
      owner.id,
      'Historical claim release',
    );
    const firstClaim = await processingJobsService.claimNext('worker-first');
    expect(firstClaim?.id).toBe(queued.job.id);

    await processingJobsService.fail(
      queued.job.id,
      'worker-first',
      'RETRYABLE_TEST_FAILURE',
      true,
    );
    const [historyBeforeRetry] = await dataSource.query<
      Array<{ started_at: Date }>
    >('SELECT "started_at" FROM "video_processing_jobs" WHERE "id" = $1', [
      queued.job.id,
    ]);
    await dataSource.query(
      `UPDATE "video_processing_jobs"
       SET "available_at" = clock_timestamp() - INTERVAL '1 second'
       WHERE "id" = $1`,
      [queued.job.id],
    );
    const secondClaim = await processingJobsService.claimNext('worker-second');

    expect(secondClaim).toMatchObject({
      id: queued.job.id,
      attempt_count: 2,
    });
    expect(
      await processingJobsService.releaseUnstartedClaim(
        queued.job.id,
        'worker-second',
        secondClaim!.attempt_count,
      ),
    ).toBe(true);

    const releasedJob = await dataSource
      .getRepository(VideoProcessingJob)
      .findOneBy({ id: queued.job.id });
    expect(releasedJob).toMatchObject({
      state: 'pending',
      attempt_count: 1,
      started_at: historyBeforeRetry.started_at,
      lease_owner: null,
      lease_expires_at: null,
    });
  });

  it('only releases an unstarted claim for its current owner, lease, and attempt', async () => {
    const owner = await createOwner(dataSource);
    const queued = await createQueuedVideo(owner.id, 'Protected claim release');
    const claim = await processingJobsService.claimNext('worker-current');

    expect(claim?.id).toBe(queued.job.id);
    await expect(
      processingJobsService.releaseUnstartedClaim(
        queued.job.id,
        'worker-other',
        claim!.attempt_count,
      ),
    ).resolves.toBe(false);
    await expect(
      processingJobsService.releaseUnstartedClaim(
        queued.job.id,
        'worker-current',
        claim!.attempt_count + 1,
      ),
    ).resolves.toBe(false);

    await dataSource.query(
      `UPDATE "video_processing_jobs"
       SET "lease_expires_at" = clock_timestamp() - INTERVAL '1 second'
       WHERE "id" = $1`,
      [queued.job.id],
    );
    await expect(
      processingJobsService.releaseUnstartedClaim(
        queued.job.id,
        'worker-current',
        claim!.attempt_count,
      ),
    ).resolves.toBe(false);

    const unchangedJob = await dataSource
      .getRepository(VideoProcessingJob)
      .findOneBy({ id: queued.job.id });
    expect(unchangedJob).toMatchObject({
      state: 'running',
      attempt_count: claim!.attempt_count,
      lease_owner: 'worker-current',
    });
  });

  it('starts a fresh lease after claim cleanup waits on a video lock', async () => {
    const owner = await createOwner(dataSource);
    const exhausted = await createQueuedVideo(
      owner.id,
      'Delayed cleanup video',
    );
    const pending = await createQueuedVideo(owner.id, 'Delayed claim video');
    const finalAttemptLease = await processingJobsService.claimNext(
      'worker-final-attempt',
    );

    expect(finalAttemptLease?.id).toBe(exhausted.job.id);
    await dataSource.query(
      `UPDATE "video_processing_jobs"
       SET "attempt_count" = "max_attempts",
           "lease_expires_at" = clock_timestamp() - INTERVAL '1 second'
       WHERE "id" = $1`,
      [exhausted.job.id],
    );

    const lockHolder = dataSource.createQueryRunner();
    await lockHolder.connect();
    await lockHolder.startTransaction();
    await lockHolder.query(
      'SELECT "id" FROM "videos" WHERE "id" = $1 FOR UPDATE',
      [exhausted.draft.id],
    );

    const claimResultPromise = processingJobsService
      .claimNext('worker-delayed-claim', 1000)
      .then(
        (job) => ({ status: 'claimed' as const, job }),
        (error: unknown) => ({ status: 'failed' as const, error }),
      );
    let waitFailed = false;
    let waitError: unknown;

    try {
      const deadline = Date.now() + 5000;
      let cleanupWaiting = false;
      while (Date.now() < deadline) {
        const [activity] = await dataSource.query<
          Array<{ waiting_claims: number | string }>
        >(
          `SELECT COUNT(*) AS "waiting_claims"
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND state = 'active'
             AND wait_event_type = 'Lock'
             AND query LIKE '%WITH exhausted AS (%'`,
        );
        if (Number(activity?.waiting_claims ?? 0) > 0) {
          cleanupWaiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      if (!cleanupWaiting) {
        throw new Error('Claim cleanup did not wait on the locked video row');
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
    } catch (error) {
      waitFailed = true;
      waitError = error;
    } finally {
      await lockHolder.rollbackTransaction();
      await lockHolder.release();
    }

    const claimResult = await claimResultPromise;
    if (claimResult.status === 'failed') {
      throw claimResult.error;
    }
    if (waitFailed) {
      throw waitError;
    }

    const claimedJob = claimResult.job;
    expect(claimedJob?.id).toBe(pending.job.id);
    const [leaseStatus] = await dataSource.query<
      Array<{ remaining_ms: number | string; is_valid: boolean }>
    >(
      `SELECT EXTRACT(EPOCH FROM ("lease_expires_at" - clock_timestamp())) * 1000
                AS "remaining_ms",
              "lease_expires_at" > clock_timestamp() AS "is_valid"
       FROM "video_processing_jobs"
       WHERE "id" = $1`,
      [pending.job.id],
    );
    expect(leaseStatus.is_valid).toBe(true);
    expect(Number(leaseStatus.remaining_ms)).toBeGreaterThan(500);
    await expect(
      processingJobsService.renewLease(
        pending.job.id,
        'worker-delayed-claim',
        1000,
      ),
    ).resolves.toBeUndefined();
  });

  it('renews an active lease for its current owner', async () => {
    const owner = await createOwner(dataSource);
    const queued = await createQueuedVideo(owner.id, 'Lease renewal video');
    const lease = await processingJobsService.claimNext('worker-renew');
    const [initialLease] = await dataSource.query<
      Array<{
        state: string;
        lease_owner: string;
        lease_expires_at_exact: string;
        is_valid: boolean;
      }>
    >(
      `SELECT "state", "lease_owner", "lease_expires_at"::text
                AS "lease_expires_at_exact",
              "lease_expires_at" > CURRENT_TIMESTAMP AS "is_valid"
       FROM "video_processing_jobs"
       WHERE "id" = $1`,
      [queued.job.id],
    );

    expect(lease?.id).toBe(queued.job.id);
    expect(initialLease).toMatchObject({
      state: 'running',
      lease_owner: 'worker-renew',
      is_valid: true,
    });

    await expect(
      processingJobsService.renewLease(queued.job.id, 'worker-renew'),
    ).resolves.toBeUndefined();

    const [renewedLease] = await dataSource.query<Array<{ is_later: boolean }>>(
      `SELECT "lease_expires_at" > $2::timestamptz AS "is_later"
       FROM "video_processing_jobs"
       WHERE "id" = $1`,
      [queued.job.id, initialLease.lease_expires_at_exact],
    );
    expect(renewedLease.is_later).toBe(true);
  });

  it('starts a fresh lease after renewal waits on a job lock', async () => {
    const owner = await createOwner(dataSource);
    const queued = await createQueuedVideo(owner.id, 'Delayed lease renewal');
    const lease = await processingJobsService.claimNext(
      'worker-delayed-renewal',
      5000,
    );

    expect(lease?.id).toBe(queued.job.id);

    const lockHolder = dataSource.createQueryRunner();
    await lockHolder.connect();
    await lockHolder.startTransaction();
    await lockHolder.query(
      'SELECT "id" FROM "video_processing_jobs" WHERE "id" = $1 FOR UPDATE',
      [queued.job.id],
    );

    const renewalResultPromise = processingJobsService
      .renewLease(queued.job.id, 'worker-delayed-renewal', 1000)
      .then(
        () => ({ status: 'renewed' as const }),
        (error: unknown) => ({ status: 'failed' as const, error }),
      );
    let waitFailed = false;
    let waitError: unknown;

    try {
      const deadline = Date.now() + 5000;
      let renewalWaiting = false;
      while (Date.now() < deadline) {
        const [activity] = await dataSource.query<
          Array<{ waiting_renewals: number | string }>
        >(
          `SELECT COUNT(*) AS "waiting_renewals"
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND state = 'active'
             AND wait_event_type = 'Lock'
             AND query LIKE '%video_processing_jobs%'
             AND query LIKE '%FOR UPDATE%'`,
        );
        if (Number(activity?.waiting_renewals ?? 0) > 0) {
          renewalWaiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      if (!renewalWaiting) {
        throw new Error('Lease renewal did not wait on the locked job row');
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const [leaseBeforeUnlock] = await dataSource.query<
        Array<{ remaining_ms: number | string }>
      >(
        `SELECT EXTRACT(EPOCH FROM ("lease_expires_at" - clock_timestamp())) * 1000
                  AS "remaining_ms"
         FROM "video_processing_jobs"
         WHERE "id" = $1`,
        [queued.job.id],
      );
      expect(Number(leaseBeforeUnlock.remaining_ms)).toBeGreaterThan(3000);
    } catch (error) {
      waitFailed = true;
      waitError = error;
    } finally {
      await lockHolder.rollbackTransaction();
      await lockHolder.release();
    }

    const renewalResult = await renewalResultPromise;
    if (renewalResult.status === 'failed') {
      throw renewalResult.error;
    }
    if (waitFailed) {
      throw waitError;
    }

    const [leaseStatus] = await dataSource.query<
      Array<{ remaining_ms: number | string; is_valid: boolean }>
    >(
      `SELECT EXTRACT(EPOCH FROM ("lease_expires_at" - clock_timestamp())) * 1000
                AS "remaining_ms",
              "lease_expires_at" > clock_timestamp() AS "is_valid"
       FROM "video_processing_jobs"
       WHERE "id" = $1`,
      [queued.job.id],
    );
    expect(Number(leaseStatus.remaining_ms)).toBeGreaterThan(500);
    expect(leaseStatus.is_valid).toBe(true);
  }, 10000);

  it('reclaims expired leases and rejects operations from the stale owner', async () => {
    const owner = await createOwner(dataSource);
    const queued = await createQueuedVideo(owner.id, 'Lease recovery video');
    const previousLease = await processingJobsService.claimNext('worker-old');

    expect(previousLease?.id).toBe(queued.job.id);
    await dataSource.query(
      `UPDATE "video_processing_jobs"
       SET "lease_expires_at" = CURRENT_TIMESTAMP - INTERVAL '1 second'
       WHERE "id" = $1`,
      [queued.job.id],
    );

    const recoveredLease = await processingJobsService.claimNext('worker-new');

    expect(recoveredLease).toMatchObject({
      id: queued.job.id,
      attempt_count: 2,
      max_attempts: 5,
    });
    await expect(
      processingJobsService.renewLease(queued.job.id, 'worker-old'),
    ).rejects.toBeInstanceOf(VideoProcessingLeaseLostException);
    await expect(
      processingJobsService.fail(
        queued.job.id,
        'worker-old',
        'STALE_WORKER_ERROR',
        false,
      ),
    ).rejects.toBeInstanceOf(VideoProcessingLeaseLostException);

    const persistedJob = await dataSource
      .getRepository(VideoProcessingJob)
      .findOneBy({ id: queued.job.id });
    expect(persistedJob).toMatchObject({
      state: 'running',
      attempt_count: 2,
      lease_owner: 'worker-new',
    });
  });

  it('fails an expired lease after the final permitted attempt', async () => {
    const owner = await createOwner(dataSource);
    const queued = await createQueuedVideo(
      owner.id,
      'Expired final lease video',
    );
    const finalAttemptLease = await processingJobsService.claimNext(
      'worker-expired-final',
    );
    expect(finalAttemptLease?.id).toBe(queued.job.id);
    await dataSource.query(
      `UPDATE "video_processing_jobs"
       SET "attempt_count" = "max_attempts",
           "lease_expires_at" = CURRENT_TIMESTAMP - INTERVAL '1 second'
       WHERE "id" = $1`,
      [queued.job.id],
    );

    await expect(
      processingJobsService.claimNext('worker-recovery'),
    ).resolves.toBe(null);

    const expiredJob = await dataSource
      .getRepository(VideoProcessingJob)
      .findOneBy({ id: queued.job.id });
    const failedVideo = await dataSource
      .getRepository(Video)
      .findOneBy({ id: queued.draft.id });
    expect(expiredJob).toMatchObject({
      state: 'failed',
      attempt_count: 5,
      lease_owner: null,
      last_error_code: 'LEASE_EXPIRED',
    });
    expect(failedVideo).toMatchObject({
      status: 'failed',
      failure_code: 'PROCESSING_FAILED',
    });
  });

  it('schedules bounded retries and marks exhausted processing as failed', async () => {
    const owner = await createOwner(dataSource);
    const queued = await createQueuedVideo(owner.id, 'Retry lifecycle video');
    const firstLease = await processingJobsService.claimNext('worker-retry');

    expect(firstLease?.id).toBe(queued.job.id);
    const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      await expect(
        processingJobsService.fail(
          queued.job.id,
          'worker-retry',
          'TEMPORARY_STORAGE_FAILURE',
          true,
        ),
      ).resolves.toBe('retry_scheduled');
    } finally {
      randomSpy.mockRestore();
    }

    let persistedJob = await dataSource
      .getRepository(VideoProcessingJob)
      .findOneBy({ id: queued.job.id });
    expect(persistedJob).toMatchObject({
      state: 'retry_wait',
      attempt_count: 1,
      lease_owner: null,
      last_error_code: 'TEMPORARY_STORAGE_FAILURE',
    });
    expect(persistedJob?.available_at.getTime()).toBeGreaterThan(Date.now());
    const [retryDelay] = await dataSource.query<
      Array<{ delay_ms: number | string }>
    >(
      `SELECT EXTRACT(EPOCH FROM ("available_at" - "updated_at")) * 1000 AS "delay_ms"
       FROM "video_processing_jobs" WHERE "id" = $1`,
      [queued.job.id],
    );
    expect(Number(retryDelay.delay_ms)).toBe(750);

    await dataSource.query(
      `UPDATE "video_processing_jobs"
       SET "available_at" = CURRENT_TIMESTAMP,
           "attempt_count" = "max_attempts" - 1
       WHERE "id" = $1`,
      [queued.job.id],
    );
    const finalLease = await processingJobsService.claimNext('worker-final');
    expect(finalLease).toMatchObject({
      id: queued.job.id,
      attempt_count: 5,
      max_attempts: 5,
    });

    await expect(
      processingJobsService.fail(
        queued.job.id,
        'worker-final',
        'UNSUPPORTED_MEDIA',
        true,
      ),
    ).resolves.toBe('failed');

    persistedJob = await dataSource
      .getRepository(VideoProcessingJob)
      .findOneBy({ id: queued.job.id });
    const persistedVideo = await dataSource
      .getRepository(Video)
      .findOneBy({ id: queued.draft.id });
    expect(persistedJob).toMatchObject({
      state: 'failed',
      attempt_count: 5,
      lease_owner: null,
      last_error_code: 'UNSUPPORTED_MEDIA',
    });
    expect(persistedVideo).toMatchObject({
      status: 'failed',
      failure_code: 'PROCESSING_FAILED',
      failure_message: 'Video processing failed',
    });
  });

  it('marks videos ready only for a supported processing result', async () => {
    const owner = await createOwner(dataSource);
    const queued = await createQueuedVideo(owner.id, 'Ready metadata video');
    const lease = await processingJobsService.claimNext('worker-success');
    const metadata = {
      durationSeconds: 83.5,
      width: 1920,
      height: 1080,
      videoCodec: 'h264',
      audioCodec: 'aac',
      container: 'mov,mp4,m4a,3gp,3g2,mj2',
      thumbnailBucket: 'private-video',
      thumbnailKey: `thumbnail/${queued.draft.public_id}/frame-0001.jpg`,
    };

    expect(lease?.id).toBe(queued.job.id);
    await expect(
      processingJobsService.completeSuccessfully(
        queued.job.id,
        'worker-success',
        metadata,
      ),
    ).resolves.toBeUndefined();

    const readyVideo = await dataSource
      .getRepository(Video)
      .findOneBy({ id: queued.draft.id });
    const succeededJob = await dataSource
      .getRepository(VideoProcessingJob)
      .findOneBy({ id: queued.job.id });
    const persistedThumbnail = await dataSource.query<
      Array<{
        thumbnail_bucket: string | null;
        thumbnail_key: string | null;
      }>
    >(
      `SELECT "thumbnail_bucket", "thumbnail_key"
       FROM "videos" WHERE "id" = $1`,
      [queued.draft.id],
    );
    expect(readyVideo).toMatchObject({
      status: 'ready',
      duration_seconds: 83.5,
      width: 1920,
      height: 1080,
      video_codec: 'h264',
      audio_codec: 'aac',
    });
    expect(persistedThumbnail[0]).toEqual({
      thumbnail_bucket: 'private-video',
      thumbnail_key: metadata.thumbnailKey,
    });
    expect(succeededJob).toMatchObject({
      state: 'succeeded',
      lease_owner: null,
    });

    const invalidLease = await createQueuedVideo(
      owner.id,
      'Rejected result video',
    );
    const claimedInvalid =
      await processingJobsService.claimNext('worker-invalid');
    expect(claimedInvalid?.id).toBe(invalidLease.job.id);
    await expect(
      processingJobsService.completeSuccessfully(
        invalidLease.job.id,
        'worker-invalid',
        { ...metadata, videoCodec: 'hevc' },
      ),
    ).rejects.toBeInstanceOf(VideoProcessingResultInvalidException);
  });

  it('keeps a recoverable completing session when job creation fails', async () => {
    const owner = await createOwner(dataSource);
    const draft = await videosService.createDraft(owner.id, {
      title: 'Rollback completion test',
    });
    const upload = await startUpload(owner.id, draft.public_id);

    await dataSource.query(`
      CREATE OR REPLACE FUNCTION fail_video_job_insert() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'injected job insert failure';
      END;
      $$;
    `);
    await dataSource.query(`
      CREATE TRIGGER fail_video_job_insert_trigger
      BEFORE INSERT ON "video_processing_jobs"
      FOR EACH ROW EXECUTE FUNCTION fail_video_job_insert();
    `);

    try {
      await expect(
        videosService.completeUpload(
          owner.id,
          draft.public_id,
          upload.uploadSession.id,
        ),
      ).rejects.toThrow('injected job insert failure');
    } finally {
      await dataSource.query(
        'DROP TRIGGER IF EXISTS fail_video_job_insert_trigger ON "video_processing_jobs"',
      );
      await dataSource.query('DROP FUNCTION IF EXISTS fail_video_job_insert()');
    }

    const unchangedVideo = await dataSource
      .getRepository(Video)
      .findOneBy({ id: draft.id });
    const unchangedSession = await dataSource
      .getRepository(VideoUploadSession)
      .findOneBy({ id: upload.uploadSession.id });

    expect(unchangedVideo?.status).toBe('uploading');
    expect(unchangedSession?.state).toBe('completing');
    expect(
      await dataSource.getRepository(VideoProcessingJob).countBy({
        video_id: draft.id,
      }),
    ).toBe(0);

    await dataSource.query(
      `UPDATE "video_upload_sessions"
       SET "updated_at" = CURRENT_TIMESTAMP - INTERVAL '10 minutes'
       WHERE "id" = $1`,
      [upload.uploadSession.id],
    );

    await uploadSessionReconciliationService.reconcileExpiredSessions();

    const recoveredVideo = await dataSource
      .getRepository(Video)
      .findOneBy({ id: draft.id });
    const recoveredSession = await dataSource
      .getRepository(VideoUploadSession)
      .findOneBy({ id: upload.uploadSession.id });
    expect(recoveredVideo?.status).toBe('processing');
    expect(recoveredSession?.state).toBe('completed');
    expect(objectStorageMock.completeMultipartUpload).toHaveBeenCalledTimes(2);
    expect(
      await dataSource.getRepository(VideoProcessingJob).countBy({
        video_id: draft.id,
      }),
    ).toBe(1);
  });

  async function createOwner(
    source: DataSource,
  ): Promise<{ id: string; channelId: string }> {
    const userRepository = source.getRepository(User);
    const user = await userRepository.save(
      userRepository.create({
        email: `video-owner-${randomUUID()}@streamtube.local`,
        password: 'integration-test-password',
        is_confirmed: true,
      }),
    );
    const channelRepository = source.getRepository(Channel);
    const channel = await channelRepository.save(
      channelRepository.create({
        name: 'Video Owner Channel',
        nickname: `video-${randomUUID().slice(0, 8)}`,
        description: null,
        user_id: user.id,
      }),
    );

    return { id: user.id, channelId: channel.id };
  }

  async function createQueuedVideo(ownerId: string, title: string) {
    const draft = await videosService.createDraft(ownerId, { title });
    const upload = await startUpload(ownerId, draft.public_id);
    await videosService.completeUpload(
      ownerId,
      draft.public_id,
      upload.uploadSession.id,
    );
    const job = await dataSource.getRepository(VideoProcessingJob).findOneBy({
      video_id: draft.id,
      processing_generation: 1,
    });

    if (!job) {
      throw new Error('Expected upload completion to create a processing job');
    }

    return { draft, job };
  }

  async function startUpload(ownerId: string, publicId: string) {
    return videosService.startUploadSession(ownerId, publicId, {
      declaredSizeBytes: 4096,
      originalFilename: 'sample.mp4',
    });
  }
});
