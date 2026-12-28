import { Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { S3ObjectStorageService } from '../storage/s3-object-storage.service';
import type { ClaimedVideoProcessingSource } from './video-processing-jobs.service';
import {
  VideoMediaProcessingError,
  VideoMediaProcessingService,
} from './video-media-processing.service';

jest.mock('node:child_process', () => ({ execFile: jest.fn() }));

const execFileMock = jest.mocked(execFile);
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

const TEST_SOURCE: ClaimedVideoProcessingSource = {
  videoId: 'video-id',
  publicId: 'video-public-id',
  processingGeneration: 1,
  sourceBucket: 'private-video',
  sourceKey: 'source/video-public-id/source.mp4',
  originalFilename: 'source.mp4',
  expectedSizeBytes: 4096,
};

function getExecFileCallback(index: number): (
  error:
    | (Error & {
        code?: string | number | null;
        signal?: NodeJS.Signals | null;
      })
    | null,
  stdout: string,
  stderr: string,
) => void {
  const args = execFileMock.mock.calls[index] as unknown as
    | unknown[]
    | undefined;
  const callback = args?.[3];
  if (typeof callback !== 'function') {
    throw new Error(`execFile callback ${index} was not registered`);
  }
  return callback as (
    error:
      | (Error & {
          code?: string | number | null;
          signal?: NodeJS.Signals | null;
        })
      | null,
    stdout: string,
    stderr: string,
  ) => void;
}

async function waitForExecFileCalls(expectedCount: number): Promise<void> {
  while (execFileMock.mock.calls.length < expectedCount) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('VideoMediaProcessingService', () => {
  afterEach(() => {
    jest.useRealTimers();
    execFileMock.mockReset();
    jest.restoreAllMocks();
  });

  it('logs the failed stage without exposing signed URLs', async () => {
    const loggerError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const service = new VideoMediaProcessingService(
      {
        downloadObjectToFile: jest
          .fn()
          .mockRejectedValue(
            new Error(
              'Storage request failed: https://minio.example/signed?X-Amz-Signature=secret',
            ),
          ),
      } as unknown as S3ObjectStorageService,
      TEST_STORAGE_CONFIG,
    );

    await expect(
      service.process(TEST_SOURCE, new AbortController().signal, 'job-123'),
    ).rejects.toThrow('X-Amz-Signature=secret');

    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining('job-123 stage source_download failed'),
    );
    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining('[redacted-url]'),
    );
  });

  it('rejects a downloaded source whose size differs from the accepted upload', async () => {
    const service = new VideoMediaProcessingService(
      {
        downloadObjectToFile: jest.fn().mockResolvedValue({ sizeBytes: 4095 }),
        uploadObjectFromFile: jest.fn(),
      } as unknown as S3ObjectStorageService,
      TEST_STORAGE_CONFIG,
    );

    await expect(
      service.process(TEST_SOURCE, new AbortController().signal, 'job-size'),
    ).rejects.toMatchObject({
      errorCode: 'SOURCE_SIZE_MISMATCH',
      retryable: false,
    } satisfies Partial<VideoMediaProcessingError>);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('rejects corrupt probe output and removes its temporary source file', async () => {
    const child = { kill: jest.fn() };
    execFileMock.mockReturnValue(child as never);
    const service = new VideoMediaProcessingService(
      {
        downloadObjectToFile: jest
          .fn()
          .mockResolvedValue({ sizeBytes: TEST_SOURCE.expectedSizeBytes }),
        uploadObjectFromFile: jest.fn(),
      } as unknown as S3ObjectStorageService,
      TEST_STORAGE_CONFIG,
    );

    const processing = service.process(
      TEST_SOURCE,
      new AbortController().signal,
      'job-corrupt',
    );
    await waitForExecFileCalls(1);
    getExecFileCallback(0)(null, '{invalid json', '');

    await expect(processing).rejects.toMatchObject({
      errorCode: 'MEDIA_PROFILE_UNSUPPORTED',
      retryable: false,
    });
    const ffprobeArgs = execFileMock.mock.calls[0]?.[1] as string[];
    const sourcePath = ffprobeArgs.at(-1);
    expect(sourcePath).toBeDefined();
    await expect(stat(sourcePath!)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('classifies FFprobe timeout after the explicit deadline and cleans the temporary file', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const child = { kill: jest.fn() };
    execFileMock.mockReturnValue(child as never);
    const service = new VideoMediaProcessingService(
      {
        downloadObjectToFile: jest
          .fn()
          .mockResolvedValue({ sizeBytes: TEST_SOURCE.expectedSizeBytes }),
        uploadObjectFromFile: jest.fn(),
      } as unknown as S3ObjectStorageService,
      TEST_STORAGE_CONFIG,
    );
    const processing = service.process(
      TEST_SOURCE,
      new AbortController().signal,
      'job-timeout',
    );

    await waitForExecFileCalls(1);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    getExecFileCallback(0)(
      Object.assign(new Error('ffprobe killed'), {
        code: null,
        signal: 'SIGKILL' as NodeJS.Signals,
      }),
      '',
      '',
    );

    await expect(processing).rejects.toMatchObject({
      errorCode: 'MEDIA_TOOL_TIMEOUT',
      retryable: true,
    });
    const ffprobeArgs = execFileMock.mock.calls[0]?.[1] as string[];
    const sourcePath = ffprobeArgs.at(-1);
    expect(sourcePath).toBeDefined();
    await expect(stat(sourcePath!)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('classifies cancellation as WORKER_ABORTED when it races the timeout', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const child = { kill: jest.fn() };
    execFileMock.mockReturnValue(child as never);
    const service = new VideoMediaProcessingService(
      {
        downloadObjectToFile: jest
          .fn()
          .mockResolvedValue({ sizeBytes: TEST_SOURCE.expectedSizeBytes }),
        uploadObjectFromFile: jest.fn(),
      } as unknown as S3ObjectStorageService,
      TEST_STORAGE_CONFIG,
    );
    const controller = new AbortController();
    const processing = service.process(
      TEST_SOURCE,
      controller.signal,
      'job-abort-timeout',
    );

    await waitForExecFileCalls(1);
    await jest.advanceTimersByTimeAsync(120_000);
    controller.abort();
    getExecFileCallback(0)(
      Object.assign(new Error('ffprobe killed'), {
        code: null,
        signal: 'SIGKILL' as NodeJS.Signals,
      }),
      '',
      '',
    );

    await expect(processing).rejects.toMatchObject({
      errorCode: 'WORKER_ABORTED',
      retryable: true,
    });
    const ffprobeArgs = execFileMock.mock.calls[0]?.[1] as string[];
    const sourcePath = ffprobeArgs.at(-1);
    expect(sourcePath).toBeDefined();
    await expect(stat(sourcePath!)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('kills an in-flight media tool when processing is cancelled', async () => {
    const child = { kill: jest.fn() };
    execFileMock.mockReturnValue(child as never);
    const service = new VideoMediaProcessingService(
      {
        downloadObjectToFile: jest
          .fn()
          .mockResolvedValue({ sizeBytes: TEST_SOURCE.expectedSizeBytes }),
        uploadObjectFromFile: jest.fn(),
      } as unknown as S3ObjectStorageService,
      TEST_STORAGE_CONFIG,
    );
    const controller = new AbortController();
    const processing = service.process(
      TEST_SOURCE,
      controller.signal,
      'job-cancel',
    );

    await waitForExecFileCalls(1);
    controller.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    getExecFileCallback(0)(new Error('process killed'), '', '');

    await expect(processing).rejects.toMatchObject({
      errorCode: 'WORKER_ABORTED',
      retryable: true,
    });
    const ffprobeArgs = execFileMock.mock.calls[0]?.[1] as string[];
    const sourcePath = ffprobeArgs.at(-1);
    expect(sourcePath).toBeDefined();
    await expect(stat(sourcePath!)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
