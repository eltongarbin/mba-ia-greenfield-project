import {
  AbortMultipartUploadCommand,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import appConfig from '../src/config/app.config';
import authConfig from '../src/config/auth.config';
import mailConfig from '../src/config/mail.config';
import storageConfig from '../src/config/storage.config';
import { RefreshToken } from '../src/auth/entities/refresh-token.entity';
import { VerificationToken } from '../src/auth/entities/verification-token.entity';
import { AuthModule } from '../src/auth/auth.module';
import { Channel } from '../src/channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../src/test/create-test-data-source';
import { User } from '../src/users/entities/user.entity';
import { VideoProcessingJob } from '../src/videos/entities/video-processing-job.entity';
import { VideoUploadSession } from '../src/videos/entities/video-upload-session.entity';
import { Video } from '../src/videos/entities/video.entity';
import {
  VIDEO_UPLOAD_MAX_SIZE_BYTES,
  VIDEO_UPLOAD_PART_SIZE_BYTES,
} from '../src/videos/videos.constants';
import { VideosModule } from '../src/videos/videos.module';
import request from 'supertest';
import type { Response as SupertestResponse } from 'supertest';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DataSource } from 'typeorm';
import { performance } from 'node:perf_hooks';
import http from 'node:http';
import https from 'node:https';

const ENABLED = process.env.VIDEO_UPLOAD_10GB_LIVE_MINIO === '1';
const EXPECTED_MINIO_IMAGE = 'minio/minio:RELEASE.2025-09-07T16-13-09Z-cpuv1';
const LOCAL_MINIO_ENDPOINT = 'http://minio:9000';
const TEST_DATABASE_PREFIX = 'streamtube_upload10gb_';
const TEST_BUCKET_PREFIX = 'streamtube-upload-10gb-';
const MAX_PART_URLS_PER_REQUEST = 4;
const MAX_CONCURRENT_PART_UPLOADS = 4;
const STREAM_CHUNK_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_RATE_LIMIT_RETRIES = 20;
const EXPECTED_PART_COUNT = Math.ceil(
  VIDEO_UPLOAD_MAX_SIZE_BYTES / VIDEO_UPLOAD_PART_SIZE_BYTES,
);
const EXPECTED_FINAL_PART_BYTES =
  VIDEO_UPLOAD_MAX_SIZE_BYTES -
  VIDEO_UPLOAD_PART_SIZE_BYTES * (EXPECTED_PART_COUNT - 1);

type PartUploadUrl = {
  partNumber: number;
  expectedSizeBytes: number;
  url: string;
};

type ExpectedStatusSender = (
  send: () => Promise<SupertestResponse>,
  expectedStatus: number,
  operation: string,
) => Promise<SupertestResponse>;

type PartPutResponse = {
  statusCode: number;
  etag?: string;
};

const liveDescribe = ENABLED ? describe : describe.skip;

liveDescribe(
  '10 GB multipart upload against disposable MinIO (live e2e)',
  () => {
    let app: INestApplication | undefined;
    let dataSource: DataSource | undefined;
    let jwtService: JwtService | undefined;
    let minioClient: S3Client | undefined;
    let bucketCreated = false;
    let databaseCleanupAllowed = false;
    let databaseCleanupVerified = false;
    let bucketCleanupVerified = false;
    let rateLimitRetries = 0;
    let signedUrlRefreshRetries = 0;

    beforeAll(async () => {
      assertDisposableEnvironment();
      minioClient = createMinioClient();
      await waitForMinio(minioClient);
      await assertBucketDoesNotExist(
        minioClient,
        requiredEnv('STORAGE_BUCKET'),
      );
      await minioClient.send(
        new CreateBucketCommand({ Bucket: requiredEnv('STORAGE_BUCKET') }),
      );
      bucketCreated = true;

      const moduleBuilder = Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            load: [appConfig, authConfig, mailConfig, storageConfig],
          }),
          TypeOrmModule.forRoot(
            createTestDataSource([
              User,
              Channel,
              RefreshToken,
              VerificationToken,
              Video,
              VideoProcessingJob,
              VideoUploadSession,
            ]).options,
          ),
          AuthModule,
          VideosModule,
        ],
      });
      const moduleFixture: TestingModule = await moduleBuilder.compile();
      app = moduleFixture.createNestApplication();
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          forbidNonWhitelisted: true,
          transform: true,
        }),
      );
      app.useGlobalFilters(
        new DomainExceptionFilter(),
        new ValidationExceptionFilter(),
      );
      const initializedDataSource = app.get(DataSource);
      dataSource = initializedDataSource;
      jwtService = app.get(JwtService);
      await app.init();
      await assertDatabaseIsEmpty(initializedDataSource);
      databaseCleanupAllowed = true;
    }, 120_000);

    afterAll(async () => {
      const cleanupErrors: string[] = [];

      if (databaseCleanupAllowed && dataSource?.isInitialized) {
        try {
          await cleanAllTables(dataSource);
          const remainingCounts = await Promise.all([
            dataSource.getRepository(User).count(),
            dataSource.getRepository(Channel).count(),
            dataSource.getRepository(RefreshToken).count(),
            dataSource.getRepository(VerificationToken).count(),
            dataSource.getRepository(Video).count(),
            dataSource.getRepository(VideoUploadSession).count(),
            dataSource.getRepository(VideoProcessingJob).count(),
          ]);
          if (remainingCounts.some((count) => count !== 0)) {
            cleanupErrors.push('test database still contains application rows');
          } else {
            databaseCleanupVerified = true;
          }
        } catch {
          cleanupErrors.push('test database cleanup could not be verified');
        }
      }

      if (bucketCreated && minioClient) {
        try {
          await cleanDisposableBucket(
            minioClient,
            requiredEnv('STORAGE_BUCKET'),
          );
          await minioClient.send(
            new DeleteBucketCommand({ Bucket: requiredEnv('STORAGE_BUCKET') }),
          );
          await assertBucketDoesNotExist(
            minioClient,
            requiredEnv('STORAGE_BUCKET'),
          );
          bucketCleanupVerified = true;
        } catch {
          cleanupErrors.push('test bucket cleanup could not be verified');
        }
      }

      try {
        await app?.close();
      } catch {
        cleanupErrors.push('Nest test application did not close cleanly');
      }
      minioClient?.destroy();

      if (databaseCleanupVerified && bucketCleanupVerified) {
        console.info(
          '[10GB LIVE] cleanup verified: disposable bucket deleted and application tables empty',
        );
      }
      if (cleanupErrors.length > 0) {
        throw new Error(
          `10 GB live-test cleanup failed: ${cleanupErrors.join('; ')}`,
        );
      }
    }, 120_000);

    it(
      'streams exactly 10,000,000,000 bytes, completes the upload, and persists processing state',
      async () => {
        if (!app || !dataSource || !jwtService || !minioClient) {
          throw new Error('Live MinIO test environment was not initialized');
        }
        expect(VIDEO_UPLOAD_MAX_SIZE_BYTES).toBe(10_000_000_000);
        expect(EXPECTED_PART_COUNT).toBe(149);
        expect(EXPECTED_FINAL_PART_BYTES).toBe(67_888_128);
        const owner = await createOwner(dataSource);
        const authorization = await authorizationHeader(jwtService, owner);
        const draft = await sendExpectedStatus(
          async () =>
            await httpRequest(app!)
              .post('/videos')
              .set('Authorization', authorization)
              .send({
                title: 'Disposable 10 GB MinIO upload',
                description: 'Live multipart size validation',
              }),
          201,
          'video draft creation',
        );
        const videoId = readResponseBody<{ videoId: string }>(draft).videoId;
        expect(videoId).toEqual(expect.any(String));

        const sessionResponse = await sendExpectedStatus(
          async () =>
            await httpRequest(app!)
              .post(`/videos/${videoId}/upload-sessions`)
              .set('Authorization', authorization)
              .send({
                declaredSizeBytes: VIDEO_UPLOAD_MAX_SIZE_BYTES,
                originalFilename: 'max-size-validation.mp4',
              }),
          201,
          'upload session creation',
        );
        const uploadSession = readResponseBody<{
          uploadSession: {
            id: string;
            state: string;
            partCount: number;
            partSizeBytes: number;
          };
        }>(sessionResponse).uploadSession;
        expect(uploadSession).toMatchObject({
          state: 'active',
          partCount: EXPECTED_PART_COUNT,
          partSizeBytes: VIDEO_UPLOAD_PART_SIZE_BYTES,
        });

        const sessionWithStorageCoordinates = await dataSource
          .getRepository(VideoUploadSession)
          .createQueryBuilder('uploadSession')
          .addSelect('uploadSession.storage_upload_id')
          .addSelect('uploadSession.source_bucket')
          .addSelect('uploadSession.source_key')
          .where('uploadSession.id = :sessionId', {
            sessionId: uploadSession.id,
          })
          .getOneOrFail();
        expect(sessionWithStorageCoordinates.source_bucket).toBe(
          requiredEnv('STORAGE_BUCKET'),
        );
        expect(sessionWithStorageCoordinates.source_key).toMatch(
          new RegExp(`^source/${videoId}/`),
        );

        const firstPartNumbers = [1, 2, 3, 4];
        const firstPartUrls = await createPartUploadUrls(
          app,
          authorization,
          videoId,
          uploadSession.id,
          firstPartNumbers,
          sendExpectedStatus,
        );
        const firstPartUrl = partUrlByNumber(firstPartUrls, 1);
        const mismatchedLengthResponse = await putGeneratedPart(
          firstPartUrl.url,
          1,
          1,
          1,
        );
        expect(mismatchedLengthResponse.statusCode).toBe(403);

        const partsAfterMismatch = await minioClient.send(
          new ListPartsCommand({
            Bucket: sessionWithStorageCoordinates.source_bucket,
            Key: sessionWithStorageCoordinates.source_key,
            UploadId: sessionWithStorageCoordinates.storage_upload_id,
          }),
        );
        expect(partsAfterMismatch.Parts ?? []).toHaveLength(0);

        const transferStartedAt = performance.now();
        let uploadedBytes = 0;
        let uploadedPartCount = 0;

        for (
          let offset = 0;
          offset < EXPECTED_PART_COUNT;
          offset += MAX_PART_URLS_PER_REQUEST
        ) {
          const partNumbers = Array.from(
            {
              length: Math.min(
                MAX_PART_URLS_PER_REQUEST,
                EXPECTED_PART_COUNT - offset,
              ),
            },
            (_, index) => offset + index + 1,
          );
          const urls =
            offset === 0
              ? firstPartUrls
              : await createPartUploadUrls(
                  app,
                  authorization,
                  videoId,
                  uploadSession.id,
                  partNumbers,
                  sendExpectedStatus,
                );
          if (urls.length > MAX_CONCURRENT_PART_UPLOADS) {
            throw new Error(
              'The test attempted more than four concurrent parts',
            );
          }

          const results = await Promise.allSettled(
            urls.map(async (part) => {
              let result = await putGeneratedPart(
                part.url,
                part.partNumber,
                part.expectedSizeBytes,
                part.expectedSizeBytes,
              );
              if (result.statusCode === 403) {
                signedUrlRefreshRetries += 1;
                const refreshedUrls = await createPartUploadUrls(
                  app!,
                  authorization,
                  videoId,
                  uploadSession.id,
                  [part.partNumber],
                  sendExpectedStatus,
                );
                const refreshedPart = partUrlByNumber(
                  refreshedUrls,
                  part.partNumber,
                );
                result = await putGeneratedPart(
                  refreshedPart.url,
                  refreshedPart.partNumber,
                  refreshedPart.expectedSizeBytes,
                  refreshedPart.expectedSizeBytes,
                );
              }
              if (result.statusCode !== 200 || !result.etag) {
                throw new Error(
                  `part ${part.partNumber} did not upload successfully`,
                );
              }
              return part.expectedSizeBytes;
            }),
          );
          const failedParts = results.flatMap((result, index) =>
            result.status === 'rejected' ? [urls[index].partNumber] : [],
          );
          if (failedParts.length > 0) {
            throw new Error(
              `MinIO part upload failed for part numbers: ${failedParts.join(', ')}`,
            );
          }
          uploadedBytes += results.reduce(
            (total, result) =>
              total + (result.status === 'fulfilled' ? result.value : 0),
            0,
          );
          uploadedPartCount += urls.length;
          if (
            uploadedPartCount % 20 === 0 ||
            uploadedPartCount === EXPECTED_PART_COUNT
          ) {
            console.info(
              `[10GB LIVE] uploaded parts=${uploadedPartCount}/${EXPECTED_PART_COUNT}; bytes=${uploadedBytes}; url-refresh-retries=${signedUrlRefreshRetries}; rate-limit-retries=${rateLimitRetries}`,
            );
          }
        }

        const transferSeconds = (performance.now() - transferStartedAt) / 1000;
        expect(uploadedPartCount).toBe(EXPECTED_PART_COUNT);
        expect(uploadedBytes).toBe(VIDEO_UPLOAD_MAX_SIZE_BYTES);

        const providerParts = await minioClient.send(
          new ListPartsCommand({
            Bucket: sessionWithStorageCoordinates.source_bucket,
            Key: sessionWithStorageCoordinates.source_key,
            UploadId: sessionWithStorageCoordinates.storage_upload_id,
          }),
        );
        expect(providerParts.IsTruncated).not.toBe(true);
        const uploadedParts = [...(providerParts.Parts ?? [])].sort(
          (left, right) => (left.PartNumber ?? 0) - (right.PartNumber ?? 0),
        );
        expect(uploadedParts).toHaveLength(EXPECTED_PART_COUNT);
        uploadedParts.forEach((part, index) => {
          const partNumber = index + 1;
          expect(part.PartNumber).toBe(partNumber);
          expect(part.Size).toBe(expectedPartSize(partNumber));
          expect(part.ETag).toEqual(expect.any(String));
        });
        expect(
          uploadedParts.reduce((total, part) => total + (part.Size ?? 0), 0),
        ).toBe(VIDEO_UPLOAD_MAX_SIZE_BYTES);

        const progress = await sendExpectedStatus(
          async () =>
            await httpRequest(app!)
              .get(`/videos/${videoId}/upload-sessions/${uploadSession.id}`)
              .set('Authorization', authorization),
          200,
          'upload progress verification',
        );
        const progressBody = readResponseBody<{
          uploadedParts: Array<{ partNumber: number; sizeBytes: number }>;
        }>(progress);
        expect(progressBody.uploadedParts).toHaveLength(EXPECTED_PART_COUNT);
        expect(progressBody.uploadedParts[0]).toMatchObject({
          partNumber: 1,
          sizeBytes: VIDEO_UPLOAD_PART_SIZE_BYTES,
        });
        expect(
          progressBody.uploadedParts[EXPECTED_PART_COUNT - 1],
        ).toMatchObject({
          partNumber: EXPECTED_PART_COUNT,
          sizeBytes: EXPECTED_FINAL_PART_BYTES,
        });

        const completion = await sendExpectedStatus(
          async () =>
            await httpRequest(app!)
              .post(
                `/videos/${videoId}/upload-sessions/${uploadSession.id}/complete`,
              )
              .set('Authorization', authorization),
          202,
          'multipart completion',
        );
        expect(completion.body).toMatchObject({
          videoId,
          status: 'processing',
          visibility: 'private',
        });

        const completedObject = await minioClient.send(
          new HeadObjectCommand({
            Bucket: sessionWithStorageCoordinates.source_bucket,
            Key: sessionWithStorageCoordinates.source_key,
          }),
        );
        expect(completedObject.ContentLength).toBe(VIDEO_UPLOAD_MAX_SIZE_BYTES);

        const processingStatus = await sendExpectedStatus(
          async () =>
            await httpRequest(app!)
              .get(`/videos/${videoId}/processing-status`)
              .set('Authorization', authorization),
          200,
          'processing status verification',
        );
        expect(processingStatus.body).toMatchObject({
          videoId,
          status: 'processing',
          failureCode: null,
          failureMessage: null,
        });

        const storedVideo = await dataSource
          .getRepository(Video)
          .findOneByOrFail({ public_id: videoId });
        expect(storedVideo).toMatchObject({
          status: 'processing',
          visibility: 'private',
          size_bytes: String(VIDEO_UPLOAD_MAX_SIZE_BYTES),
        });
        const completedSession = await dataSource
          .getRepository(VideoUploadSession)
          .findOneByOrFail({ id: uploadSession.id });
        expect(completedSession).toMatchObject({
          state: 'completed',
          expected_size_bytes: String(VIDEO_UPLOAD_MAX_SIZE_BYTES),
        });
        const jobs = await dataSource
          .getRepository(VideoProcessingJob)
          .find({ where: { video_id: storedVideo.id } });
        expect(jobs).toHaveLength(1);
        expect(jobs[0]).toMatchObject({ state: 'pending', attempt_count: 0 });

        console.info(
          `[10GB LIVE] completed: image=${EXPECTED_MINIO_IMAGE}; bytes=${VIDEO_UPLOAD_MAX_SIZE_BYTES}; parts=${EXPECTED_PART_COUNT}; part-size=${VIDEO_UPLOAD_PART_SIZE_BYTES}; final-part=${EXPECTED_FINAL_PART_BYTES}; max-concurrency=${MAX_CONCURRENT_PART_UPLOADS}; transfer-seconds=${transferSeconds.toFixed(1)}; signed-size-mismatch-http=${mismatchedLengthResponse.statusCode}; url-refresh-retries=${signedUrlRefreshRetries}; rate-limit-retries=${rateLimitRetries}; head-object-bytes=${completedObject.ContentLength}; video-status=${storedVideo.status}; processing-job=${jobs[0].state}`,
        );
      },
      4 * 60 * 60 * 1000,
    );

    async function sendExpectedStatus(
      send: () => Promise<SupertestResponse>,
      expectedStatus: number,
      operation: string,
    ): Promise<SupertestResponse> {
      for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
        const response = await send();
        if (response.status === 429) {
          if (attempt === MAX_RATE_LIMIT_RETRIES) {
            throw new Error(
              `${operation} exceeded the rate-limit retry budget`,
            );
          }
          rateLimitRetries += 1;
          await delay(rateLimitRetryDelay(response.headers['retry-after']));
          continue;
        }
        if (response.status !== expectedStatus) {
          throw new Error(`${operation} returned HTTP ${response.status}`);
        }
        return response;
      }
      throw new Error(`${operation} did not complete`);
    }
  },
);

async function createPartUploadUrls(
  app: INestApplication,
  authorization: string,
  videoId: string,
  sessionId: string,
  partNumbers: number[],
  sendExpectedStatus: ExpectedStatusSender,
): Promise<PartUploadUrl[]> {
  if (
    partNumbers.length === 0 ||
    partNumbers.length > MAX_PART_URLS_PER_REQUEST
  ) {
    throw new Error('The test requested an invalid part URL batch size');
  }
  const response = await sendExpectedStatus(
    async () =>
      await request(app.getHttpServer() as Parameters<typeof request>[0])
        .post(`/videos/${videoId}/upload-sessions/${sessionId}/part-urls`)
        .set('Authorization', authorization)
        .send({ partNumbers }),
    200,
    `part URL creation for batch beginning with part ${partNumbers[0]}`,
  );

  if (
    !Array.isArray(response.body) ||
    response.body.length !== partNumbers.length
  ) {
    throw new Error('part URL endpoint returned an unexpected number of URLs');
  }
  const entries = response.body as PartUploadUrl[];
  for (const partNumber of partNumbers) {
    const entry = entries.find(
      (candidate) => candidate.partNumber === partNumber,
    );
    if (
      !entry ||
      entry.expectedSizeBytes !== expectedPartSize(partNumber) ||
      typeof entry.url !== 'string'
    ) {
      throw new Error(`part URL response was invalid for part ${partNumber}`);
    }
    let origin: string;
    try {
      origin = new URL(entry.url).origin;
    } catch {
      throw new Error(`part URL response was malformed for part ${partNumber}`);
    }
    if (origin !== LOCAL_MINIO_ENDPOINT) {
      throw new Error(
        `part URL for part ${partNumber} used an unexpected endpoint`,
      );
    }
  }
  return entries;
}

function partUrlByNumber(
  urls: PartUploadUrl[],
  partNumber: number,
): PartUploadUrl {
  const part = urls.find((candidate) => candidate.partNumber === partNumber);
  if (!part) {
    throw new Error(`part URL response did not include part ${partNumber}`);
  }
  return part;
}

async function putGeneratedPart(
  signedUrl: string,
  partNumber: number,
  bodySizeBytes: number,
  headerSizeBytes: number,
): Promise<PartPutResponse> {
  const target = new URL(signedUrl);
  const transport = target.protocol === 'https:' ? https : http;
  const clientRequest = transport.request(target, {
    method: 'PUT',
    headers: { 'content-length': String(headerSizeBytes) },
  });
  let responseReceived = false;
  let resolveResult: ((value: PartPutResponse) => void) | undefined;
  let rejectResult: ((reason: Error) => void) | undefined;
  const resultPromise = new Promise<PartPutResponse>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  clientRequest.once('response', (response) => {
    responseReceived = true;
    const statusCode = response.statusCode ?? 0;
    const etagHeader = response.headers.etag as string | string[] | undefined;
    const etag = Array.isArray(etagHeader) ? etagHeader[0] : etagHeader;
    response.resume();
    response.once('end', () => resolveResult?.({ statusCode, etag }));
    response.once('error', () =>
      rejectResult?.(new Error(`MinIO response failed for part ${partNumber}`)),
    );
  });
  clientRequest.once('error', () => {
    if (!responseReceived) {
      rejectResult?.(new Error(`MinIO request failed for part ${partNumber}`));
    }
  });
  clientRequest.setTimeout(REQUEST_TIMEOUT_MS, () => {
    clientRequest.destroy(
      new Error(`MinIO request timed out for part ${partNumber}`),
    );
  });

  try {
    let remainingBytes = bodySizeBytes;
    const fullChunk = Buffer.alloc(
      Math.min(STREAM_CHUNK_BYTES, Math.max(1, bodySizeBytes)),
      partNumber % 251,
    );
    while (remainingBytes > 0) {
      const nextChunk = fullChunk.subarray(
        0,
        Math.min(fullChunk.length, remainingBytes),
      );
      if (!clientRequest.write(nextChunk)) {
        await once(clientRequest, 'drain');
      }
      remainingBytes -= nextChunk.length;
    }
    clientRequest.end();
  } catch {
    if (!responseReceived) {
      clientRequest.destroy();
      rejectResult?.(new Error(`MinIO request failed for part ${partNumber}`));
    }
  }

  return resultPromise;
}

async function assertDatabaseIsEmpty(dataSource: DataSource): Promise<void> {
  const applicationRowCounts = await Promise.all([
    dataSource.getRepository(User).count(),
    dataSource.getRepository(Channel).count(),
    dataSource.getRepository(RefreshToken).count(),
    dataSource.getRepository(VerificationToken).count(),
    dataSource.getRepository(Video).count(),
    dataSource.getRepository(VideoProcessingJob).count(),
    dataSource.getRepository(VideoUploadSession).count(),
  ]);
  if (applicationRowCounts.some((count) => count !== 0)) {
    throw new Error(
      'Refusing to run against a non-empty disposable 10 GB test database',
    );
  }
}

async function createOwner(
  dataSource: DataSource,
): Promise<{ id: string; email: string }> {
  const userRepository = dataSource.getRepository(User);
  const user = await userRepository.save(
    userRepository.create({
      email: `video-upload-10gb-${randomUUID()}@streamtube.local`,
      password: 'disposable-integration-test-password',
      is_confirmed: true,
    }),
  );
  const channelRepository = dataSource.getRepository(Channel);
  await channelRepository.save(
    channelRepository.create({
      name: 'Disposable 10 GB Upload Channel',
      nickname: `upload10gb-${randomUUID().slice(0, 8)}`,
      description: null,
      user_id: user.id,
    }),
  );
  return { id: user.id, email: user.email };
}

async function authorizationHeader(
  jwtService: JwtService,
  user: { id: string; email: string },
): Promise<string> {
  const token = await jwtService.signAsync({
    sub: user.id,
    email: user.email,
    jti: randomUUID(),
  });
  return `Bearer ${token}`;
}

function httpRequest(app: INestApplication): ReturnType<typeof request> {
  return request(app.getHttpServer() as Parameters<typeof request>[0]);
}

function readResponseBody<T>(response: SupertestResponse): T {
  return response.body as T;
}

function expectedPartSize(partNumber: number): number {
  return partNumber === EXPECTED_PART_COUNT
    ? EXPECTED_FINAL_PART_BYTES
    : VIDEO_UPLOAD_PART_SIZE_BYTES;
}

function createMinioClient(): S3Client {
  return new S3Client({
    endpoint: LOCAL_MINIO_ENDPOINT,
    region: requiredEnv('STORAGE_REGION'),
    credentials: {
      accessKeyId: requiredEnv('STORAGE_ACCESS_KEY_ID'),
      secretAccessKey: requiredEnv('STORAGE_SECRET_ACCESS_KEY'),
    },
    forcePathStyle: true,
  });
}

function assertDisposableEnvironment(): void {
  const databaseName = requiredEnv('DB_NAME');
  const bucket = requiredEnv('STORAGE_BUCKET');
  if (
    !new RegExp(`^${TEST_DATABASE_PREFIX}[a-z0-9]{8,20}$`).test(databaseName)
  ) {
    throw new Error(
      'Refusing to run: DB_NAME is not a disposable 10 GB test database',
    );
  }
  if (!new RegExp(`^${TEST_BUCKET_PREFIX}[a-z0-9]{8,20}$`).test(bucket)) {
    throw new Error(
      'Refusing to run: STORAGE_BUCKET is not a disposable 10 GB test bucket',
    );
  }
  if (
    process.env.DB_HOST !== 'db' ||
    process.env.STORAGE_ENDPOINT_INTERNAL !== LOCAL_MINIO_ENDPOINT ||
    process.env.STORAGE_ENDPOINT_PUBLIC !== LOCAL_MINIO_ENDPOINT
  ) {
    throw new Error(
      'Refusing to run: test endpoints must resolve to the local Compose MinIO service',
    );
  }
  if (requiredEnv('VIDEO_UPLOAD_10GB_LIVE_MINIO') !== '1') {
    throw new Error('The explicit 10 GB live-MinIO opt-in is required');
  }
}

async function waitForMinio(client: S3Client): Promise<void> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      await client.send(new ListBucketsCommand({}));
      return;
    } catch {
      await delay(1000);
    }
  }
  throw new Error('Local MinIO did not become ready within 120 seconds');
}

async function assertBucketDoesNotExist(
  client: S3Client,
  bucket: string,
): Promise<void> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch (error) {
    if (isNotFound(error)) {
      return;
    }
    throw new Error(
      'Could not safely verify the disposable MinIO bucket state',
    );
  }
  throw new Error(
    'Refusing to use a disposable MinIO bucket that already exists',
  );
}

async function cleanDisposableBucket(
  client: S3Client,
  bucket: string,
): Promise<void> {
  for (;;) {
    const uploads = await client.send(
      new ListMultipartUploadsCommand({ Bucket: bucket }),
    );
    const activeUploads = uploads.Uploads ?? [];
    if (activeUploads.length === 0) {
      break;
    }
    for (const upload of activeUploads) {
      if (!upload.Key || !upload.UploadId) {
        throw new Error(
          'MinIO returned an incomplete multipart upload listing',
        );
      }
      await client.send(
        new AbortMultipartUploadCommand({
          Bucket: bucket,
          Key: upload.Key,
          UploadId: upload.UploadId,
        }),
      );
    }
  }

  for (;;) {
    const objects = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1000 }),
    );
    const keys = (objects.Contents ?? [])
      .map((object) => object.Key)
      .filter((key): key is string => typeof key === 'string');
    if (keys.length === 0) {
      break;
    }
    await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
      }),
    );
  }
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const candidate = error as {
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  return (
    candidate.$metadata?.httpStatusCode === 404 ||
    candidate.name === 'NotFound' ||
    candidate.name === 'NoSuchBucket'
  );
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Required environment variable ${name} is missing`);
  }
  return value;
}

function rateLimitRetryDelay(
  retryAfterHeader: string | string[] | undefined,
): number {
  const retryAfter = Array.isArray(retryAfterHeader)
    ? Number(retryAfterHeader[0])
    : Number(retryAfterHeader);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.ceil(retryAfter * 1000) + 250;
  }
  return 60_250;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
