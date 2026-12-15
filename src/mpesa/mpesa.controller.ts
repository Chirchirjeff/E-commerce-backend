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
import { SkipGuard } from '../auth/decorators/skip-guard.decorator';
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
   * Public endpoint — no account required.
   * Initiates an STK push to the buyer's phone. The order is created later
   * inside the callback once Safaricom confirms payment.
   *
   * Body: { phoneNumber, amount, orderPayload }
   * Returns: { checkoutRequestId, merchantRequestId, responseDescription, orderNumber }
   */
  @Post('stk-push')
  @SkipGuard()
  async initiateStkPush(@Body() dto: InitiateStkPushDto, @Req() req: any) {
    // Refuse before charging when acceptance is enforced and missing.
    this.legalService.assertCovers('buyer', dto.legal);
    const result = await this.mpesaService.initiateStkPush(dto);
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
   * POST /mpesa/callback
   *
   * Public endpoint — Safaricom posts the payment result here.
   * Always returns HTTP 200 with a success acknowledgement immediately;
   * actual processing happens asynchronously.
   */
  @Post('callback')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  async handleCallback(@Body() body: any) {
    this.logger.log('M-Pesa callback received');
    this.mpesaService.handleCallback(body).catch((err) => {
      this.logger.error('Callback processing error', err?.message);
    });

    return {
      ResultCode: 0,
      ResultDesc: 'Accepted',
    };
  }
}
