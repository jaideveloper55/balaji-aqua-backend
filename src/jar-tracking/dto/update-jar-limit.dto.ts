import { ApiProperty } from '@nestjs/swagger';
import { IsInt, Max, Min, ValidateIf } from 'class-validator';

export class UpdateJarLimitDto {
  @ApiProperty({ example: 40, nullable: true, description: 'null = no limit' })
  @ValidateIf((dto: UpdateJarLimitDto) => dto.jarLimit !== null)
  @IsInt()
  @Min(1)
  @Max(99_999)
  jarLimit!: number | null;
}
