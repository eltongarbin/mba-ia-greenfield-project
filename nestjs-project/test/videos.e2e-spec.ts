import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ThrottlerStorage,
  type ThrottlerStorageService,
} from '@nestjs/throttler';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import appConfig from '../src/config/app.config';
import authConfig from '../src/config/auth.config';
import mailConfig from '../src/config/mail.config';
import storageConfig from '../src/config/storage.config';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { RefreshToken } from '../src/auth/entities/refresh-token.entity';
import { AuthModule } from '../src/auth/auth.module';
import { VerificationToken } from '../src/auth/entities/verification-token.entity';
import { Channel } from '../src/channels/entities/channel.entity';
import { S3ObjectStorageService } from '../src/storage/s3-object-storage.service';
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

const ALL_ENTITIES = [
  User,
  Channel,
  RefreshToken,
  VerificationToken,
  Video,
  VideoProcessingJob,
  VideoUploadSession,
];

interface VideoIdResponse {
  videoId: string;
  id?: string;
}

interface UploadSessionResponse {
  uploadSession: {
    id: string;
    state: string;
    partCount: number;
    partSizeBytes: number;
  };
}

interface ErrorResponse {
  error: string;
}

interface PartUploadUrlResponse {
  partNumber: number;
  expectedSizeBytes: number;
  url: string;
}

interface UploadProgressResponse {
  session: { id: string };
}

const liveMinioEnabled = process.env.VIDEO_RANGE_LIVE_MINIO === '1';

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
  createObjectReadUrl: jest.fn(() =>
    Promise.resolve('https://storage.example.test/signed-read'),
  ),
  createObjectHeadUrl: jest.fn(() =>
    Promise.resolve('https://storage.example.test/signed-head'),
  ),
};

describe('VideosController (e2e)', () => {
  let app: INestApplication;
  let dataSource: DataSource;
  let jwtService: JwtService;
  let liveMinioClient: S3Client | undefined;

  beforeAll(async () => {
    const moduleBuilder = Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [appConfig, authConfig, mailConfig, storageConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        AuthModule,
        VideosModule,
      ],
    });

    if (liveMinioEnabled) {
      liveMinioClient = new S3Client({
        endpoint: process.env.STORAGE_ENDPOINT_INTERNAL ?? 'http://minio:9000',
        region: process.env.STORAGE_REGION ?? 'us-east-1',
        credentials: {
          accessKeyId: process.env.STORAGE_ACCESS_KEY_ID ?? 'streamtube',
          secretAccessKey:
            process.env.STORAGE_SECRET_ACCESS_KEY ??
            'streamtube-development-secret',
        },
        forcePathStyle: true,
      });
    } else {
      moduleBuilder
        .overrideProvider(S3ObjectStorageService)
        .useValue(objectStorageMock);
    }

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
    dataSource = app.get(DataSource);
    jwtService = app.get(JwtService);
    await app.init();
  }, 30000);

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    liveMinioClient?.destroy();
  });

  function httpRequest(): ReturnType<typeof request> {
    return request(app.getHttpServer() as Parameters<typeof request>[0]);
  }

  function responseBody<T>(response: { body: unknown }): T {
    return response.body as T;
  }

  it('enforces authentication, validation, and upload ownership', async () => {
    const owner = await createOwner(dataSource);
    const otherOwner = await createOwner(dataSource);
    const ownerAuthorization = await authorizationHeader(owner);
    const otherAuthorization = await authorizationHeader(otherOwner);

    const missingToken = await httpRequest()
      .post('/videos')
      .send({ title: 'Unauthenticated' })
      .expect(401);
    expect(missingToken.body).toMatchObject({
      statusCode: 401,
      error: 'INVALID_TOKEN',
      message: 'Token is invalid',
    });

    const invalidToken = await httpRequest()
      .post('/videos')
      .set('Authorization', 'Bearer invalid-token')
      .send({ title: 'Invalid token' })
      .expect(401);
    expect(invalidToken.body).toMatchObject({
      statusCode: 401,
      error: 'INVALID_TOKEN',
      message: 'Token is invalid',
    });

    const invalidDraft = await httpRequest()
      .post('/videos')
      .set('Authorization', ownerAuthorization)
      .send({ title: '', unexpected: true })
      .expect(400);
    expect(invalidDraft.body).toMatchObject({
      statusCode: 400,
      error: 'VALIDATION_ERROR',
    });

    const draftResponse = await httpRequest()
      .post('/videos')
      .set('Authorization', ownerAuthorization)
      .send({ title: 'HTTP upload lifecycle', description: 'e2e draft' })
      .expect(201);
    expect(draftResponse.body).toMatchObject({
      title: 'HTTP upload lifecycle',
      description: 'e2e draft',
      visibility: 'private',
      status: 'draft',
    });
    expect(responseBody<VideoIdResponse>(draftResponse).id).toBeUndefined();
    const videoId = responseBody<VideoIdResponse>(draftResponse).videoId;

    const invalidSession = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions`)
      .set('Authorization', ownerAuthorization)
      .send({ declaredSizeBytes: 0, originalFilename: 'sample.mp4' })
      .expect(400);
    expect(responseBody<ErrorResponse>(invalidSession).error).toBe(
      'VALIDATION_ERROR',
    );

    const sessionResponse = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions`)
      .set('Authorization', ownerAuthorization)
      .send({ declaredSizeBytes: 4096, originalFilename: 'sample.mp4' })
      .expect(201);
    const uploadSession =
      responseBody<UploadSessionResponse>(sessionResponse).uploadSession;
    const sessionId = uploadSession.id;
    expect(uploadSession).toMatchObject({
      state: 'active',
      partCount: 1,
      partSizeBytes: 64 * 1024 * 1024,
    });
    expect(JSON.stringify(sessionResponse.body)).not.toContain(
      'storage_upload_id',
    );
    expect(JSON.stringify(sessionResponse.body)).not.toContain('private-video');

    const currentProgress = await httpRequest()
      .get(`/videos/${videoId}/upload-sessions/current`)
      .set('Authorization', ownerAuthorization)
      .expect(200);
    expect(currentProgress.body).toMatchObject({
      session: { id: sessionId, state: 'active' },
      uploadedParts: [{ partNumber: 1, sizeBytes: 4096 }],
    });

    const sessionProgress = await httpRequest()
      .get(`/videos/${videoId}/upload-sessions/${sessionId}`)
      .set('Authorization', ownerAuthorization)
      .expect(200);
    expect(
      responseBody<UploadProgressResponse>(sessionProgress).session.id,
    ).toBe(sessionId);

    const foreignProgress = await httpRequest()
      .get(`/videos/${videoId}/upload-sessions/${sessionId}`)
      .set('Authorization', otherAuthorization)
      .expect(404);
    expect(foreignProgress.body).toMatchObject({
      statusCode: 404,
      error: 'VIDEO_NOT_FOUND',
    });
  });

  it('returns 413 for an oversized upload before opening multipart storage', async () => {
    const owner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const draftResponse = await httpRequest()
      .post('/videos')
      .set('Authorization', authorization)
      .send({ title: 'Oversized upload contract' })
      .expect(201);
    const videoId = responseBody<VideoIdResponse>(draftResponse).videoId;

    const response = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions`)
      .set('Authorization', authorization)
      .send({
        declaredSizeBytes: VIDEO_UPLOAD_MAX_SIZE_BYTES + 1,
        originalFilename: 'oversized.mp4',
      })
      .expect(413);

    expect(response.body).toMatchObject({
      statusCode: 413,
      error: 'VIDEO_TOO_LARGE',
    });
    expect(objectStorageMock.beginMultipartUpload).not.toHaveBeenCalled();
  });

  it('accepts the exact maximum declared size with a bounded final part', async () => {
    const owner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const draft = await httpRequest()
      .post('/videos')
      .set('Authorization', authorization)
      .send({ title: 'Maximum upload boundary' })
      .expect(201);
    const videoId = responseBody<VideoIdResponse>(draft).videoId;

    const session = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions`)
      .set('Authorization', authorization)
      .send({
        declaredSizeBytes: VIDEO_UPLOAD_MAX_SIZE_BYTES,
        originalFilename: 'maximum.mp4',
      })
      .expect(201);
    const uploadSession =
      responseBody<UploadSessionResponse>(session).uploadSession;
    const expectedPartCount = Math.ceil(
      VIDEO_UPLOAD_MAX_SIZE_BYTES / VIDEO_UPLOAD_PART_SIZE_BYTES,
    );
    const expectedLastPartSize =
      VIDEO_UPLOAD_MAX_SIZE_BYTES -
      VIDEO_UPLOAD_PART_SIZE_BYTES * (expectedPartCount - 1);

    expect(uploadSession).toMatchObject({
      state: 'active',
      partCount: expectedPartCount,
      partSizeBytes: VIDEO_UPLOAD_PART_SIZE_BYTES,
    });

    const partUrls = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions/${uploadSession.id}/part-urls`)
      .set('Authorization', authorization)
      .send({ partNumbers: [1, expectedPartCount] })
      .expect(200);

    expect(responseBody<PartUploadUrlResponse[]>(partUrls)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          partNumber: 1,
          expectedSizeBytes: VIDEO_UPLOAD_PART_SIZE_BYTES,
        }),
        expect.objectContaining({
          partNumber: expectedPartCount,
          expectedSizeBytes: expectedLastPartSize,
        }),
      ]),
    );
    expect(objectStorageMock.createPartUploadUrl).toHaveBeenNthCalledWith(
      1,
      'private-video',
      expect.any(String),
      expect.any(String),
      1,
      VIDEO_UPLOAD_PART_SIZE_BYTES,
    );
    expect(objectStorageMock.createPartUploadUrl).toHaveBeenNthCalledWith(
      2,
      'private-video',
      expect.any(String),
      expect.any(String),
      expectedPartCount,
      expectedLastPartSize,
    );
  });

  it('creates bounded part URLs and completes the owner upload flow', async () => {
    const owner = await createOwner(dataSource);
    const otherOwner = await createOwner(dataSource);
    const ownerAuthorization = await authorizationHeader(owner);
    const otherAuthorization = await authorizationHeader(otherOwner);

    const draftResponse = await httpRequest()
      .post('/videos')
      .set('Authorization', ownerAuthorization)
      .send({ title: 'Multipart completion lifecycle' })
      .expect(201);
    const videoId = responseBody<VideoIdResponse>(draftResponse).videoId;

    const sessionResponse = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions`)
      .set('Authorization', ownerAuthorization)
      .send({ declaredSizeBytes: 4096, originalFilename: 'sample.mp4' })
      .expect(201);
    const sessionId =
      responseBody<UploadSessionResponse>(sessionResponse).uploadSession.id;

    const invalidPartUrls = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions/${sessionId}/part-urls`)
      .set('Authorization', ownerAuthorization)
      .send({ partNumbers: [] })
      .expect(400);
    expect(responseBody<ErrorResponse>(invalidPartUrls).error).toBe(
      'VALIDATION_ERROR',
    );

    const partUrls = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions/${sessionId}/part-urls`)
      .set('Authorization', ownerAuthorization)
      .send({ partNumbers: [1] })
      .expect(200);
    const partUrlBodies = responseBody<PartUploadUrlResponse[]>(partUrls);
    expect(partUrlBodies).toHaveLength(1);
    expect(partUrlBodies[0]).toMatchObject({
      partNumber: 1,
      expectedSizeBytes: 4096,
      url: 'https://storage.example.test/signed-part',
    });
    expect(objectStorageMock.createPartUploadUrl).toHaveBeenCalledWith(
      'private-video',
      expect.any(String),
      expect.any(String),
      1,
      4096,
    );

    const completion = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions/${sessionId}/complete`)
      .set('Authorization', ownerAuthorization)
      .expect(202);
    expect(completion.body).toMatchObject({
      videoId,
      status: 'processing',
      visibility: 'private',
    });

    await httpRequest()
      .post(`/videos/${videoId}/upload-sessions/${sessionId}/complete`)
      .set('Authorization', ownerAuthorization)
      .expect(202);
    expect(objectStorageMock.completeMultipartUpload).toHaveBeenCalledTimes(1);
    expect(objectStorageMock.completeMultipartUpload).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: 'private-video' }),
    );

    const processingStatus = await httpRequest()
      .get(`/videos/${videoId}/processing-status`)
      .set('Authorization', ownerAuthorization)
      .expect(200);
    expect(processingStatus.body).toMatchObject({
      videoId,
      status: 'processing',
      failureCode: null,
      failureMessage: null,
    });

    const foreignProcessingStatus = await httpRequest()
      .get(`/videos/${videoId}/processing-status`)
      .set('Authorization', otherAuthorization)
      .expect(404);
    expect(responseBody<ErrorResponse>(foreignProcessingStatus).error).toBe(
      'VIDEO_NOT_FOUND',
    );
  });

  it('cancels an owner upload without returning a response body', async () => {
    const owner = await createOwner(dataSource);
    const otherOwner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const otherAuthorization = await authorizationHeader(otherOwner);
    const draft = await httpRequest()
      .post('/videos')
      .set('Authorization', authorization)
      .send({ title: 'Cancellation HTTP flow' })
      .expect(201);
    const videoId = responseBody<VideoIdResponse>(draft).videoId;
    const session = await httpRequest()
      .post(`/videos/${videoId}/upload-sessions`)
      .set('Authorization', authorization)
      .send({ declaredSizeBytes: 4096, originalFilename: 'cancel.mp4' })
      .expect(201);
    const sessionId =
      responseBody<UploadSessionResponse>(session).uploadSession.id;

    await httpRequest()
      .delete(`/videos/${videoId}/upload-sessions/${sessionId}`)
      .set('Authorization', otherAuthorization)
      .expect(404);
    expect(objectStorageMock.abortMultipartUpload).not.toHaveBeenCalled();

    await httpRequest()
      .delete(`/videos/${videoId}/upload-sessions/${sessionId}`)
      .set('Authorization', authorization)
      .expect(204)
      .expect((response) => expect(response.text).toBe(''));
    await httpRequest()
      .delete(`/videos/${videoId}/upload-sessions/${sessionId}`)
      .set('Authorization', authorization)
      .expect(204);

    expect(objectStorageMock.abortMultipartUpload).toHaveBeenCalledTimes(2);
    expect(objectStorageMock.abortMultipartUpload).toHaveBeenNthCalledWith(
      1,
      'private-video',
      expect.any(String),
      expect.any(String),
    );
  });

  it('redirects public playback to a signed inline URL with a safe filename', async () => {
    const owner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const videoId = await createReadyVideo(
      authorization,
      'public',
      'Café\r\n"clip"\\more.mp4',
    );
    const expectedDisposition =
      'inline; filename="Caf____clip__more.mp4"; filename*=UTF-8\'\'Caf%C3%A9__%22clip%22_more.mp4';

    const response = await httpRequest()
      .get(`/videos/${videoId}/playback`)
      .set('Range', 'bytes=0-9')
      .expect(307);

    expect(response.headers.location).toBe(
      'https://storage.example.test/signed-read',
    );
    expect(objectStorageMock.createObjectReadUrl).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^source/${videoId}/`)),
      86400,
      expectedDisposition,
      'private-video',
    );
  });

  it('returns a media 416 with verified size for unsatisfiable single ranges', async () => {
    const owner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const fixture = liveMinioEnabled
      ? await createReadyPublicVideoWithLiveMinio(authorization)
      : {
          videoId: await createReadyVideo(
            authorization,
            'public',
            'sample.mp4',
          ),
          bucket: 'private-video',
          key: '',
          sizeBytes: 4096,
        };
    const rangeHeader = `bytes=${fixture.sizeBytes}-`;
    let createObjectReadUrlSpy: jest.SpyInstance | undefined;

    try {
      if (liveMinioEnabled) {
        const storageService = app.get(S3ObjectStorageService);
        createObjectReadUrlSpy = jest.spyOn(
          storageService,
          'createObjectReadUrl',
        );
        const signedUrl = await storageService.createObjectReadUrl(
          fixture.key,
          60,
          undefined,
          fixture.bucket,
        );
        const storageResponse = await fetch(signedUrl, {
          headers: { Range: rangeHeader },
        });
        const storageContentRange =
          storageResponse.headers.get('content-range') ?? '<missing>';
        console.info(
          `Live MinIO Range response: status=${storageResponse.status}, Content-Range=${storageContentRange}`,
        );
        expect(storageResponse.status).toBe(416);
        await storageResponse.arrayBuffer();
        createObjectReadUrlSpy.mockClear();
      }

      const playback = await httpRequest()
        .get(`/videos/${fixture.videoId}/playback`)
        .set('Range', rangeHeader)
        .expect(416);
      expect(playback.headers['content-range']).toBe(
        `bytes */${fixture.sizeBytes}`,
      );
      expect(playback.headers.location).toBeUndefined();
      expect(playback.text ?? '').toBe('');

      const download = await httpRequest()
        .get(`/videos/${fixture.videoId}/download`)
        .set('Range', rangeHeader)
        .expect(416);
      expect(download.headers['content-range']).toBe(
        `bytes */${fixture.sizeBytes}`,
      );
      expect(download.headers.location).toBeUndefined();
      expect(download.text ?? '').toBe('');

      if (liveMinioEnabled) {
        expect(createObjectReadUrlSpy).not.toHaveBeenCalled();
      } else {
        expect(objectStorageMock.createObjectReadUrl).not.toHaveBeenCalled();
      }
    } finally {
      createObjectReadUrlSpy?.mockRestore();
      if (liveMinioEnabled && liveMinioClient) {
        await liveMinioClient.send(
          new DeleteObjectCommand({ Bucket: fixture.bucket, Key: fixture.key }),
        );
      }
    }
  });

  const liveMinioTest = liveMinioEnabled ? it : it.skip;

  liveMinioTest(
    'redirects downloads to a signed attachment and preserves satisfiable ranges',
    async () => {
      const owner = await createOwner(dataSource);
      const authorization = await authorizationHeader(owner);
      const fixture = await createReadyPublicVideoWithLiveMinio(authorization);
      const rangeHeader = 'bytes=0-9';

      try {
        const redirect = await httpRequest()
          .get(`/videos/${fixture.videoId}/download`)
          .set('Range', rangeHeader)
          .expect(307);
        const location = redirect.headers.location;
        expect(location).toBeDefined();

        const storageResponse = await fetch(location, {
          headers: { Range: rangeHeader },
        });
        const partialBody = Buffer.from(await storageResponse.arrayBuffer());

        expect(storageResponse.status).toBe(206);
        expect(storageResponse.headers.get('content-range')).toBe(
          `bytes 0-9/${fixture.sizeBytes}`,
        );
        expect(storageResponse.headers.get('content-disposition')).toMatch(
          /^attachment; filename="live-minio-range\.mp4";/,
        );
        expect(storageResponse.headers.get('content-disposition')).toContain(
          "filename*=UTF-8''live-minio-range.mp4",
        );
        expect(partialBody).toEqual(
          Buffer.from('live-minio-range-416-fixture').subarray(0, 10),
        );
      } finally {
        await liveMinioClient!.send(
          new DeleteObjectCommand({ Bucket: fixture.bucket, Key: fixture.key }),
        );
      }
    },
  );

  it('leaves malformed and multiple ranges to the storage provider', async () => {
    const owner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const videoId = await createReadyVideo(
      authorization,
      'public',
      'sample.mp4',
    );

    await httpRequest()
      .get(`/videos/${videoId}/playback`)
      .set('Range', 'bytes=10-5')
      .expect(307);
    await httpRequest()
      .get(`/videos/${videoId}/playback`)
      .set('Range', 'bytes=0-9,20-29')
      .expect(307);

    expect(objectStorageMock.createObjectReadUrl).toHaveBeenCalledTimes(2);
  });

  it('redirects public downloads to a signed attachment URL', async () => {
    const owner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const videoId = await createReadyVideo(
      authorization,
      'public',
      'sample.mp4',
    );

    const response = await httpRequest()
      .get(`/videos/${videoId}/download`)
      .expect(307);

    expect(response.headers.location).toBe(
      'https://storage.example.test/signed-read',
    );
    expect(objectStorageMock.createObjectReadUrl).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^source/${videoId}/`)),
      86400,
      'attachment; filename="sample.mp4"; filename*=UTF-8\'\'sample.mp4',
      'private-video',
    );
  });

  it('redirects playback HEAD to signed metadata without a body', async () => {
    const owner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const videoId = await createReadyVideo(
      authorization,
      'public',
      'sample.mp4',
    );

    const response = await httpRequest()
      .head(`/videos/${videoId}/playback`)
      .set('Range', 'bytes=0-9')
      .expect(307);

    expect(response.headers.location).toBe(
      'https://storage.example.test/signed-head',
    );
    expect(response.text ?? '').toBe('');
    expect(objectStorageMock.createObjectHeadUrl).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^source/${videoId}/`)),
      86400,
      'inline; filename="sample.mp4"; filename*=UTF-8\'\'sample.mp4',
      'private-video',
    );
  });

  it('redirects download HEAD to signed attachment metadata without a body', async () => {
    const owner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const videoId = await createReadyVideo(
      authorization,
      'public',
      'sample.mp4',
    );

    const response = await httpRequest()
      .head(`/videos/${videoId}/download`)
      .expect(307);

    expect(response.headers.location).toBe(
      'https://storage.example.test/signed-head',
    );
    expect(response.text ?? '').toBe('');
    expect(objectStorageMock.createObjectHeadUrl).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`^source/${videoId}/`)),
      86400,
      'attachment; filename="sample.mp4"; filename*=UTF-8\'\'sample.mp4',
      'private-video',
    );
  });

  it('does not resolve private or non-ready videos for anonymous playback', async () => {
    const owner = await createOwner(dataSource);
    const authorization = await authorizationHeader(owner);
    const privateVideoId = await createReadyVideo(
      authorization,
      'private',
      'private.mp4',
    );
    const draftResponse = await httpRequest()
      .post('/videos')
      .set('Authorization', authorization)
      .send({ title: 'Not ready' })
      .expect(201);
    const draftVideoId = responseBody<VideoIdResponse>(draftResponse).videoId;

    await httpRequest().get(`/videos/${privateVideoId}/playback`).expect(404);
    await httpRequest().get(`/videos/${draftVideoId}/playback`).expect(404);

    expect(objectStorageMock.createObjectReadUrl).not.toHaveBeenCalled();
  });

  async function createReadyPublicVideoWithLiveMinio(
    authorization: string,
  ): Promise<{
    videoId: string;
    bucket: string;
    key: string;
    sizeBytes: number;
  }> {
    if (!liveMinioClient) {
      throw new Error('Live MinIO client is not configured');
    }

    const draftResponse = await httpRequest()
      .post('/videos')
      .set('Authorization', authorization)
      .send({ title: 'Live MinIO Range fixture' })
      .expect(201);
    const videoId = responseBody<VideoIdResponse>(draftResponse).videoId;
    const bucket = process.env.STORAGE_BUCKET ?? 'streamtube-private';
    const key = `source/${videoId}/${randomUUID()}.mp4`;
    const body = Buffer.from('live-minio-range-416-fixture');

    await liveMinioClient.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: 'video/mp4',
      }),
    );

    try {
      const metadata = await liveMinioClient.send(
        new HeadObjectCommand({ Bucket: bucket, Key: key }),
      );
      if (metadata.ContentLength !== body.length) {
        throw new Error(
          `MinIO HeadObject size ${metadata.ContentLength ?? '<missing>'} did not match uploaded fixture size ${body.length}`,
        );
      }
      const sizeBytes = metadata.ContentLength;

      await dataSource.getRepository(Video).update(
        { public_id: videoId },
        {
          status: 'ready',
          visibility: 'public',
          original_filename: 'live-minio-range.mp4',
          source_bucket: bucket,
          source_key: key,
          size_bytes: String(sizeBytes),
          content_type: 'video/mp4',
          duration_seconds: 1,
          width: 640,
          height: 360,
          video_codec: 'h264',
          audio_codec: 'aac',
          container: 'mp4',
          thumbnail_bucket: bucket,
          thumbnail_key: `thumbnail/${videoId}.jpg`,
          ready_at: new Date(),
        },
      );

      const storedVideo = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ public_id: videoId });
      if (storedVideo.size_bytes !== String(sizeBytes)) {
        throw new Error('Persisted video size did not match MinIO HeadObject');
      }

      return { videoId, bucket, key, sizeBytes };
    } catch (error) {
      await liveMinioClient.send(
        new DeleteObjectCommand({ Bucket: bucket, Key: key }),
      );
      throw error;
    }
  }

  async function createReadyVideo(
    authorization: string,
    visibility: 'private' | 'public',
    originalFilename: string,
  ): Promise<string> {
    const draftResponse = await httpRequest()
      .post('/videos')
      .set('Authorization', authorization)
      .send({ title: 'Public delivery fixture' })
      .expect(201);
    const videoId = responseBody<VideoIdResponse>(draftResponse).videoId;

    await httpRequest()
      .post(`/videos/${videoId}/upload-sessions`)
      .set('Authorization', authorization)
      .send({ declaredSizeBytes: 4096, originalFilename: 'upload.mp4' })
      .expect(201);

    await dataSource.getRepository(Video).update(
      { public_id: videoId },
      {
        status: 'ready',
        visibility,
        original_filename: originalFilename,
        size_bytes: '4096',
        content_type: 'video/mp4',
        duration_seconds: 12,
        width: 1280,
        height: 720,
        video_codec: 'h264',
        audio_codec: 'aac',
        container: 'mp4',
        thumbnail_bucket: 'private-video',
        thumbnail_key: `thumbnail/${videoId}.jpg`,
        ready_at: new Date(),
      },
    );

    return videoId;
  }

  async function createOwner(
    source: DataSource,
  ): Promise<{ id: string; email: string; channelId: string }> {
    const userRepository = source.getRepository(User);
    const user = await userRepository.save(
      userRepository.create({
        email: `video-http-${randomUUID()}@streamtube.local`,
        password: 'integration-test-password',
        is_confirmed: true,
      }),
    );
    const channelRepository = source.getRepository(Channel);
    const channel = await channelRepository.save(
      channelRepository.create({
        name: 'Video HTTP Owner Channel',
        nickname: `video-http-${randomUUID().slice(0, 8)}`,
        description: null,
        user_id: user.id,
      }),
    );

    return { id: user.id, email: user.email, channelId: channel.id };
  }

  async function authorizationHeader(
    user: Pick<Awaited<ReturnType<typeof createOwner>>, 'id' | 'email'>,
  ): Promise<string> {
    const token = await jwtService.signAsync({
      sub: user.id,
      email: user.email,
      jti: randomUUID(),
    });
    return `Bearer ${token}`;
  }
});
