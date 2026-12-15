import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ACCEPTANCE_CONTEXTS, CONSENT_PURPOSES } from '../legal-documents';

export class AcceptedDocumentDto {
  @IsString()
  @MaxLength(64)
  key: string;

  @IsString()
  @MaxLength(32)
  version: string;
}

/**
 * What a client sends to say "the user ticked the box for these documents".
 * Embedded in registration and checkout requests as `legal`, and used as the
 * body of POST /legal/acceptances.
 */
export class LegalAcceptanceDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => AcceptedDocumentDto)
  documents: AcceptedDocumentDto[];

  @IsOptional()
  @IsIn(ACCEPTANCE_CONTEXTS as unknown as string[])
  context?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  channel?: string;
}

export class SetConsentDto {
  @IsIn(CONSENT_PURPOSES as unknown as string[])
  purpose: string;

  @IsBoolean()
  granted: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  channel?: string;
}
