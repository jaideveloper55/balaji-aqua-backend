import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class MobileDeviceDto {
  @ApiProperty({ description: "Firebase's token for this phone" })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token!: string;
}
