import {
  Body,
  Controller,
  Delete,
  Get,
  Head,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import type { JwtPayload } from '../auth/auth.types';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { CreateVideoDraftDto } from './dto/create-video-draft.dto';
import { CreateVideoPartUrlsDto } from './dto/create-video-part-urls.dto';
import { StartVideoUploadSessionDto } from './dto/start-video-upload-session.dto';
import {
  VideoPartUploadUrlDto,
  VideoProcessingStatusDto,
  VideoResourceDto,
  VideoUploadProgressDto,
  VideoUploadSessionStartedDto,
} from './dto/video-response.dto';
import { VideosService } from './videos.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Head(':videoId/playback')
  @Public()
  @ApiOperation({
    summary: 'Resolve public video playback metadata',
    description:
      'Redirects HEAD to a signed object HEAD request without a body. Range is intentionally ignored.',
  })
  @ApiResponse({
    status: 307,
    description: 'Temporary redirect to signed object metadata',
    headers: { Location: { schema: { type: 'string', format: 'uri' } } },
  })
  @ApiResponse({
    status: 404,
    description: 'Public ready video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async playbackHead(
    @Param('videoId') videoId: string,
    @Res() response: Response,
  ): Promise<void> {
    const url = await this.videosService.createPublicVideoDeliveryUrl(
      videoId,
      'HEAD',
      'inline',
    );
    response
      .status(HttpStatus.TEMPORARY_REDIRECT)
      .setHeader('Location', url)
      .end();
  }

  @Get(':videoId/playback')
  @Public()
  @ApiOperation({
    summary: 'Resolve public video playback',
    description:
      'Redirects a ready public video to a short-lived signed object URL. A valid single unsatisfiable byte range returns 416 with the verified object size; malformed or multiple ranges are left to the storage provider after redirect.',
  })
  @ApiResponse({
    status: 307,
    description: 'Temporary redirect to the video object',
    headers: { Location: { schema: { type: 'string', format: 'uri' } } },
  })
  @ApiResponse({
    status: 416,
    description: 'Single byte range is not satisfiable',
    headers: {
      'Content-Range': {
        schema: { type: 'string', example: 'bytes */4096' },
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Public ready video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async playback(
    @Param('videoId') videoId: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    const delivery =
      await this.videosService.createPublicVideoGetDeliveryResult(
        videoId,
        'inline',
        rangeHeader,
      );
    if (delivery.kind === 'range_not_satisfiable') {
      response
        .status(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
        .setHeader('Content-Range', delivery.contentRange)
        .end();
      return;
    }

    response
      .status(HttpStatus.TEMPORARY_REDIRECT)
      .setHeader('Location', delivery.url)
      .end();
  }

  @Head(':videoId/download')
  @Public()
  @ApiOperation({
    summary: 'Resolve public video download metadata',
    description:
      'Redirects HEAD to signed object metadata with attachment disposition and no response body.',
  })
  @ApiResponse({
    status: 307,
    description: 'Temporary redirect to signed object metadata',
    headers: { Location: { schema: { type: 'string', format: 'uri' } } },
  })
  @ApiResponse({
    status: 404,
    description: 'Public ready video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async downloadHead(
    @Param('videoId') videoId: string,
    @Res() response: Response,
  ): Promise<void> {
    const url = await this.videosService.createPublicVideoDeliveryUrl(
      videoId,
      'HEAD',
      'attachment',
    );
    response
      .status(HttpStatus.TEMPORARY_REDIRECT)
      .setHeader('Location', url)
      .end();
  }

  @Get(':videoId/download')
  @Public()
  @ApiOperation({
    summary: 'Download a public video',
    description:
      'Redirects a ready public video to a signed object URL with attachment disposition. A valid single unsatisfiable byte range returns 416 with the verified object size; malformed or multiple ranges are left to the storage provider after redirect.',
  })
  @ApiResponse({
    status: 307,
    description: 'Temporary redirect to the downloadable video object',
    headers: { Location: { schema: { type: 'string', format: 'uri' } } },
  })
  @ApiResponse({
    status: 416,
    description: 'Single byte range is not satisfiable',
    headers: {
      'Content-Range': {
        schema: { type: 'string', example: 'bytes */4096' },
      },
    },
  })
  @ApiResponse({
    status: 404,
    description: 'Public ready video not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async download(
    @Param('videoId') videoId: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    const delivery =
      await this.videosService.createPublicVideoGetDeliveryResult(
        videoId,
        'attachment',
        rangeHeader,
      );
    if (delivery.kind === 'range_not_satisfiable') {
      response
        .status(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
        .setHeader('Content-Range', delivery.contentRange)
        .end();
      return;
    }

    response
      .status(HttpStatus.TEMPORARY_REDIRECT)
      .setHeader('Location', delivery.url)
      .end();
  }

  @Post()
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Create a private video draft',
    description: 'Creates an owner-scoped video draft with private visibility.',
  })
  @ApiResponse({
    status: 201,
    description: 'Private video draft created',
    type: VideoResourceDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'The authenticated user has no channel',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async createDraft(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateVideoDraftDto,
  ): Promise<VideoResourceDto> {
    const video = await this.videosService.createDraft(user.sub, dto);
    return VideoResourceDto.fromEntity(video);
  }

  @Post(':videoId/upload-sessions')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Start a multipart video upload',
    description:
      'Starts a private storage upload for an owned draft and returns its resumable session receipt.',
  })
  @ApiResponse({
    status: 201,
    description: 'Upload session started',
    type: VideoUploadSessionStartedDto,
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found for the authenticated owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not a draft or already has an active upload',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 413,
    description: 'Declared upload size exceeds the configured maximum',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 422,
    description: 'Declared size or filename is invalid',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async startUploadSession(
    @CurrentUser() user: JwtPayload,
    @Param('videoId') videoId: string,
    @Body() dto: StartVideoUploadSessionDto,
  ): Promise<VideoUploadSessionStartedDto> {
    const result = await this.videosService.startUploadSession(
      user.sub,
      videoId,
      dto,
    );
    return {
      video: VideoResourceDto.fromEntity(result.video),
      uploadSession: result.uploadSession,
    };
  }

  @Get(':videoId/upload-sessions/current')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Resume the current multipart upload',
    description:
      'Returns the owner’s active session and storage-confirmed uploaded parts for browser-side resume.',
  })
  @ApiResponse({
    status: 200,
    description: 'Current upload session and uploaded parts',
    type: VideoUploadProgressDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video or active upload session not found',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload is not in a resumable state',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'Upload session has expired',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async resumeCurrentUpload(
    @CurrentUser() user: JwtPayload,
    @Param('videoId') videoId: string,
  ): Promise<VideoUploadProgressDto> {
    const progress = await this.videosService.getCurrentUploadProgress(
      user.sub,
      videoId,
    );
    return VideoUploadProgressDto.fromProgress(progress);
  }

  @Get(':videoId/upload-sessions/:sessionId')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get multipart upload progress',
    description:
      'Returns the session receipt and parts confirmed by private storage without exposing ETags or storage identifiers.',
  })
  @ApiResponse({
    status: 200,
    description: 'Upload progress',
    type: VideoUploadProgressDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description:
      'Video or upload session not found for the authenticated owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload is not in a resumable state',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'Upload session has expired',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getUploadProgress(
    @CurrentUser() user: JwtPayload,
    @Param('videoId') videoId: string,
    @Param('sessionId') sessionId: string,
  ): Promise<VideoUploadProgressDto> {
    const progress = await this.videosService.getUploadProgress(
      user.sub,
      videoId,
      sessionId,
    );
    return VideoUploadProgressDto.fromProgress(progress);
  }

  @Post(':videoId/upload-sessions/:sessionId/part-urls')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Create bounded multipart part URLs',
    description:
      'Creates at most four short-lived signed URLs for valid part numbers in the owner’s active session.',
  })
  @ApiResponse({
    status: 200,
    description: 'Signed URLs for the requested parts',
    type: [VideoPartUploadUrlDto],
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description:
      'Video or upload session not found for the authenticated owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload is not accepting parts',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'Upload session has expired',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 422,
    description: 'One or more part numbers are invalid',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async createPartUrls(
    @CurrentUser() user: JwtPayload,
    @Param('videoId') videoId: string,
    @Param('sessionId') sessionId: string,
    @Body() dto: CreateVideoPartUrlsDto,
  ): Promise<VideoPartUploadUrlDto[]> {
    const partUrls = await this.videosService.createPartUploadUrls(
      user.sub,
      videoId,
      sessionId,
      dto.partNumbers,
    );
    return partUrls.map((partUrl) =>
      VideoPartUploadUrlDto.fromUploadUrl(partUrl),
    );
  }

  @Post(':videoId/upload-sessions/:sessionId/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete the multipart video upload',
    description:
      'Verifies the completed object and atomically queues it for asynchronous processing.',
  })
  @ApiResponse({
    status: 202,
    description: 'Upload completed and processing accepted',
    type: VideoResourceDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description:
      'Video or upload session not found for the authenticated owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload cannot be completed in its current state',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 410,
    description: 'Upload session has expired',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 422,
    description: 'Uploaded object does not match the declared manifest',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('videoId') videoId: string,
    @Param('sessionId') sessionId: string,
  ): Promise<VideoResourceDto> {
    const video = await this.videosService.completeUpload(
      user.sub,
      videoId,
      sessionId,
    );
    return VideoResourceDto.fromEntity(video);
  }

  @Delete(':videoId/upload-sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Cancel a multipart video upload',
    description:
      'Aborts an owner’s active multipart upload and returns the video to private draft state.',
  })
  @ApiResponse({ status: 204, description: 'Upload canceled' })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description:
      'Video or upload session not found for the authenticated owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'Upload cannot be canceled in its current state',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async cancelUpload(
    @CurrentUser() user: JwtPayload,
    @Param('videoId') videoId: string,
    @Param('sessionId') sessionId: string,
  ): Promise<void> {
    await this.videosService.cancelUploadSession(user.sub, videoId, sessionId);
  }

  @Get(':videoId/processing-status')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get owner-scoped video processing status',
    description:
      'Returns safe lifecycle and sanitized failure information for an owned video.',
  })
  @ApiResponse({
    status: 200,
    description: 'Video processing status',
    type: VideoProcessingStatusDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found for the authenticated owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  getProcessingStatus(
    @CurrentUser() user: JwtPayload,
    @Param('videoId') videoId: string,
  ): Promise<VideoProcessingStatusDto> {
    return this.videosService.getProcessingStatus(user.sub, videoId);
  }
}
