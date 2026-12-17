import { IsString, MaxLength, MinLength } from 'class-validator';

export class GoogleLoginDto {
  @IsString()
  @MinLength(1)
  @MaxLength(8192)
  idToken!: string;

  @IsString()
  @MinLength(32)
  @MaxLength(128)
  state!: string;
}
