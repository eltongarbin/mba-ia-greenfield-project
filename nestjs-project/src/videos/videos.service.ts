import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { DataSource } from 'typeorm';
import storageConfig from '../config/storage.config';
import { Channel } from '../channels/entities/channel.entity';
import {
  CompletedObjectValidationError,
  MultipartManifestInvalidError,
  S3ObjectStorageService,
} from '../storage/s3-object-storage.service';
import { VideoProcessingJob } from './entities/video-processing-job.entity';
import { VideoUploadSession } from './entities/video-upload-session.entity';
import { Video } from './entities/video.entity';
import {
  VIDEO_PROCESSING_MAX_ATTEMPTS,
  VIDEO_UPLOAD_MAX_SIZE_BYTES,
  VIDEO_UPLOAD_PART_SIZE_BYTES,
} from './videos.constants';
import {
  VideoNotFoundException,
  VideoStateConflictException,
  VideoTooLargeException,
  VideoUploadCompletionInvalidException,
  VideoUploadSessionExpiredException,
  VideoUploadSessionNotFoundException,
  VideoUploadSizeInvalidException,
} from './exceptions/video-domain.exceptions';
import { isUnsatisfiableSingleByteRange } from './video-range';

export interface CreateVideoDraftInput {
  title: string;
  description?: string | null;
}

export interface StartVideoUploadSessionInput {
  declaredSizeBytes: number;
  originalFilename: string;
}

export interface VideoUploadSessionReceipt {
  id: string;
  state: VideoUploadSession['state'];
  partSizeBytes: number;
  partCount: number;
  expiresAt: Date;
}

export interface StartVideoUploadSessionResult {
  video: Video;
  uploadSession: VideoUploadSessionReceipt;
}

export interface VideoPartUploadUrl {
  partNumber: number;
  expectedSizeBytes: number;
  url: string;
  expiresAt: Date;
}

export interface VideoUploadProgressResult {
  session: VideoUploadSessionReceipt;
  uploadedParts: Array<{ partNumber: number; sizeBytes: number }> | null;
}

export interface VideoProcessingStatusResult {
  videoId: string;
  status: Video['status'];
  failureCode: string | null;
  failureMessage: string | null;
  readyAt: Date | null;
  updatedAt: Date;
}

export interface PublicVideoDeliveryTarget {
  sourceBucket: string;
  sourceKey: string;
  originalFilename: string;
  publicId: string;
  sizeBytes: number;
}

export type PublicVideoGetDeliveryResult =
  | { kind: 'redirect'; url: string }
  | { kind: 'range_not_satisfiable'; contentRange: string };

interface LockedVideoRow {
  id: string;
}

interface UploadStorageContext {
  id: string;
  storageUploadId: string;
  sourceBucket: string;
  sourceKey: string;
  expectedSizeBytes: number;
  partSizeBytes: number;
  partCount: number;
  expiresAt: Date;
  state: VideoUploadSession['state'];
}

@Injectable()
export class VideosService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly objectStorage: S3ObjectStorageService,
    @Inject(storageConfig.KEY)
    private readonly storageSettings: ConfigType<typeof storageConfig>,
  ) {}

  async createDraft(
    ownerUserId: string,
    input: CreateVideoDraftInput,
  ): Promise<Video> {
    return this.dataSource.transaction(async (manager) => {
      const channel = await manager
        .getRepository(Channel)
        .findOneBy({ user_id: ownerUserId });

      if (!channel) {
        throw new VideoNotFoundException();
      }

      const repository = manager.getRepository(Video);
      const draft = repository.create({
        public_id: randomUUID(),
        channel_id: channel.id,
        title: input.title,
        description: input.description ?? null,
        visibility: 'private',
        status: 'draft',
        source_bucket: null,
        source_key: null,
        original_filename: null,
        declared_size_bytes: null,
        size_bytes: null,
        content_type: null,
        duration_seconds: null,
        width: null,
        height: null,
        video_codec: null,
        audio_codec: null,
        container: null,
        thumbnail_bucket: null,
        thumbnail_key: null,
        failure_code: null,
        failure_message: null,
        processing_generation: 0,
        ready_at: null,
      });

      return repository.save(draft);
    });
  }

  async findOwnedVideo(ownerUserId: string, publicId: string): Promise<Video> {
    if (!this.isUuid(ownerUserId) || !this.isUuid(publicId)) {
      throw new VideoNotFoundException();
    }

    const video = await this.dataSource
      .getRepository(Video)
      .createQueryBuilder('video')
      .innerJoin('video.channel', 'channel')
      .where('video.public_id = :publicId', { publicId })
      .andWhere('channel.user_id = :ownerUserId', { ownerUserId })
      .getOne();

    if (!video) {
      throw new VideoNotFoundException();
    }

    return video;
  }

  async startUploadSession(
    ownerUserId: string,
    publicId: string,
    input: StartVideoUploadSessionInput,
  ): Promise<StartVideoUploadSessionResult> {
    this.validateDeclaredSize(input.declaredSizeBytes);
    const originalFilename = this.sanitizeOriginalFilename(
      input.originalFilename,
    );
    const existingVideo = await this.findOwnedVideo(ownerUserId, publicId);
    if (existingVideo.status !== 'draft') {
      throw new VideoStateConflictException();
    }

    const multipart = await this.objectStorage.beginMultipartUpload(publicId);
    const expiresAt = new Date(
      Date.now() + this.storageSettings.uploadSessionTtlSeconds * 1000,
    );
    const partCount = Math.ceil(
      input.declaredSizeBytes / VIDEO_UPLOAD_PART_SIZE_BYTES,
    );

    try {
      return await this.dataSource.transaction(async (manager) => {
        const video = await this.lockOwnedVideo(manager, ownerUserId, publicId);
        if (video.status !== 'draft') {
          throw new VideoStateConflictException();
        }

        const sessionRepository = manager.getRepository(VideoUploadSession);
        const activeSession = await sessionRepository
          .createQueryBuilder('session')
          .where('session.video_id = :videoId', { videoId: video.id })
          .andWhere("session.state IN ('active', 'completing')")
          .getOne();

        if (activeSession) {
          throw new VideoStateConflictException();
        }

        const session = sessionRepository.create({
          video_id: video.id,
          storage_upload_id: multipart.uploadId,
          source_bucket: multipart.bucket,
          source_key: multipart.key,
          expected_size_bytes: String(input.declaredSizeBytes),
          part_size_bytes: String(VIDEO_UPLOAD_PART_SIZE_BYTES),
          part_count: partCount,
          state: 'active',
          expires_at: expiresAt,
          completed_at: null,
        });
        const savedSession = await sessionRepository.save(session);

        await manager.getRepository(Video).update(video.id, {
          status: 'uploading',
          source_bucket: multipart.bucket,
          source_key: multipart.key,
          original_filename: originalFilename,
          declared_size_bytes: String(input.declaredSizeBytes),
        });

        const updatedVideo = await manager
          .getRepository(Video)
          .findOneBy({ id: video.id });
        if (!updatedVideo) {
          throw new VideoNotFoundException();
        }

        return {
          video: updatedVideo,
          uploadSession: {
            id: savedSession.id,
            state: savedSession.state,
            partSizeBytes: VIDEO_UPLOAD_PART_SIZE_BYTES,
            partCount,
            expiresAt: savedSession.expires_at,
          },
        };
      });
    } catch (error) {
      try {
        await this.objectStorage.abortMultipartUpload(
          multipart.bucket,
          multipart.key,
          multipart.uploadId,
        );
      } catch (abortError) {
        throw new AggregateError(
          [error, abortError],
          'Upload setup failed and the multipart upload could not be aborted',
        );
      }
      throw error;
    }
  }

  async createPartUploadUrls(
    ownerUserId: string,
    publicId: string,
    sessionId: string,
    partNumbers: number[],
  ): Promise<VideoPartUploadUrl[]> {
    const video = await this.findOwnedVideo(ownerUserId, publicId);
    const session = await this.getUploadStorageContext(video.id, sessionId);
    this.assertUploadCanAcceptParts(video, session);

    if (
      partNumbers.length === 0 ||
      partNumbers.length > 4 ||
      new Set(partNumbers).size !== partNumbers.length ||
      partNumbers.some(
        (partNumber) =>
          !Number.isInteger(partNumber) ||
          partNumber < 1 ||
          partNumber > session.partCount,
      )
    ) {
      throw new VideoUploadCompletionInvalidException();
    }

    return Promise.all(
      partNumbers.map(async (partNumber) => {
        const expectedSizeBytes = this.getExpectedPartSize(session, partNumber);
        const signed = await this.objectStorage.createPartUploadUrl(
          session.sourceBucket,
          session.sourceKey,
          session.storageUploadId,
          partNumber,
          expectedSizeBytes,
        );
        return {
          partNumber,
          expectedSizeBytes,
          url: signed.url,
          expiresAt: signed.expiresAt,
        };
      }),
    );
  }

  async getUploadProgress(
    ownerUserId: string,
    publicId: string,
    sessionId: string,
  ): Promise<VideoUploadProgressResult> {
    const video = await this.findOwnedVideo(ownerUserId, publicId);
    const session = await this.getUploadStorageContext(video.id, sessionId);
    return this.buildUploadProgress(video, session);
  }

  async getCurrentUploadProgress(
    ownerUserId: string,
    publicId: string,
  ): Promise<VideoUploadProgressResult> {
    const video = await this.findOwnedVideo(ownerUserId, publicId);
    const session = await this.dataSource
      .getRepository(VideoUploadSession)
      .createQueryBuilder('session')
      .addSelect([
        'session.storage_upload_id',
        'session.source_bucket',
        'session.source_key',
      ])
      .where('session.video_id = :videoId', { videoId: video.id })
      .andWhere("session.state IN ('active', 'completing')")
      .orderBy('session.created_at', 'DESC')
      .getOne();

    if (!session) {
      throw new VideoUploadSessionNotFoundException();
    }

    return this.buildUploadProgress(video, {
      id: session.id,
      storageUploadId: session.storage_upload_id,
      sourceBucket: session.source_bucket,
      sourceKey: session.source_key,
      expectedSizeBytes: Number(session.expected_size_bytes),
      partSizeBytes: Number(session.part_size_bytes),
      partCount: session.part_count,
      expiresAt: session.expires_at,
      state: session.state,
    });
  }

  async getProcessingStatus(
    ownerUserId: string,
    publicId: string,
  ): Promise<VideoProcessingStatusResult> {
    const video = await this.findOwnedVideo(ownerUserId, publicId);
    return {
      videoId: video.public_id,
      status: video.status,
      failureCode: video.failure_code,
      failureMessage: video.failure_message,
      readyAt: video.ready_at,
      updatedAt: video.updated_at,
    };
  }

  async createPublicVideoDeliveryUrl(
    publicId: string,
    method: 'GET' | 'HEAD',
    disposition: 'inline' | 'attachment',
  ): Promise<string> {
    const target = await this.findPublicDeliveryTarget(publicId);
    return this.createDeliveryUrl(target, method, disposition);
  }

  async createPublicVideoGetDeliveryResult(
    publicId: string,
    disposition: 'inline' | 'attachment',
    rangeHeader: string | undefined,
  ): Promise<PublicVideoGetDeliveryResult> {
    const target = await this.findPublicDeliveryTarget(publicId);
    if (isUnsatisfiableSingleByteRange(rangeHeader, target.sizeBytes)) {
      return {
        kind: 'range_not_satisfiable',
        contentRange: `bytes */${target.sizeBytes}`,
      };
    }

    return {
      kind: 'redirect',
      url: await this.createDeliveryUrl(target, 'GET', disposition),
    };
  }

  private async createDeliveryUrl(
    target: PublicVideoDeliveryTarget,
    method: 'GET' | 'HEAD',
    disposition: 'inline' | 'attachment',
  ): Promise<string> {
    const contentDisposition = this.buildContentDisposition(
      disposition,
      target.originalFilename,
      target.publicId,
    );

    return method === 'HEAD'
      ? this.objectStorage.createObjectHeadUrl(
          target.sourceKey,
          this.storageSettings.readUrlExpiresSeconds,
          contentDisposition,
          target.sourceBucket,
        )
      : this.objectStorage.createObjectReadUrl(
          target.sourceKey,
          this.storageSettings.readUrlExpiresSeconds,
          contentDisposition,
          target.sourceBucket,
        );
  }

  private async findPublicDeliveryTarget(
    publicId: string,
  ): Promise<PublicVideoDeliveryTarget> {
    if (!this.isUuid(publicId)) {
      throw new VideoNotFoundException();
    }

    const video = await this.dataSource
      .getRepository(Video)
      .createQueryBuilder('video')
      .addSelect(['video.source_bucket', 'video.source_key'])
      .where('video.public_id = :publicId', { publicId })
      .andWhere("video.status = 'ready'")
      .andWhere("video.visibility = 'public'")
      .getOne();

    const sizeBytes = Number(video?.size_bytes);
    if (
      !video ||
      !video.source_bucket ||
      !video.source_key ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes <= 0
    ) {
      throw new VideoNotFoundException();
    }

    return {
      sourceBucket: video.source_bucket,
      sourceKey: video.source_key,
      originalFilename: video.original_filename ?? `${video.public_id}.mp4`,
      publicId: video.public_id,
      sizeBytes,
    };
  }

  private buildContentDisposition(
    disposition: 'inline' | 'attachment',
    originalFilename: string,
    publicId: string,
  ): string {
    const filename =
      originalFilename
        .normalize('NFC')
        .replace(/[\\/\r\n\p{Cc}]/gu, '_')
        .trim()
        .slice(0, 255) || `${publicId}.mp4`;
    const fallback = [...filename]
      .map((character) => {
        const codePoint = character.codePointAt(0);
        return codePoint !== undefined && codePoint >= 0x20 && codePoint <= 0x7e
          ? character
          : '_';
      })
      .join('')
      .replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(filename).replace(
      /['()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    );

    return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
  }

  async cancelUploadSession(
    ownerUserId: string,
    publicId: string,
    sessionId: string,
  ): Promise<void> {
    if (!this.isUuid(sessionId)) {
      throw new VideoUploadSessionNotFoundException();
    }

    const video = await this.findOwnedVideo(ownerUserId, publicId);
    const initialSession = await this.getUploadStorageContext(
      video.id,
      sessionId,
    );
    if (initialSession.state === 'completing') {
      throw new VideoStateConflictException();
    }
    if (
      initialSession.state !== 'active' &&
      initialSession.state !== 'aborted'
    ) {
      throw new VideoStateConflictException();
    }

    await this.dataSource.transaction(async (manager) => {
      const ownedVideo = await this.lockOwnedVideo(
        manager,
        ownerUserId,
        publicId,
      );
      const session = await this.lockUploadSession(
        manager,
        ownedVideo.id,
        sessionId,
      );

      if (session.state === 'aborted') {
        return;
      }
      if (session.state !== 'active' || ownedVideo.status !== 'uploading') {
        throw new VideoStateConflictException();
      }

      await manager.getRepository(VideoUploadSession).update(session.id, {
        state: 'aborted',
      });
      await manager.getRepository(Video).update(ownedVideo.id, {
        status: 'draft',
        source_bucket: null,
        source_key: null,
        original_filename: null,
        declared_size_bytes: null,
        size_bytes: null,
        content_type: null,
        failure_code: null,
        failure_message: null,
      });
    });

    await this.objectStorage.abortMultipartUpload(
      initialSession.sourceBucket,
      initialSession.sourceKey,
      initialSession.storageUploadId,
    );
  }

  async completeUpload(
    ownerUserId: string,
    publicId: string,
    sessionId: string,
  ): Promise<Video> {
    if (!this.isUuid(sessionId)) {
      throw new VideoUploadSessionNotFoundException();
    }

    const storageContext = await this.dataSource.transaction(
      async (
        manager,
      ): Promise<UploadStorageContext | { completedVideo: Video }> => {
        const video = await this.lockOwnedVideo(manager, ownerUserId, publicId);
        const session = await this.lockUploadSession(
          manager,
          video.id,
          sessionId,
        );

        if (session.state === 'completed') {
          return { completedVideo: video };
        }
        if (session.state === 'expired' || session.state === 'aborted') {
          throw new VideoUploadSessionExpiredException();
        }
        if (session.state !== 'active' && session.state !== 'completing') {
          throw new VideoStateConflictException();
        }
        if (
          session.state === 'active' &&
          session.expires_at.getTime() <= Date.now()
        ) {
          throw new VideoUploadSessionExpiredException();
        }
        if (video.status !== 'uploading') {
          throw new VideoStateConflictException();
        }

        if (session.state === 'active') {
          await manager.getRepository(VideoUploadSession).update(session.id, {
            state: 'completing',
          });
        }

        return {
          id: session.id,
          storageUploadId: session.storage_upload_id,
          sourceBucket: session.source_bucket,
          sourceKey: session.source_key,
          expectedSizeBytes: Number(session.expected_size_bytes),
          partSizeBytes: Number(session.part_size_bytes),
          partCount: session.part_count,
          expiresAt: session.expires_at,
          state: 'completing',
        };
      },
    );

    if ('completedVideo' in storageContext) {
      return storageContext.completedVideo;
    }

    let object: Awaited<
      ReturnType<S3ObjectStorageService['completeMultipartUpload']>
    >;
    try {
      object = await this.objectStorage.completeMultipartUpload({
        bucket: storageContext.sourceBucket,
        key: storageContext.sourceKey,
        uploadId: storageContext.storageUploadId,
        expectedSizeBytes: storageContext.expectedSizeBytes,
        partSizeBytes: storageContext.partSizeBytes,
        partCount: storageContext.partCount,
      });
    } catch (error) {
      if (error instanceof MultipartManifestInvalidError) {
        await this.resetCompletingSession(storageContext.id);
        throw new VideoUploadCompletionInvalidException();
      }
      if (error instanceof CompletedObjectValidationError) {
        await this.failInvalidCompletedObject(
          ownerUserId,
          publicId,
          storageContext.id,
        );
        throw new VideoUploadCompletionInvalidException();
      }
      throw error;
    }

    if (
      object.sizeBytes !== storageContext.expectedSizeBytes ||
      object.contentType?.toLowerCase() !== 'video/mp4'
    ) {
      await this.failInvalidCompletedObject(
        ownerUserId,
        publicId,
        storageContext.id,
      );
      throw new VideoUploadCompletionInvalidException();
    }

    return this.dataSource.transaction(async (manager) => {
      const video = await this.lockOwnedVideo(manager, ownerUserId, publicId);
      const session = await this.lockUploadSession(
        manager,
        video.id,
        sessionId,
      );
      if (session.state === 'completed') {
        return video;
      }
      if (session.state !== 'completing' || video.status !== 'uploading') {
        throw new VideoStateConflictException();
      }

      const nextGeneration = video.processing_generation + 1;
      const now = new Date();
      await manager.getRepository(VideoUploadSession).update(session.id, {
        state: 'completed',
        completed_at: now,
      });
      await manager.getRepository(Video).update(video.id, {
        status: 'processing',
        size_bytes: String(object.sizeBytes),
        content_type: object.contentType,
        processing_generation: nextGeneration,
        failure_code: null,
        failure_message: null,
      });

      const jobRepository = manager.getRepository(VideoProcessingJob);
      await jobRepository.save(
        jobRepository.create({
          video_id: video.id,
          processing_generation: nextGeneration,
          state: 'pending',
          attempt_count: 0,
          max_attempts: VIDEO_PROCESSING_MAX_ATTEMPTS,
          available_at: now,
          lease_owner: null,
          lease_expires_at: null,
          last_error_code: null,
          started_at: null,
          finished_at: null,
        }),
      );

      const updatedVideo = await manager
        .getRepository(Video)
        .findOneBy({ id: video.id });
      if (!updatedVideo) {
        throw new VideoNotFoundException();
      }
      return updatedVideo;
    });
  }

  private async buildUploadProgress(
    video: Video,
    session: UploadStorageContext,
  ): Promise<VideoUploadProgressResult> {
    if (session.state !== 'active' && session.state !== 'completing') {
      throw new VideoStateConflictException();
    }
    if (
      session.state === 'active' &&
      session.expiresAt.getTime() <= Date.now()
    ) {
      throw new VideoUploadSessionExpiredException();
    }
    if (video.status !== 'uploading') {
      throw new VideoStateConflictException();
    }

    const parts =
      session.state === 'active'
        ? await this.objectStorage.listUploadedParts(
            session.sourceBucket,
            session.sourceKey,
            session.storageUploadId,
          )
        : null;

    return {
      session: {
        id: session.id,
        state: session.state,
        partSizeBytes: session.partSizeBytes,
        partCount: session.partCount,
        expiresAt: session.expiresAt,
      },
      uploadedParts:
        parts?.map(({ partNumber, sizeBytes }) => ({
          partNumber,
          sizeBytes,
        })) ?? null,
    };
  }

  private async getUploadStorageContext(
    videoId: string,
    sessionId: string,
  ): Promise<UploadStorageContext> {
    if (!this.isUuid(sessionId)) {
      throw new VideoUploadSessionNotFoundException();
    }

    const session = await this.dataSource
      .getRepository(VideoUploadSession)
      .createQueryBuilder('session')
      .addSelect([
        'session.storage_upload_id',
        'session.source_bucket',
        'session.source_key',
      ])
      .where('session.id = :sessionId', { sessionId })
      .andWhere('session.video_id = :videoId', { videoId })
      .getOne();
    if (!session) {
      throw new VideoUploadSessionNotFoundException();
    }

    return {
      id: session.id,
      storageUploadId: session.storage_upload_id,
      sourceBucket: session.source_bucket,
      sourceKey: session.source_key,
      expectedSizeBytes: Number(session.expected_size_bytes),
      partSizeBytes: Number(session.part_size_bytes),
      partCount: session.part_count,
      expiresAt: session.expires_at,
      state: session.state,
    };
  }

  private async lockUploadSession(
    manager: EntityManager,
    videoId: string,
    sessionId: string,
  ): Promise<VideoUploadSession> {
    const rows = await manager.query<Array<{ id: string }>>(
      'SELECT id FROM "video_upload_sessions" WHERE id = $1 AND video_id = $2 FOR UPDATE',
      [sessionId, videoId],
    );
    if (rows.length === 0) {
      throw new VideoUploadSessionNotFoundException();
    }

    const session = await manager
      .getRepository(VideoUploadSession)
      .createQueryBuilder('session')
      .addSelect([
        'session.storage_upload_id',
        'session.source_bucket',
        'session.source_key',
      ])
      .where('session.id = :sessionId', { sessionId })
      .getOne();
    if (!session) {
      throw new VideoUploadSessionNotFoundException();
    }
    return session;
  }

  private async resetCompletingSession(sessionId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await manager
        .getRepository(VideoUploadSession)
        .createQueryBuilder()
        .update(VideoUploadSession)
        .set({ state: 'active' })
        .where('id = :sessionId', { sessionId })
        .andWhere('state = :state', { state: 'completing' })
        .execute();
    });
  }

  private async failInvalidCompletedObject(
    ownerUserId: string,
    publicId: string,
    sessionId: string,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const video = await this.lockOwnedVideo(manager, ownerUserId, publicId);
      const session = await this.lockUploadSession(
        manager,
        video.id,
        sessionId,
      );
      if (session.state !== 'completing' || video.status !== 'uploading') {
        return;
      }

      await manager.getRepository(VideoUploadSession).update(session.id, {
        state: 'failed',
      });
      await manager.getRepository(Video).update(video.id, {
        status: 'failed',
        failure_code: 'UPLOAD_OBJECT_INVALID',
        failure_message: 'Uploaded object failed validation',
      });
    });
  }

  private assertUploadCanAcceptParts(
    video: Video,
    session: UploadStorageContext,
  ): void {
    if (
      session.state === 'active' &&
      session.expiresAt.getTime() <= Date.now()
    ) {
      throw new VideoUploadSessionExpiredException();
    }
    if (session.state !== 'active' || video.status !== 'uploading') {
      throw new VideoStateConflictException();
    }
  }

  private getExpectedPartSize(
    session: UploadStorageContext,
    partNumber: number,
  ): number {
    if (partNumber < session.partCount) {
      return session.partSizeBytes;
    }
    return (
      session.expectedSizeBytes -
      session.partSizeBytes * (session.partCount - 1)
    );
  }

  private sanitizeOriginalFilename(filename: string): string {
    if (typeof filename !== 'string') {
      throw new VideoUploadCompletionInvalidException();
    }
    const sanitized = filename
      .normalize('NFC')
      .split(/[\\/]/)
      .at(-1)
      ?.split('')
      .filter((character) => {
        const codePoint = character.charCodeAt(0);
        return codePoint > 0x1f && codePoint !== 0x7f;
      })
      .join('')
      .trim()
      .slice(0, 255);
    if (!sanitized) {
      throw new VideoUploadCompletionInvalidException();
    }
    return sanitized;
  }

  private async lockOwnedVideo(
    manager: EntityManager,
    ownerUserId: string,
    publicId: string,
  ): Promise<Video> {
    if (!this.isUuid(ownerUserId) || !this.isUuid(publicId)) {
      throw new VideoNotFoundException();
    }

    const rows = await manager.query<LockedVideoRow[]>(
      'SELECT video.id FROM "videos" video INNER JOIN "channels" channel ON channel.id = video.channel_id WHERE video.public_id = $1 AND channel.user_id = $2 FOR UPDATE OF video',
      [publicId, ownerUserId],
    );

    if (rows.length === 0) {
      throw new VideoNotFoundException();
    }

    const video = await manager
      .getRepository(Video)
      .findOneBy({ id: rows[0].id });
    if (!video) {
      throw new VideoNotFoundException();
    }

    return video;
  }

  private validateDeclaredSize(sizeBytes: number): void {
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
      throw new VideoUploadSizeInvalidException();
    }

    if (sizeBytes > VIDEO_UPLOAD_MAX_SIZE_BYTES) {
      throw new VideoTooLargeException();
    }
  }

  private isUuid(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    );
  }
}
