import { IsInt, IsString, MaxLength, Min, MinLength } from 'class-validator';

export class StartVideoUploadSessionDto {
  @IsInt()
  @Min(1)
  declaredSizeBytes: number;

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  originalFilename: string;
}
