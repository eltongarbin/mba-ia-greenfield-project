import {
  CompleteMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  type ListPartsCommandOutput,
} from '@aws-sdk/client-s3';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import {
  CompletedObjectValidationError,
  MultipartManifestInvalidError,
  ObjectSizeLimitExceededError,
  S3ObjectStorageService,
} from './s3-object-storage.service';

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

const getSignedUrlMock = jest.mocked(getSignedUrl);

const TEST_STORAGE_CONFIG: ConfigType<typeof storageConfig> = {
  endpointInternal: 'http://minio:9000',
  endpointPublic: 'http://localhost:9000',
  region: 'us-east-1',
  bucket: 'private-video',
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-access-key',
  partUrlExpiresSeconds: 900,
  uploadSessionTtlSeconds: 86400,
  readUrlExpiresSeconds: 86400,
};

describe('S3ObjectStorageService', () => {
  let service: S3ObjectStorageService;
  let sendMock: jest.Mock;
  let destroyInternalClientMock: jest.Mock;

  beforeEach(() => {
    service = new S3ObjectStorageService(TEST_STORAGE_CONFIG);
    getSignedUrlMock.mockResolvedValue('https://storage.example.test/signed');
    sendMock = jest.fn();
    destroyInternalClientMock = jest.fn();
    Object.defineProperty(service, 'internalClient', {
      value: { send: sendMock, destroy: destroyInternalClientMock },
    });
  });

  afterEach(() => {
    service.onApplicationShutdown();
    jest.clearAllMocks();
  });

  describe('signed read URLs', () => {
    it('uses the configured TTL for signed GET and HEAD URLs', async () => {
      await service.createObjectReadUrl('source/video.mp4', 86400);
      await service.createObjectHeadUrl('source/video.mp4', 86400);

      expect(getSignedUrlMock).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.any(GetObjectCommand),
        { expiresIn: 86400 },
      );
      expect(getSignedUrlMock).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.any(HeadObjectCommand),
        { expiresIn: 86400 },
      );
    });
  });

  describe('completeMultipartUpload', () => {
    const input = {
      bucket: 'private-video',
      key: 'source/video.mp4',
      uploadId: 'upload-1',
      expectedSizeBytes: 10,
      partSizeBytes: 5,
      partCount: 2,
    };

    it('builds a canonical manifest and verifies the completed object size', async () => {
      sendMock
        .mockRejectedValueOnce({ name: 'NotFound' })
        .mockResolvedValueOnce({
          IsTruncated: false,
          Parts: [
            { PartNumber: 2, Size: 5, ETag: '"part-two"' },
            { PartNumber: 1, Size: 5, ETag: '"part-one"' },
          ],
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({
          ContentLength: 10,
          ContentType: 'video/mp4',
          ETag: '"completed-object"',
        });

      await expect(service.completeMultipartUpload(input)).resolves.toEqual({
        sizeBytes: 10,
        contentType: 'video/mp4',
        etag: '"completed-object"',
      });

      const commandCalls = sendMock.mock.calls as unknown as Array<
        [CompleteMultipartUploadCommand]
      >;
      const completionCommand = commandCalls[2]?.[0];
      expect(completionCommand?.input.MultipartUpload?.Parts).toEqual([
        { PartNumber: 1, ETag: '"part-one"' },
        { PartNumber: 2, ETag: '"part-two"' },
      ]);
    });

    it('returns an already completed object without listing or completing parts', async () => {
      sendMock.mockResolvedValueOnce({
        ContentLength: 10,
        ContentType: 'video/mp4',
        ETag: '"completed-object"',
      });

      await expect(service.completeMultipartUpload(input)).resolves.toEqual({
        sizeBytes: 10,
        contentType: 'video/mp4',
        etag: '"completed-object"',
      });
      expect(sendMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      {
        name: 'part count mismatch',
        parts: [{ PartNumber: 1, Size: 5, ETag: '"part-one"' }],
      },
      {
        name: 'missing or duplicate part numbers',
        parts: [
          { PartNumber: 1, Size: 5, ETag: '"part-one"' },
          { PartNumber: 1, Size: 5, ETag: '"duplicate"' },
        ],
      },
      {
        name: 'wrong part size',
        parts: [
          { PartNumber: 1, Size: 4, ETag: '"part-one"' },
          { PartNumber: 2, Size: 6, ETag: '"part-two"' },
        ],
      },
      {
        name: 'empty ETag',
        parts: [
          { PartNumber: 1, Size: 5, ETag: '   ' },
          { PartNumber: 2, Size: 5, ETag: '"part-two"' },
        ],
      },
    ])('rejects a $name before sending completion', async ({ parts }) => {
      sendMock
        .mockRejectedValueOnce({ name: 'NotFound' })
        .mockResolvedValueOnce({ IsTruncated: false, Parts: parts });

      await expect(
        service.completeMultipartUpload(input),
      ).rejects.toBeInstanceOf(MultipartManifestInvalidError);
      expect(sendMock).toHaveBeenCalledTimes(2);
      expect(
        sendMock.mock.calls.some(
          ([command]) => command instanceof CompleteMultipartUploadCommand,
        ),
      ).toBe(false);
    });

    it('rejects an existing completed object with a mismatched size', async () => {
      sendMock.mockResolvedValueOnce({ ContentLength: 9 });

      await expect(
        service.completeMultipartUpload(input),
      ).rejects.toBeInstanceOf(CompletedObjectValidationError);
      expect(sendMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('downloadObjectToFile', () => {
    it('rejects provider-reported sizes above the limit before writing a file', async () => {
      const body = Readable.from([Buffer.from('12345')]);
      sendMock.mockResolvedValueOnce({ Body: body, ContentLength: 5 });
      const directory = await mkdtemp(
        join(tmpdir(), 'streamtube-storage-test-'),
      );
      const destination = join(directory, 'source.mp4');

      try {
        await expect(
          service.downloadObjectToFile(
            'private-video',
            'source/video.mp4',
            destination,
            undefined,
            4,
          ),
        ).rejects.toBeInstanceOf(ObjectSizeLimitExceededError);

        expect(body.destroyed).toBe(true);
        await expect(stat(destination)).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('enforces the limit against streamed bytes even when the reported size is smaller', async () => {
      const body = Readable.from([Buffer.from('123'), Buffer.from('45')]);
      sendMock.mockResolvedValueOnce({ Body: body, ContentLength: 3 });
      const directory = await mkdtemp(
        join(tmpdir(), 'streamtube-storage-test-'),
      );
      const destination = join(directory, 'source.mp4');

      try {
        await expect(
          service.downloadObjectToFile(
            'private-video',
            'source/video.mp4',
            destination,
            undefined,
            4,
          ),
        ).rejects.toBeInstanceOf(ObjectSizeLimitExceededError);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('rejects invalid size limits before requesting the object', async () => {
      await expect(
        service.downloadObjectToFile(
          'private-video',
          'source/video.mp4',
          '/tmp/unused-source.mp4',
          undefined,
          0,
        ),
      ).rejects.toThrow(RangeError);
      expect(sendMock).not.toHaveBeenCalled();
    });
  });

  describe('abortMultipartUpload', () => {
    it('treats a missing multipart upload as an idempotent abort', async () => {
      sendMock.mockRejectedValueOnce({ name: 'NoSuchUpload' });

      await expect(
        service.abortMultipartUpload(
          'private-video',
          'source/video.mp4',
          'missing-upload',
        ),
      ).resolves.toBeUndefined();
    });

    it('propagates storage errors other than a missing upload', async () => {
      sendMock.mockRejectedValueOnce(new Error('storage unavailable'));

      await expect(
        service.abortMultipartUpload(
          'private-video',
          'source/video.mp4',
          'upload-1',
        ),
      ).rejects.toThrow('storage unavailable');
    });
  });

  describe('listUploadedParts', () => {
    it('accumulates pages and forwards the next marker as a string', async () => {
      const firstPage: ListPartsCommandOutput = {
        $metadata: {},
        IsTruncated: true,
        NextPartNumberMarker: '1000',
        Parts: [{ PartNumber: 1, Size: 5, ETag: '"part-one"' }],
      };
      const secondPage: ListPartsCommandOutput = {
        $metadata: {},
        IsTruncated: false,
        Parts: [{ PartNumber: 1001, Size: 7, ETag: '"part-1001"' }],
      };
      sendMock
        .mockResolvedValueOnce(firstPage)
        .mockResolvedValueOnce(secondPage);

      await expect(
        service.listUploadedParts(
          'private-video',
          'source/video.mp4',
          'upload-1',
        ),
      ).resolves.toEqual([
        { partNumber: 1, sizeBytes: 5, etag: '"part-one"' },
        { partNumber: 1001, sizeBytes: 7, etag: '"part-1001"' },
      ]);

      expect(sendMock).toHaveBeenCalledTimes(2);
      type MockS3Request = { input: { PartNumberMarker?: string } };
      const requests = sendMock.mock.calls as unknown as [MockS3Request][];
      const firstRequest = requests[0]?.[0];
      const secondRequest = requests[1]?.[0];
      expect(firstRequest?.input.PartNumberMarker).toBeUndefined();
      expect(secondRequest?.input.PartNumberMarker).toBe('1000');
    });

    it('rejects a truncated response with an invalid next marker', async () => {
      const truncatedPage: ListPartsCommandOutput = {
        $metadata: {},
        IsTruncated: true,
        NextPartNumberMarker: 'not-a-number',
        Parts: [],
      };
      sendMock.mockResolvedValueOnce(truncatedPage);

      await expect(
        service.listUploadedParts(
          'private-video',
          'source/video.mp4',
          'upload-1',
        ),
      ).rejects.toThrow(
        'Storage provider returned an invalid part-list marker',
      );
      expect(sendMock).toHaveBeenCalledTimes(1);
    });
  });
});
