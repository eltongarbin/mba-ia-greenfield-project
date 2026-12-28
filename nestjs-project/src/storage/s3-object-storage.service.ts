import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type CompletedPart,
} from '@aws-sdk/client-s3';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import storageConfig from '../config/storage.config';

export interface MultipartObject {
  bucket: string;
  key: string;
  uploadId: string;
}

export interface CompletedObjectMetadata {
  sizeBytes: number;
  contentType: string | undefined;
  etag: string | undefined;
}

export interface StoredPart {
  partNumber: number;
  sizeBytes: number;
  etag: string;
}

export class MultipartManifestInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = MultipartManifestInvalidError.name;
  }
}

export class CompletedObjectValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = CompletedObjectValidationError.name;
  }
}

export class ObjectSizeLimitExceededError extends Error {
  constructor(readonly maxSizeBytes: number) {
    super(`Downloaded object exceeded the ${maxSizeBytes}-byte limit`);
    this.name = ObjectSizeLimitExceededError.name;
  }
}

@Injectable()
export class S3ObjectStorageService implements OnApplicationShutdown {
  private readonly internalClient: S3Client;
  private readonly signingClient: S3Client;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    const credentials = {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    };

    this.internalClient = new S3Client({
      endpoint: config.endpointInternal,
      region: config.region,
      credentials,
      forcePathStyle: true,
    });
    this.signingClient = new S3Client({
      endpoint: config.endpointPublic,
      region: config.region,
      credentials,
      forcePathStyle: true,
    });
  }

  onApplicationShutdown(): void {
    this.internalClient.destroy();
    this.signingClient.destroy();
  }

  async beginMultipartUpload(publicVideoId: string): Promise<MultipartObject> {
    const key = `source/${publicVideoId}/${randomUUID()}.mp4`;
    const result = await this.internalClient.send(
      new CreateMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: key,
        ContentType: 'video/mp4',
      }),
    );

    if (!result.UploadId) {
      throw new Error('Storage provider did not return a multipart upload id');
    }

    return { bucket: this.config.bucket, key, uploadId: result.UploadId };
  }

  async createPartUploadUrl(
    bucket: string,
    key: string,
    uploadId: string,
    partNumber: number,
    contentLength: number,
  ): Promise<{ url: string; expiresAt: Date }> {
    const url = await getSignedUrl(
      this.signingClient,
      new UploadPartCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        ContentLength: contentLength,
      }),
      {
        expiresIn: this.config.partUrlExpiresSeconds,
        signableHeaders: new Set(['content-length']),
      },
    );

    return {
      url,
      expiresAt: new Date(
        Date.now() + this.config.partUrlExpiresSeconds * 1000,
      ),
    };
  }

  async listUploadedParts(
    bucket: string,
    key: string,
    uploadId: string,
  ): Promise<StoredPart[]> {
    const parts: StoredPart[] = [];
    let partNumberMarker: string | undefined;
    let isTruncated = true;

    while (isTruncated) {
      const result = await this.internalClient.send(
        new ListPartsCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
          PartNumberMarker: partNumberMarker,
        }),
      );

      for (const part of result.Parts ?? []) {
        if (
          typeof part.PartNumber === 'number' &&
          typeof part.Size === 'number' &&
          typeof part.ETag === 'string'
        ) {
          parts.push({
            partNumber: part.PartNumber,
            sizeBytes: part.Size,
            etag: part.ETag,
          });
        }
      }

      isTruncated = result.IsTruncated === true;
      if (!isTruncated) {
        continue;
      }
      const nextPartNumberMarker = result.NextPartNumberMarker;
      const markerValue = Number(nextPartNumberMarker);
      if (
        typeof nextPartNumberMarker !== 'string' ||
        !/^\d+$/.test(nextPartNumberMarker) ||
        !Number.isSafeInteger(markerValue) ||
        markerValue <= 0
      ) {
        throw new Error(
          'Storage provider returned an invalid part-list marker',
        );
      }
      partNumberMarker = nextPartNumberMarker;
    }

    return parts;
  }

  async completeMultipartUpload(input: {
    bucket: string;
    key: string;
    uploadId: string;
    expectedSizeBytes: number;
    partSizeBytes: number;
    partCount: number;
  }): Promise<CompletedObjectMetadata> {
    const completedObject = await this.getCompletedObject(
      input.bucket,
      input.key,
    );
    if (completedObject) {
      return this.assertCompletedSize(completedObject, input.expectedSizeBytes);
    }

    const parts = await this.listUploadedParts(
      input.bucket,
      input.key,
      input.uploadId,
    );
    const completionParts = this.validateAndBuildManifest(parts, input);

    try {
      await this.internalClient.send(
        new CompleteMultipartUploadCommand({
          Bucket: input.bucket,
          Key: input.key,
          UploadId: input.uploadId,
          MultipartUpload: { Parts: completionParts },
        }),
      );
    } catch (error) {
      // Another idempotent completion request may have won the provider race.
      const objectAfterFailure = await this.getCompletedObject(
        input.bucket,
        input.key,
      );
      if (objectAfterFailure) {
        return this.assertCompletedSize(
          objectAfterFailure,
          input.expectedSizeBytes,
        );
      }
      throw error;
    }

    const object = await this.getCompletedObject(input.bucket, input.key);
    if (!object) {
      throw new Error('Storage provider did not expose the completed object');
    }
    return this.assertCompletedSize(object, input.expectedSizeBytes);
  }

  async abortMultipartUpload(
    bucket: string,
    key: string,
    uploadId: string,
  ): Promise<void> {
    try {
      await this.internalClient.send(
        new AbortMultipartUploadCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
        }),
      );
    } catch (error) {
      if (this.isMultipartUploadNotFound(error)) {
        return;
      }
      throw error;
    }
  }

  async downloadObjectToFile(
    bucket: string,
    key: string,
    destinationPath: string,
    signal?: AbortSignal,
    maxSizeBytes?: number,
  ): Promise<{ sizeBytes: number }> {
    if (
      maxSizeBytes !== undefined &&
      (!Number.isSafeInteger(maxSizeBytes) || maxSizeBytes <= 0)
    ) {
      throw new RangeError('Object size limit must be a positive safe integer');
    }

    const result = await this.internalClient.send(
      new GetObjectCommand({ Bucket: bucket, Key: key }),
      signal ? { abortSignal: signal } : undefined,
    );
    if (!result.Body || typeof (result.Body as Readable).pipe !== 'function') {
      throw new Error('Storage provider returned no readable object body');
    }
    if (
      maxSizeBytes !== undefined &&
      typeof result.ContentLength === 'number' &&
      result.ContentLength > maxSizeBytes
    ) {
      (result.Body as Readable).destroy();
      throw new ObjectSizeLimitExceededError(maxSizeBytes);
    }

    let receivedSizeBytes = 0;
    const sizeGuard = new Transform({
      transform(
        chunk: Buffer,
        _encoding: BufferEncoding,
        callback: TransformCallback,
      ): void {
        receivedSizeBytes += chunk.length;
        if (maxSizeBytes !== undefined && receivedSizeBytes > maxSizeBytes) {
          callback(new ObjectSizeLimitExceededError(maxSizeBytes));
          return;
        }
        callback(null, chunk);
      },
    });
    await pipeline(
      result.Body as Readable,
      sizeGuard,
      createWriteStream(destinationPath, { flags: 'wx' }),
      signal ? { signal } : {},
    );
    const objectStat = await stat(destinationPath);
    return { sizeBytes: objectStat.size };
  }

  async uploadObjectFromFile(
    bucket: string,
    key: string,
    sourcePath: string,
    contentType: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const sourceStat = await stat(sourcePath);
    await this.internalClient.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: createReadStream(sourcePath),
        ContentLength: sourceStat.size,
        ContentType: contentType,
        CacheControl: 'private, no-store',
      }),
      signal ? { abortSignal: signal } : undefined,
    );
  }

  async createObjectReadUrl(
    key: string,
    expiresInSeconds = 60,
    responseContentDisposition?: string,
    bucket = this.config.bucket,
  ): Promise<string> {
    return getSignedUrl(
      this.signingClient,
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(responseContentDisposition
          ? { ResponseContentDisposition: responseContentDisposition }
          : {}),
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  async createObjectHeadUrl(
    key: string,
    expiresInSeconds = 60,
    responseContentDisposition?: string,
    bucket = this.config.bucket,
  ): Promise<string> {
    return getSignedUrl(
      this.signingClient,
      new HeadObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(responseContentDisposition
          ? { ResponseContentDisposition: responseContentDisposition }
          : {}),
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  private async getCompletedObject(
    bucket: string,
    key: string,
  ): Promise<CompletedObjectMetadata | null> {
    try {
      const object = await this.internalClient.send(
        new HeadObjectCommand({
          Bucket: bucket,
          Key: key,
        }),
      );

      if (typeof object.ContentLength !== 'number') {
        throw new Error('Storage provider returned an invalid object size');
      }

      return {
        sizeBytes: object.ContentLength,
        contentType: object.ContentType,
        etag: object.ETag,
      };
    } catch (error) {
      if (this.isObjectNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  private assertCompletedSize(
    object: CompletedObjectMetadata,
    expectedSizeBytes: number,
  ): CompletedObjectMetadata {
    if (object.sizeBytes !== expectedSizeBytes) {
      throw new CompletedObjectValidationError(
        'Completed storage object size does not match the session',
      );
    }
    return object;
  }

  private validateAndBuildManifest(
    parts: StoredPart[],
    expected: {
      expectedSizeBytes: number;
      partSizeBytes: number;
      partCount: number;
    },
  ): CompletedPart[] {
    if (parts.length !== expected.partCount) {
      throw new MultipartManifestInvalidError(
        'Uploaded part count does not match the session',
      );
    }

    const byNumber = new Map(parts.map((part) => [part.partNumber, part]));
    const manifest: CompletedPart[] = [];
    let totalSize = 0;

    for (
      let partNumber = 1;
      partNumber <= expected.partCount;
      partNumber += 1
    ) {
      const part = byNumber.get(partNumber);
      const expectedPartSize =
        partNumber === expected.partCount
          ? expected.expectedSizeBytes -
            expected.partSizeBytes * (expected.partCount - 1)
          : expected.partSizeBytes;

      if (!part || part.sizeBytes !== expectedPartSize || !part.etag.trim()) {
        throw new MultipartManifestInvalidError(
          'Uploaded part does not match the session manifest',
        );
      }

      totalSize += part.sizeBytes;
      manifest.push({ PartNumber: partNumber, ETag: part.etag });
    }

    if (totalSize !== expected.expectedSizeBytes) {
      throw new MultipartManifestInvalidError(
        'Uploaded object size does not match the session',
      );
    }

    return manifest;
  }

  private isMultipartUploadNotFound(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) {
      return false;
    }

    const candidate = error as { name?: unknown; Code?: unknown };
    return (
      candidate.name === 'NoSuchUpload' || candidate.Code === 'NoSuchUpload'
    );
  }

  private isObjectNotFound(error: unknown): boolean {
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
      candidate.name === 'NoSuchKey'
    );
  }
}
