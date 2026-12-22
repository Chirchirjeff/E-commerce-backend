import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  HttpCode,
  HttpStatus,
  Logger,
  Req,
} from '@nestjs/common';
import { MpesaService } from './mpesa.service';
import { InitiateStkPushDto } from './dto/create-mpesa.dto';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { SkipGuard, OptionalAuth } from '../auth/decorators/skip-guard.decorator';
import { STRICT_THROTTLE } from '../auth/throttle.constants';
import { LegalService, legalRequestMeta } from '../legal/legal.service';

@Controller('mpesa')
export class MpesaController {
  private readonly logger = new Logger(MpesaController.name);

  constructor(
    private readonly mpesaService: MpesaService,
    private readonly legalService: LegalService,
  ) {}

  /**
   * POST /mpesa/stk-push
   *
   * No account required. A session token is optional: when one is sent, the
   * order is linked to that buyer. The amount is recomputed on the server (see
   * MpesaService.priceOrder); a request whose amount differs gets a 409 with
   * the correct total. The order is created once Safaricom confirms payment.
   *
   * Body: { phoneNumber, amount, orderPayload }
   * Returns: { checkoutRequestId, merchantRequestId, responseDescription, orderNumber }
   */
  @Post('stk-push')
  @OptionalAuth()
  @Throttle(STRICT_THROTTLE)
  async initiateStkPush(@Body() dto: InitiateStkPushDto, @Req() req: any) {
    // Refuse before charging when acceptance is enforced and missing.
    this.legalService.assertCovers('buyer', dto.legal);
    // Administrators are not buyers; only a buyer account is linked to the order.
    const buyerId: string | null = req.user?.id && !req.user.isAdmin ? req.user.id : null;
    const result = await this.mpesaService.initiateStkPush(dto, buyerId);
    // Evidence of acceptance is keyed to the payment request, which links to
    // the order (and to the buyer, when signed in) once payment is confirmed.
    try {
      await this.legalService.record({
        reference: `checkout:${result.checkoutRequestId}`,
        input: dto.legal,
        defaultContext: 'CHECKOUT',
        meta: legalRequestMeta(req),
      });
    } catch (error: any) {
      this.logger.error(`Could not record legal acceptance at checkout: ${error?.message}`);
    }
    return result;
  }

  /**
   * GET /mpesa/status/:checkoutRequestId
   *
   * Public endpoint — anyone with the checkoutRequestId can poll status.
   * Returns: { status, orderId, resultDescription, mpesaReceiptNumber }
   *   status: PENDING | SUCCESS | FAILED | CANCELLED | TIMEOUT
   */
  @Get('status/:checkoutRequestId')
  @SkipGuard()
  async getStatus(@Param('checkoutRequestId') checkoutRequestId: string) {
    return this.mpesaService.getTransactionStatus(checkoutRequestId);
  }

  /**
   * POST /mpesa/callback/:token   (current)
   * POST /mpesa/callback          (only while MPESA_CALLBACK_SECRET is unset)
   *
   * Safaricom posts the payment result here. Always answers HTTP 200 straight
   * away; processing happens afterwards. The body is never trusted on its
   * own: MpesaService confirms the outcome with Safaricom before acting.
   *
   * Not rate limited: every callback comes from a few Safaricom addresses.
   */
  @Post(['callback', 'callback/:token'])
  @SkipGuard()
  @SkipThrottle()
  @HttpCode(HttpStatus.OK)
  async handleCallback(@Body() body: any, @Param('token') token?: string) {
    const authorised = this.mpesaService.isCallbackAuthorised(token);
    if (!authorised) {
      // Same reply as a genuine callback, so a prober learns nothing.
      this.logger.warn('M-Pesa callback rejected: missing or wrong callback secret');
    } else {
      this.logger.log('M-Pesa callback received');
      this.mpesaService.handleCallback(body, true).catch((err) => {
        this.logger.error(`Callback processing error: ${err?.message}`);
      });
    }

    return {
      ResultCode: 0,
      ResultDesc: 'Accepted',
    };
  }
}
