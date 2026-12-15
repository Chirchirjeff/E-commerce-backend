import {
  IsNotEmpty,
  IsNumber,
  IsPositive,
  IsString,
  IsEmail,
  IsOptional,
  IsArray,
  ValidateNested,
  Matches,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { LegalAcceptanceDto } from '../../legal/dto/legal.dto';

// ─── Order item ───────────────────────────────────────────────────────────────

export class OrderItemPayloadDto {
  @IsString()
  @IsNotEmpty()
  productId: string;

  @IsNumber()
  @Min(1)
  quantity: number;

  @IsNumber()
  @IsPositive()
  price: number;
}

// ─── Order payload (stored in callbackMetadata, used to create Order on success) ─

export class OrderPayloadDto {
  @IsString()
  @IsNotEmpty()
  customerName: string;

  @IsEmail()
  @IsOptional()
  customerEmail?: string | null;

  @IsString()
  @IsNotEmpty()
  customerPhone: string;

  @IsString()
  @IsNotEmpty()
  deliveryAddress: string;

  @IsString()
  @IsNotEmpty()
  deliveryCity: string;

  @IsString()
  @IsNotEmpty()
  deliveryState: string;

  @IsString()
  @IsNotEmpty()
  deliveryZip: string;

  @IsString()
  @IsNotEmpty()
  shopId: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderItemPayloadDto)
  items: OrderItemPayloadDto[];

  @IsNumber()
  @IsPositive()
  total: number;

  /**
   * Optional: authenticated buyer's userId.
   * When present, the Order is linked to their account so they can view
   * order history and track without needing the tracking token.
   */
  @IsString()
  @IsOptional()
  buyerId?: string | null;
}

// ─── Top-level STK push request ───────────────────────────────────────────────

export class InitiateStkPushDto {
  /**
   * The buyer's M-Pesa phone number.
   * Accepted formats: 07XXXXXXXX, 01XXXXXXXX, +2547XXXXXXXX, 2547XXXXXXXX
   */
  @IsString()
  @IsNotEmpty()
  @Matches(/^(\+?254|0)[17]\d{8}$/, {
    message:
      'Phone number must be a valid Kenyan number (e.g. 0712345678 or 254712345678)',
  })
  phoneNumber: string;

  /** Amount to charge — must be a positive integer (Daraja requires whole KES) */
  @IsNumber()
  @IsPositive()
  amount: number;

  /** Full order details — saved as callbackMetadata and used to create the Order on payment success */
  @IsNotEmpty()
  @ValidateNested()
  @Type(() => OrderPayloadDto)
  orderPayload: OrderPayloadDto;

  /**
   * The buyer's acceptance of the General Terms and Buyer Terms, ticked at
   * checkout. Recorded against the CheckoutRequestID so a guest order still
   * has an acceptance record. Required only when LEGAL_REQUIRE_ACCEPTANCE=true.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => LegalAcceptanceDto)
  legal?: LegalAcceptanceDto;
}
