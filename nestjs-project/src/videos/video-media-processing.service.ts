import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import storageConfig from '../config/storage.config';
import {
  ObjectSizeLimitExceededError,
  S3ObjectStorageService,
} from '../storage/s3-object-storage.service';
import type {
  ClaimedVideoProcessingSource,
  ProcessedVideoMetadata,
} from './video-processing-jobs.service';

const MEDIA_TOOL_TIMEOUT_MS = 120_000;
const MEDIA_TOOL_MAX_BUFFER_BYTES = 1024 * 1024;
const THUMBNAIL_OBJECT_CONTENT_TYPE = 'image/jpeg';
const THUMBNAIL_OBJECT_PREFIX = 'thumbnails';

interface ProbeStream {
  codec_type?: unknown;
  codec_name?: unknown;
  width?: unknown;
  height?: unknown;
}

interface ProbeFormat {
  format_name?: unknown;
  duration?: unknown;
}

interface ProbeOutput {
  streams?: unknown;
  format?: unknown;
}

export class VideoMediaProcessingError extends Error {
  constructor(
    readonly errorCode: string,
    readonly retryable: boolean,
    message: string,
  ) {
    super(message);
    this.name = VideoMediaProcessingError.name;
  }
}

@Injectable()
export class VideoMediaProcessingService {
  private readonly logger = new Logger(VideoMediaProcessingService.name);

  constructor(
    private readonly objectStorage: S3ObjectStorageService,
    @Inject(storageConfig.KEY)
    private readonly storageSettings: ConfigType<typeof storageConfig>,
  ) {}

  async verifyMediaTools(signal: AbortSignal): Promise<void> {
    await this.executeTool('ffprobe', ['-version'], signal, 10_000);
    await this.executeTool('ffmpeg', ['-version'], signal, 10_000);
  }

  async process(
    source: ClaimedVideoProcessingSource,
    signal: AbortSignal,
    jobId: string,
  ): Promise<ProcessedVideoMetadata> {
    const temporaryDirectory = await mkdtemp(
      join(tmpdir(), 'streamtube-video-'),
    );
    const sourcePath = join(temporaryDirectory, 'source.mp4');
    const thumbnailPath = join(temporaryDirectory, 'thumbnail.jpg');
    const thumbnailKey = `${THUMBNAIL_OBJECT_PREFIX}/${source.publicId}/${source.processingGeneration}.jpg`;

    try {
      await this.runStage(jobId, 'source_download', async () => {
        let result: { sizeBytes: number };
        try {
          result = await this.objectStorage.downloadObjectToFile(
            source.sourceBucket,
            source.sourceKey,
            sourcePath,
            signal,
            source.expectedSizeBytes,
          );
        } catch (error) {
          if (error instanceof ObjectSizeLimitExceededError) {
            throw new VideoMediaProcessingError(
              'SOURCE_SIZE_MISMATCH',
              false,
              'Downloaded object exceeded the accepted upload size',
            );
          }
          throw error;
        }
        if (result.sizeBytes !== source.expectedSizeBytes) {
          throw new VideoMediaProcessingError(
            'SOURCE_SIZE_MISMATCH',
            false,
            'Downloaded object size does not match the accepted upload',
          );
        }
        return result;
      });

      const metadata = await this.runStage(jobId, 'ffprobe', async () => {
        const probeResult = await this.executeTool(
          'ffprobe',
          [
            '-v',
            'error',
            '-protocol_whitelist',
            'file',
            '-show_entries',
            'format=format_name,duration:stream=codec_type,codec_name,width,height',
            '-of',
            'json',
            sourcePath,
          ],
          signal,
          MEDIA_TOOL_TIMEOUT_MS,
        );
        return this.parseProbeOutput(probeResult.stdout);
      });

      await this.runStage(jobId, 'thumbnail_generation', async () => {
        await this.executeTool(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-y',
            '-protocol_whitelist',
            'file',
            '-i',
            sourcePath,
            '-map',
            '0:v:0',
            '-frames:v',
            '1',
            '-vf',
            'scale=1280:720:force_original_aspect_ratio=decrease',
            '-threads',
            '2',
            '-q:v',
            '2',
            thumbnailPath,
          ],
          signal,
          MEDIA_TOOL_TIMEOUT_MS,
        );
        this.throwIfAborted(signal);
      });

      await this.runStage(jobId, 'thumbnail_upload', async () => {
        await this.objectStorage.uploadObjectFromFile(
          this.storageSettings.bucket,
          thumbnailKey,
          thumbnailPath,
          THUMBNAIL_OBJECT_CONTENT_TYPE,
          signal,
        );
        this.throwIfAborted(signal);
      });

      return {
        ...metadata,
        thumbnailBucket: this.storageSettings.bucket,
        thumbnailKey,
      };
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }

  private async runStage<T>(
    jobId: string,
    stage: string,
    action: () => Promise<T>,
  ): Promise<T> {
    this.logger.log(`Video processing job ${jobId} stage ${stage} started`);
    try {
      const result = await action();
      this.logger.log(`Video processing job ${jobId} stage ${stage} completed`);
      return result;
    } catch (error) {
      this.logger.error(
        `Video processing job ${jobId} stage ${stage} failed: ${this.safeErrorDiagnostic(error)}`,
      );
      throw error;
    }
  }

  private safeErrorDiagnostic(error: unknown): string {
    const message =
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : 'Unknown error';
    return message
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
      .replace(
        /\b(authorization|(?:x-amz-)?(?:credential|signature|security-token)|secret(?:access)?key|password|token)\b(\s*[:=]\s*)[^\s,;]+/gi,
        '$1$2[redacted]',
      )
      .slice(0, 500);
  }

  private parseProbeOutput(
    output: string,
  ): Omit<ProcessedVideoMetadata, 'thumbnailBucket' | 'thumbnailKey'> {
    let parsed: ProbeOutput;
    try {
      parsed = JSON.parse(output) as ProbeOutput;
    } catch {
      throw this.unsupportedMedia();
    }

    const streams = Array.isArray(parsed.streams)
      ? (parsed.streams as ProbeStream[])
      : [];
    const format =
      typeof parsed.format === 'object' && parsed.format !== null
        ? (parsed.format as ProbeFormat)
        : {};
    const video = streams.find((stream) => stream.codec_type === 'video');
    const audio = streams.find((stream) => stream.codec_type === 'audio');
    const durationSeconds = Number(format.duration);
    const width = Number(video?.width);
    const height = Number(video?.height);
    const formatNames =
      typeof format.format_name === 'string'
        ? format.format_name.toLowerCase().split(',')
        : [];
    const container = formatNames.includes('mp4') ? 'mp4' : '';
    const videoCodec =
      typeof video?.codec_name === 'string'
        ? video.codec_name.toLowerCase()
        : '';
    const audioCodec =
      typeof audio?.codec_name === 'string'
        ? audio.codec_name.toLowerCase()
        : '';

    if (
      !container ||
      videoCodec !== 'h264' ||
      audioCodec !== 'aac' ||
      !Number.isFinite(durationSeconds) ||
      durationSeconds <= 0 ||
      !Number.isSafeInteger(width) ||
      width <= 0 ||
      !Number.isSafeInteger(height) ||
      height <= 0
    ) {
      throw this.unsupportedMedia();
    }

    return {
      durationSeconds,
      width,
      height,
      videoCodec,
      audioCodec,
      container,
    };
  }

  private async executeTool(
    executable: string,
    args: string[],
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<{ stdout: string; stderr: string }> {
    if (signal?.aborted) {
      throw new VideoMediaProcessingError(
        'WORKER_ABORTED',
        true,
        'Video processing was aborted',
      );
    }

    return new Promise((resolve, reject) => {
      let timedOut = false;
      const child = execFile(
        executable,
        args,
        {
          encoding: 'utf8',
          maxBuffer: MEDIA_TOOL_MAX_BUFFER_BYTES,
          killSignal: 'SIGKILL',
        },
        (error, stdout, stderr) => {
          clearTimeout(timeout);
          signal?.removeEventListener('abort', abortChild);

          if (signal?.aborted) {
            reject(
              new VideoMediaProcessingError(
                'WORKER_ABORTED',
                true,
                'Video processing was aborted',
              ),
            );
            return;
          }
          if (error) {
            reject(
              new VideoMediaProcessingError(
                timedOut ? 'MEDIA_TOOL_TIMEOUT' : 'MEDIA_TOOL_FAILED',
                timedOut,
                `${executable} did not complete successfully`,
              ),
            );
            return;
          }
          resolve({ stdout, stderr });
        },
      );
      const abortChild = (): void => {
        child.kill('SIGKILL');
      };
      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      signal?.addEventListener('abort', abortChild, { once: true });
      if (signal?.aborted) {
        abortChild();
      }
    });
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) {
      throw new VideoMediaProcessingError(
        'WORKER_ABORTED',
        true,
        'Video processing was aborted',
      );
    }
  }

  private unsupportedMedia(): VideoMediaProcessingError {
    return new VideoMediaProcessingError(
      'MEDIA_PROFILE_UNSUPPORTED',
      false,
      'Video does not match the supported MP4/H.264/AAC profile',
    );
  }
}
