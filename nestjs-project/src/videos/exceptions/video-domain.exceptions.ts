import { HttpStatus } from '@nestjs/common';
import { DomainException } from '../../common/exceptions/domain.exception';

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', HttpStatus.NOT_FOUND, 'Video not found');
  }
}

export class VideoUploadSessionNotFoundException extends DomainException {
  constructor() {
    super(
      'UPLOAD_SESSION_NOT_FOUND',
      HttpStatus.NOT_FOUND,
      'Upload session not found',
    );
  }
}

export class VideoStateConflictException extends DomainException {
  constructor() {
    super(
      'VIDEO_STATE_CONFLICT',
      HttpStatus.CONFLICT,
      'The requested operation is not valid for the video state',
    );
  }
}

export class VideoUploadSessionExpiredException extends DomainException {
  constructor() {
    super(
      'UPLOAD_SESSION_EXPIRED',
      HttpStatus.GONE,
      'The upload session has expired',
    );
  }
}

export class VideoTooLargeException extends DomainException {
  constructor() {
    super(
      'VIDEO_TOO_LARGE',
      HttpStatus.PAYLOAD_TOO_LARGE,
      'The video exceeds the maximum upload size',
    );
  }
}

export class VideoUploadCompletionInvalidException extends DomainException {
  constructor() {
    super(
      'UPLOAD_COMPLETION_INVALID',
      HttpStatus.UNPROCESSABLE_ENTITY,
      'The uploaded object does not match the upload session',
    );
  }
}

export class VideoUploadSizeInvalidException extends DomainException {
  constructor() {
    super(
      'UPLOAD_SIZE_INVALID',
      HttpStatus.UNPROCESSABLE_ENTITY,
      'The declared upload size must be a positive safe integer',
    );
  }
}

export class VideoProcessingLeaseLostException extends DomainException {
  constructor() {
    super(
      'VIDEO_PROCESSING_LEASE_LOST',
      HttpStatus.CONFLICT,
      'The processing job lease is no longer valid',
    );
  }
}

export class VideoProcessingWorkerInputInvalidException extends DomainException {
  constructor() {
    super(
      'VIDEO_PROCESSING_WORKER_INPUT_INVALID',
      HttpStatus.UNPROCESSABLE_ENTITY,
      'The processing worker input is invalid',
    );
  }
}

export class VideoProcessingResultInvalidException extends DomainException {
  constructor() {
    super(
      'VIDEO_PROCESSING_RESULT_INVALID',
      HttpStatus.UNPROCESSABLE_ENTITY,
      'The processed video does not match the supported media profile',
    );
  }
}
