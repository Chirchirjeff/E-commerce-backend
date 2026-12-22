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
  Max,
  IsInt,
  ArrayMinSize,
  ArrayMaxSize,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { LegalAcceptanceDto } from '../../legal/dto/legal.dto';

// ─── Order item ───────────────────────────────────────────────────────────────

export class OrderItemPayloadDto {
  @IsString()
  @IsNotEmpty()
  productId: string;

  @IsInt()
  @Min(1)
  @Max(1000)
  quantity: number;

  /**
   * The unit price the buyer was shown. Informational only: the server looks
   * the price up in the database and never charges this value.
   */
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

  /**
   * Chosen pickup station (see GET /delivery/pickup-stations). The delivery
   * fee comes from the server's list for this id. Optional so that clients
   * released before this field existed keep working: for them the station is
   * recognised from deliveryAddress.
   */
  @IsString()
  @IsOptional()
  @MaxLength(64)
  pickupStationId?: string | null;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => OrderItemPayloadDto)
  items: OrderItemPayloadDto[];

  @IsNumber()
  @IsPositive()
  total: number;

  /**
   * Accepted for backward compatibility and IGNORED. The order is linked to
   * the account that is signed in when the payment is started (taken from the
   * session token), so a caller cannot attach an order to someone else.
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

  /**
   * The total the buyer was shown. The server recomputes the total from the
   * product prices and the delivery fee and refuses the request if this value
   * differs, so the buyer is never charged an amount they did not see.
   */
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
