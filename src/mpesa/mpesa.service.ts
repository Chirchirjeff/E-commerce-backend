import {
  Injectable,
  Logger,
  InternalServerErrorException,
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma.service';
import { EmailService } from '../email/email.service';
import { InitiateStkPushDto, OrderPayloadDto } from './dto/create-mpesa.dto';
import { resolvePickupStation } from '../delivery/pickup-stations';

/**
 * Transaction states (MpesaTransaction.status):
 *
 *   PENDING        STK push sent, no confirmed outcome yet
 *   PROCESSING     payment confirmed, order being created (short-lived lock)
 *   SUCCESS        paid and the order exists
 *   FAILED         Safaricom confirmed the payment did not go through
 *   CANCELLED      Safaricom confirmed the buyer cancelled
 *   TIMEOUT        no outcome after 5 minutes; still re-checked for 24 hours
 *   PAID_NO_ORDER  money was received but the order could not be created;
 *                  needs a person to fix or refund (an alert is sent)
 */
const CLAIMABLE = ['PENDING', 'TIMEOUT'];
const PENDING_TIMEOUT_MS = 5 * 60 * 1000;
/** A PROCESSING row older than this was abandoned by a crash and may be retried. */
const STALE_PROCESSING_MS = 5 * 60 * 1000;
/** Reconciliation looks back this far for unresolved payments. */
const RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;
const RECONCILE_INTERVAL_MS = 60 * 1000;
/** Do not ask Safaricom about the same payment more often than this. */
const MIN_QUERY_GAP_MS = 20 * 1000;

type Verdict =
  | { state: 'PAID'; resultCode: string; resultDesc: string }
  | { state: 'NOT_PAID'; resultCode: string; resultDesc: string }
  | { state: 'UNKNOWN'; reason: string };

interface StoredOrderPayload {
  customerName?: string;
  customerEmail?: string | null;
  customerPhone?: string;
  deliveryAddress?: string;
  deliveryCity?: string;
  deliveryState?: string;
  deliveryZip?: string;
  shopId: string;
  buyerId?: string | null;
  items: { productId: string; quantity: number; price: number }[];
  itemsTotal?: number;
  deliveryFee?: number;
  pickupStationId?: string | null;
}

@Injectable()
export class MpesaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MpesaService.name);

  private cachedToken: { value: string; expiresAt: number } | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private reconciling = false;
  /** checkoutRequestId → when we last asked Safaricom, and how many times. */
  private readonly queryLog = new Map<string, { at: number; attempts: number }>();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
  ) {}

  // ========================================
  // LIFECYCLE
  // ========================================

  onModuleInit() {
    if (!this.config.get<string>('MPESA_CALLBACK_SECRET')) {
      this.logger.warn(
        'MPESA_CALLBACK_SECRET is not set. Callbacks are still confirmed with Safaricom ' +
          'before an order is created, but set the secret so that only Safaricom can reach the callback.',
      );
    }
    const disabled =
      process.env.NODE_ENV === 'test' ||
      this.config.get<string>('MPESA_RECONCILE_DISABLED') === 'true' ||
      !this.config.get<string>('CONSUMER_KEY');
    if (disabled) return;

    this.reconcileTimer = setInterval(() => {
      this.reconcilePending().catch((err) =>
        this.logger.error(`Reconciliation run failed: ${err?.message}`),
      );
    }, RECONCILE_INTERVAL_MS);
    // Never keep the process alive just for this timer.
    this.reconcileTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
  }

  // ========================================
  // HELPERS
  // ========================================

  /**
   * Safaricom API base URL.
   * MPESA_BASE_URL wins if set; otherwise MPESA_ENV=sandbox selects the
   * sandbox and anything else is production (the previous behaviour).
   */
  private get baseUrl(): string {
    const explicit = this.config.get<string>('MPESA_BASE_URL');
    if (explicit) return explicit.replace(/\/+$/, '');
    return this.config.get<string>('MPESA_ENV') === 'sandbox'
      ? 'https://sandbox.safaricom.co.ke'
      : 'https://api.safaricom.co.ke';
  }

  /**
   * Generate a unique, human-readable order number.
   * Format: QZ0000000001 (12 chars, global across every shop).
   *
   * PostgreSQL allocates the sequence atomically, including while other STK
   * requests are still pending. The same number fits Daraja's 12-char
   * AccountReference field and is therefore what the buyer sees on M-Pesa.
   */
  private async generateOrderNumber(
    prisma: Parameters<Parameters<typeof this.prisma.client.$transaction>[0]>[0],
  ): Promise<string> {
    const rows = await prisma.$queryRaw<{ value: bigint }[]>`SELECT nextval('order_number_seq') AS value`;
    return `QZ${rows[0].value.toString().padStart(10, '0')}`;
  }

  /**
   * Normalize a Kenyan phone number to 2547XXXXXXXX format required by Daraja.
   * Accepts: 07XXXXXXXX, 01XXXXXXXX, +2547XXXXXXXX, 2547XXXXXXXX
   */
  private normalizePhone(raw: string): string {
    const cleaned = raw.replace(/\s+/g, '').replace(/^\+/, '');
    if (cleaned.startsWith('254')) return cleaned;
    if (cleaned.startsWith('0')) return `254${cleaned.slice(1)}`;
    throw new BadRequestException(
      `Cannot normalize phone number: ${raw}. Use format 0712345678 or 254712345678.`,
    );
  }

  /**
   * Fetch an OAuth access token from Safaricom. Tokens last an hour, so one is
   * reused until shortly before it expires instead of being fetched per call.
   */
  private async getAccessToken(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAt > Date.now()) {
      return this.cachedToken.value;
    }

    const consumerKey = this.config.get<string>('CONSUMER_KEY');
    const consumerSecret = this.config.get<string>('CONSUMER_SECRET');

    if (!consumerKey || !consumerSecret) {
      throw new InternalServerErrorException(
        'M-Pesa CONSUMER_KEY or CONSUMER_SECRET not configured',
      );
    }

    const credentials = Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');

    const response = await axios.get(
      `${this.baseUrl}/oauth/v1/generate?grant_type=client_credentials`,
      {
        headers: { Authorization: `Basic ${credentials}` },
        timeout: 20_000,
      },
    );

    const value = response.data.access_token as string;
    const lifetimeSeconds = Number(response.data.expires_in) || 3599;
    // Renew a minute early so a token never expires mid-request.
    this.cachedToken = {
      value,
      expiresAt: Date.now() + Math.max(lifetimeSeconds - 60, 60) * 1000,
    };
    return value;
  }

  /**
   * Build the Base64-encoded password Daraja requires:
   *   Base64(ShortCode + Passkey + Timestamp)
   */
  private buildPassword(timestamp: string): string {
    const shortCode = this.config.get<string>('SHORT_CODE');
    const passkey = this.config.get<string>('PASSKEY');

    if (!shortCode || !passkey) {
      throw new InternalServerErrorException(
        'M-Pesa SHORT_CODE or PASSKEY not configured',
      );
    }

    return Buffer.from(`${shortCode}${passkey}${timestamp}`).toString('base64');
  }

  /** Returns timestamp in YYYYMMDDHHmmss format */
  private getTimestamp(): string {
    return new Date()
      .toISOString()
      .replace(/[-T:.Z]/g, '')
      .slice(0, 14);
  }

  // ========================================
  // CALLBACK ADDRESS
  // ========================================

  /**
   * The address Safaricom is told to call. When MPESA_CALLBACK_SECRET is set
   * it is appended as a path segment, so the address cannot be guessed.
   */
  private callbackUrl(): string {
    const base = this.config.get<string>('MPESA_CALLBACK_URL');
    if (!base) {
      throw new InternalServerErrorException('M-Pesa MPESA_CALLBACK_URL not configured');
    }
    const secret = this.config.get<string>('MPESA_CALLBACK_SECRET');
    const trimmed = base.replace(/\/+$/, '');
    return secret ? `${trimmed}/${encodeURIComponent(secret)}` : trimmed;
  }

  /**
   * Whether a callback request carried the right secret. With no secret
   * configured every callback is let through to the Safaricom confirmation
   * step, which is what actually decides the outcome.
   */
  isCallbackAuthorised(token: string | undefined): boolean {
    const secret = this.config.get<string>('MPESA_CALLBACK_SECRET');
    if (!secret) return true;
    if (!token) return false;
    const a = crypto.createHash('sha256').update(token).digest();
    const b = crypto.createHash('sha256').update(secret).digest();
    return crypto.timingSafeEqual(a, b);
  }

  // ========================================
  // PRICING
  // ========================================

  /**
   * Work out what an order costs from the database. Nothing about price is
   * taken from the request: unit prices come from the products table, the
   * delivery fee from the server's pickup-station list.
   *
   * Also checks that every product belongs to the shop and is in stock.
   */
  private async priceOrder(payload: OrderPayloadDto): Promise<{
    items: { productId: string; quantity: number; price: number }[];
    itemsTotal: number;
    deliveryFee: number;
    pickupStationId: string | null;
    total: number;
  }> {
    const shop = await this.prisma.client.shop.findUnique({
      where: { id: payload.shopId },
      select: { id: true },
    });
    if (!shop) throw new BadRequestException('This shop is no longer available.');

    // The same product on two lines counts as one for stock purposes.
    const wanted = new Map<string, number>();
    for (const item of payload.items) {
      wanted.set(item.productId, (wanted.get(item.productId) ?? 0) + item.quantity);
    }

    const products = await this.prisma.client.product.findMany({
      where: { id: { in: [...wanted.keys()] } },
      select: {
        id: true,
        name: true,
        price: true,
        salePrice: true,
        stockQuantity: true,
        shopId: true,
      },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    let itemsTotal = 0;
    const items: { productId: string; quantity: number; price: number }[] = [];
    for (const [productId, quantity] of wanted) {
      const product = byId.get(productId);
      if (!product || product.shopId !== payload.shopId) {
        throw new BadRequestException(
          'An item in your order is no longer available from this shop. Please review your cart.',
        );
      }
      if (product.stockQuantity < quantity) {
        throw new ConflictException(
          product.stockQuantity > 0
            ? `Only ${product.stockQuantity} of "${product.name}" left. Please lower the quantity.`
            : `"${product.name}" is out of stock.`,
        );
      }
      // Same rule as the storefront and the app: a sale price applies only
      // when it is lower than the regular price.
      const unit =
        product.salePrice != null && product.salePrice > 0 && product.salePrice < product.price
          ? product.salePrice
          : product.price;
      itemsTotal += unit * quantity;
      items.push({ productId, quantity, price: unit });
    }

    const station = resolvePickupStation(payload.pickupStationId, payload.deliveryAddress);
    if (station === null) {
      throw new BadRequestException(
        'That pickup station is not available. Please choose another one.',
      );
    }
    const deliveryFee = station?.fee ?? 0;

    return {
      items,
      itemsTotal,
      deliveryFee,
      pickupStationId: station?.id ?? null,
      // Daraja only accepts whole shillings.
      total: Math.round(itemsTotal + deliveryFee),
    };
  }

  // ========================================
  // STK PUSH
  // ========================================

  /**
   * Initiate a Lipa Na M-Pesa Online (STK Push) request.
   * No account is required. Creates a pending MpesaTransaction record and
   * returns the CheckoutRequestID that the frontend uses to poll for status.
   *
   * @param buyerId the signed-in buyer, from the session token (null for guests)
   */
  async initiateStkPush(
    dto: InitiateStkPushDto,
    buyerId: string | null = null,
  ): Promise<{
    checkoutRequestId: string;
    merchantRequestId: string;
    responseDescription: string;
    orderNumber: string;
  }> {
    const shortCode = this.config.get<string>('SHORT_CODE');
    if (!shortCode) {
      throw new InternalServerErrorException('M-Pesa SHORT_CODE not configured');
    }
    const callbackUrl = this.callbackUrl();

    const phone = this.normalizePhone(dto.phoneNumber);

    // ── Price the order on the server and compare with what the buyer saw ──
    const quote = await this.priceOrder(dto.orderPayload);
    if (quote.total < 1) {
      throw new BadRequestException('The order total must be at least KES 1.');
    }
    if (Math.round(dto.amount) !== quote.total) {
      this.logger.warn(
        `Amount mismatch on STK push: client sent ${dto.amount}, server total is ${quote.total} ` +
          `(shop ${dto.orderPayload.shopId})`,
      );
      // 409 with the correct figure so clients can refresh and retry.
      throw new ConflictException({
        message: `The total for this order is now KES ${quote.total.toLocaleString('en-KE')}. Please review your cart and try again.`,
        expectedAmount: quote.total,
        itemsTotal: quote.itemsTotal,
        deliveryFee: quote.deliveryFee,
      });
    }

    // ── Generate order number BEFORE the STK push so it goes on the statement ──
    // Use a serializable transaction to prevent duplicate numbers under concurrency.
    const orderNumber = await this.prisma.client.$transaction(
      async (prisma) => this.generateOrderNumber(prisma),
      { isolationLevel: 'Serializable' },
    );

    this.logger.log(`Reserved order number ${orderNumber}`);

    const timestamp = this.getTimestamp();
    const password = this.buildPassword(timestamp);

    let stkResponse: any;
    try {
      const accessToken = await this.getAccessToken();
      const response = await axios.post(
        `${this.baseUrl}/mpesa/stkpush/v1/processrequest`,
        {
          BusinessShortCode: shortCode,
          Password: password,
          Timestamp: timestamp,
          TransactionType: 'CustomerPayBillOnline',
          Amount: quote.total,
          PartyA: phone,
          PartyB: shortCode,
          PhoneNumber: phone,
          CallBackURL: callbackUrl,
          // Global order numbers are exactly 12 characters, Daraja's limit.
          AccountReference: orderNumber,
          // Description shown on the PIN prompt screen
          TransactionDesc: `Quzaurban order ${orderNumber}`,
        },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          timeout: 30_000,
        },
      );
      stkResponse = response.data;
    } catch (err: any) {
      if (err instanceof InternalServerErrorException) throw err;
      // A rejected token may have been revoked early; fetch a new one next time.
      if (err.response?.status === 401) this.cachedToken = null;
      const detail = err.response?.data || err.message;
      // Full detail goes to the log only; the buyer gets a plain message.
      this.logger.error(`STK push failed: ${JSON.stringify(detail)}`);
      throw new ServiceUnavailableException(
        'We could not reach M-Pesa. Please try again in a moment.',
      );
    }

    // ResponseCode "0" means the push was accepted by Safaricom
    if (stkResponse.ResponseCode !== '0') {
      this.logger.warn(`STK push rejected: ${stkResponse.ResponseDescription}`);
      throw new BadRequestException(
        'M-Pesa did not accept the payment request. Check the phone number and try again.',
      );
    }

    // Persist a PENDING transaction, carrying the reserved order number and the
    // server-priced order so settlement never depends on what the client sent.
    const stored: StoredOrderPayload = {
      customerName: dto.orderPayload.customerName,
      customerEmail: dto.orderPayload.customerEmail ?? null,
      customerPhone: dto.orderPayload.customerPhone,
      deliveryAddress: dto.orderPayload.deliveryAddress,
      deliveryCity: dto.orderPayload.deliveryCity,
      deliveryState: dto.orderPayload.deliveryState,
      deliveryZip: dto.orderPayload.deliveryZip,
      shopId: dto.orderPayload.shopId,
      // From the session token, never from the request body.
      buyerId,
      items: quote.items,
      itemsTotal: quote.itemsTotal,
      deliveryFee: quote.deliveryFee,
      pickupStationId: quote.pickupStationId,
    };

    await this.prisma.client.mpesaTransaction.create({
      data: {
        checkoutRequestId: stkResponse.CheckoutRequestID,
        merchantRequestId: stkResponse.MerchantRequestID,
        amount: quote.total,
        phoneNumber: phone,
        responseCode: stkResponse.ResponseCode,
        responseDescription: stkResponse.ResponseDescription,
        status: 'PENDING',
        orderNumber,
        callbackMetadata: stored as any,
      },
    });

    return {
      checkoutRequestId: stkResponse.CheckoutRequestID,
      merchantRequestId: stkResponse.MerchantRequestID,
      responseDescription: stkResponse.ResponseDescription,
      orderNumber,
    };
  }

  // ========================================
  // CONFIRMATION WITH SAFARICOM
  // ========================================

  /**
   * Ask Safaricom directly what happened to an STK push (the "STK query").
   *
   * This is what makes a payment trustworthy: the callback endpoint is public,
   * so its content alone proves nothing. The answer here comes over a
   * connection this server opened to Safaricom with its own credentials.
   */
  private async queryStk(checkoutRequestId: string): Promise<Verdict> {
    const shortCode = this.config.get<string>('SHORT_CODE');
    try {
      const timestamp = this.getTimestamp();
      const password = this.buildPassword(timestamp);
      const accessToken = await this.getAccessToken();
      const { data } = await axios.post(
        `${this.baseUrl}/mpesa/stkpushquery/v1/query`,
        {
          BusinessShortCode: shortCode,
          Password: password,
          Timestamp: timestamp,
          CheckoutRequestID: checkoutRequestId,
        },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          timeout: 20_000,
        },
      );

      if (data?.ResultCode === undefined || data?.ResultCode === null) {
        return { state: 'UNKNOWN', reason: 'No result code in the reply' };
      }
      const resultCode = String(data.ResultCode);
      const resultDesc = String(data.ResultDesc ?? '');
      if (resultCode === '0') return { state: 'PAID', resultCode, resultDesc };
      // 4999: Safaricom is still processing the request.
      if (resultCode === '4999') return { state: 'UNKNOWN', reason: resultDesc };
      return { state: 'NOT_PAID', resultCode, resultDesc };
    } catch (err: any) {
      if (err.response?.status === 401) this.cachedToken = null;
      // While the buyer has not yet answered the prompt Safaricom replies with
      // an error ("The transaction is being processed"). Rate limits and
      // network failures land here too. None of them is an answer.
      const detail = err.response?.data?.errorMessage || err.message;
      return { state: 'UNKNOWN', reason: String(detail) };
    }
  }

  /** queryStk with per-payment spacing, so Safaricom is not asked too often. */
  private async queryStkThrottled(checkoutRequestId: string, force = false): Promise<Verdict> {
    const last = this.queryLog.get(checkoutRequestId);
    if (!force && last && Date.now() - last.at < MIN_QUERY_GAP_MS) {
      return { state: 'UNKNOWN', reason: 'Checked very recently' };
    }
    this.queryLog.set(checkoutRequestId, {
      at: Date.now(),
      attempts: (last?.attempts ?? 0) + 1,
    });
    const verdict = await this.queryStk(checkoutRequestId);
    if (verdict.state !== 'UNKNOWN') this.queryLog.delete(checkoutRequestId);
    return verdict;
  }

  // ========================================
  // CALLBACK (called by Safaricom)
  // ========================================

  /**
   * Handle the M-Pesa payment notification.
   *
   * The callback is treated as a prompt to look, not as proof. Whatever it
   * claims, the outcome is confirmed with Safaricom before an order is
   * created or a payment is marked failed. If Safaricom cannot be reached the
   * transaction stays pending and the reconciliation run picks it up.
   *
   * @param authorised whether the request carried MPESA_CALLBACK_SECRET
   */
  async handleCallback(body: any, authorised = true): Promise<void> {
    const stk = body?.Body?.stkCallback;
    if (!stk || typeof stk.CheckoutRequestID !== 'string') {
      this.logger.warn('Callback received with unexpected shape');
      return;
    }

    const checkoutRequestId: string = stk.CheckoutRequestID;
    const claimedCode = String(stk.ResultCode);
    const claimedDesc = String(stk.ResultDesc ?? '');

    this.logger.log(
      `Callback received — CheckoutRequestID: ${checkoutRequestId}, ResultCode: ${claimedCode}`,
    );

    const transaction = await this.prisma.client.mpesaTransaction.findUnique({
      where: { checkoutRequestId },
      select: { status: true, amount: true },
    });

    if (!transaction) {
      this.logger.warn(`No transaction found for CheckoutRequestID: ${checkoutRequestId}`);
      return;
    }

    // Already settled (idempotency). TIMEOUT is not final: a late payment still counts.
    if (!CLAIMABLE.includes(transaction.status)) {
      this.logger.log(`Transaction ${checkoutRequestId} already ${transaction.status} — skipping`);
      return;
    }

    const items: any[] = Array.isArray(stk.CallbackMetadata?.Item) ? stk.CallbackMetadata.Item : [];
    const get = (name: string) => items.find((i: any) => i?.Name === name)?.Value;
    const receipt = get('MpesaReceiptNumber');
    const paidAmount = Number(get('Amount'));

    // Escape hatch for an outage of Safaricom's query API: the callback's own
    // word is accepted only if it arrived on the secret address.
    const trustCallback =
      this.config.get<string>('MPESA_TRUST_CALLBACK_WITHOUT_QUERY') === 'true' &&
      !!this.config.get<string>('MPESA_CALLBACK_SECRET') &&
      authorised;

    const verdict: Verdict = trustCallback
      ? claimedCode === '0'
        ? { state: 'PAID', resultCode: claimedCode, resultDesc: claimedDesc }
        : { state: 'NOT_PAID', resultCode: claimedCode, resultDesc: claimedDesc }
      : await this.queryStkThrottled(checkoutRequestId, true);

    if (verdict.state === 'UNKNOWN') {
      this.logger.warn(
        `Could not confirm ${checkoutRequestId} with Safaricom (${verdict.reason}); left pending for reconciliation`,
      );
      return;
    }

    if (verdict.state === 'PAID' && claimedCode !== '0') {
      this.logger.warn(`Callback for ${checkoutRequestId} claimed failure but Safaricom confirms payment`);
    }
    if (verdict.state === 'NOT_PAID' && claimedCode === '0') {
      this.logger.error(
        `Callback for ${checkoutRequestId} claimed success but Safaricom says it was not paid ` +
          `(${verdict.resultCode}: ${verdict.resultDesc}). Possible forged callback.`,
      );
    }

    await this.settle(checkoutRequestId, verdict, {
      receipt: typeof receipt === 'string' && claimedCode === '0' ? receipt : undefined,
      paidAmount: Number.isFinite(paidAmount) ? paidAmount : undefined,
    });
  }

  // ========================================
  // SETTLEMENT
  // ========================================

  /**
   * Apply a confirmed outcome to a transaction, exactly once.
   * Shared by the callback, the status poll and the reconciliation run.
   */
  private async settle(
    checkoutRequestId: string,
    verdict: Exclude<Verdict, { state: 'UNKNOWN' }>,
    extra: { receipt?: string; paidAmount?: number } = {},
  ): Promise<void> {
    if (verdict.state === 'NOT_PAID') {
      const { count } = await this.prisma.client.mpesaTransaction.updateMany({
        where: { checkoutRequestId, status: { in: CLAIMABLE } },
        data: {
          // 1032 = the buyer cancelled the prompt
          status: verdict.resultCode === '1032' ? 'CANCELLED' : 'FAILED',
          resultCode: verdict.resultCode,
          resultDescription: verdict.resultDesc,
        },
      });
      if (count) {
        this.logger.warn(
          `Payment not completed for ${checkoutRequestId} — ${verdict.resultCode}: ${verdict.resultDesc}`,
        );
      }
      return;
    }

    // ── Paid. Take the lock so two confirmations cannot both create an order. ──
    const { count } = await this.prisma.client.mpesaTransaction.updateMany({
      where: {
        checkoutRequestId,
        OR: [
          { status: { in: CLAIMABLE } },
          { status: 'PROCESSING', updatedAt: { lt: new Date(Date.now() - STALE_PROCESSING_MS) } },
        ],
      },
      data: { status: 'PROCESSING' },
    });
    if (!count) return; // someone else is handling it, or it is already settled

    const transaction = await this.prisma.client.mpesaTransaction.findUnique({
      where: { checkoutRequestId },
    });
    if (!transaction) return;

    const orderPayload = transaction.callbackMetadata as unknown as StoredOrderPayload | null;
    const orderNumber = transaction.orderNumber;

    const fail = async (reason: string) => {
      await this.prisma.client.mpesaTransaction.update({
        where: { checkoutRequestId },
        data: {
          status: 'PAID_NO_ORDER',
          resultCode: verdict.resultCode,
          resultDescription: reason,
          mpesaReceiptNumber: extra.receipt ?? transaction.mpesaReceiptNumber ?? null,
        },
      });
      this.logger.error(
        `PAID BUT NO ORDER — ${checkoutRequestId} (order ${orderNumber ?? 'n/a'}, ` +
          `KES ${transaction.amount}, ${this.maskPhone(transaction.phoneNumber)}): ${reason}`,
      );
      await this.alertOps(
        `Payment received but no order created (${orderNumber ?? checkoutRequestId})`,
        [
          `A buyer has paid <strong>KES ${transaction.amount}</strong> and the order could not be created.`,
          `Order number: <strong>${orderNumber ?? 'none'}</strong><br>CheckoutRequestID: ${checkoutRequestId}<br>M-Pesa receipt: ${extra.receipt ?? 'not supplied'}`,
          `Reason: ${this.escape(reason)}`,
          'Create the order by hand or refund the buyer, then record what was done.',
        ],
      );
    };

    if (!orderNumber || !orderPayload?.shopId || !Array.isArray(orderPayload.items)) {
      await fail('The saved order details are incomplete');
      return;
    }
    if (extra.paidAmount !== undefined && Math.round(extra.paidAmount) !== Math.round(transaction.amount)) {
      await fail(
        `Amount paid (KES ${extra.paidAmount}) differs from the amount requested (KES ${transaction.amount})`,
      );
      return;
    }

    let created: {
      trackingToken: string;
      shortfalls: string[];
      shop: { name: string; owner: { name: string | null; email: string } | null } | null;
      productNames: string[];
    };
    const contactPhone = orderPayload.customerPhone || transaction.phoneNumber;
    const contactName = orderPayload.customerName || 'Guest';
    const contactEmail = orderPayload.customerEmail || null;

    try {
      created = await this.prisma.client.$transaction(async (prisma) => {
        // Link the order to the buyer's account when they were signed in.
        // Check the user still exists so a deleted account cannot break the order.
        let resolvedBuyerId: string | null = null;
        if (orderPayload.buyerId) {
          const exists = await prisma.user.findUnique({
            where: { id: orderPayload.buyerId },
            select: { id: true },
          });
          resolvedBuyerId = exists?.id ?? null;
        }

        const order = await prisma.order.create({
          data: {
            orderNumber,
            trackingToken: crypto.randomBytes(24).toString('hex'),
            shopId: orderPayload.shopId,
            ...(resolvedBuyerId ? { buyerId: resolvedBuyerId } : {}),
            total: transaction.amount,
            status: 'paid',
            paymentStatus: 'PAID',
            fulfillmentStatus: 'NEW',
            deliveryStatus: 'NOT_DISPATCHED',
            escrowStatus: 'HELD',
            deliveryName: contactName,
            deliveryPhone: contactPhone,
            deliveryEmail: contactEmail,
            deliveryAddress: orderPayload.deliveryAddress || 'To be confirmed',
            deliveryCity: orderPayload.deliveryCity || 'Nairobi',
            deliveryState: orderPayload.deliveryState || 'Nairobi',
            deliveryZip: orderPayload.deliveryZip || '00100',
            items: {
              create: orderPayload.items.map((item) => ({
                productId: item.productId,
                quantity: item.quantity,
                price: item.price,
                subtotal: item.price * item.quantity,
              })),
            },
            events: {
              create: [
                { type: 'ORDER_PLACED', message: 'Order placed via M-Pesa' },
                { type: 'PAYMENT_RECEIVED', message: 'M-Pesa payment received' },
              ],
            },
          },
          select: {
            id: true,
            trackingToken: true,
            shop: {
              select: { name: true, owner: { select: { name: true, email: true } } },
            },
          },
        });

        // Deduct stock without ever going below zero. Stock was checked when
        // the payment started, but another buyer may have paid in between.
        const shortfalls: string[] = [];
        const productNames: string[] = [];
        for (const item of orderPayload.items) {
          const product = await prisma.product.findUnique({
            where: { id: item.productId },
            select: { name: true },
          });
          productNames.push(`${product?.name ?? 'Item'} × ${item.quantity}`);
          const taken = await prisma.product.updateMany({
            where: { id: item.productId, stockQuantity: { gte: item.quantity } },
            data: { stockQuantity: { decrement: item.quantity } },
          });
          if (!taken.count) {
            await prisma.product.updateMany({
              where: { id: item.productId },
              data: { stockQuantity: 0 },
            });
            shortfalls.push(product?.name ?? item.productId);
          }
        }
        if (shortfalls.length) {
          await prisma.orderEvent.create({
            data: {
              orderId: order.id,
              type: 'STOCK_SHORTFALL',
              message: `Paid for, but stock ran short: ${shortfalls.join(', ')}`,
            },
          });
        }

        await prisma.mpesaTransaction.update({
          where: { checkoutRequestId },
          data: {
            status: 'SUCCESS',
            resultCode: verdict.resultCode,
            resultDescription: verdict.resultDesc,
            mpesaReceiptNumber: extra.receipt ?? null,
            orderId: order.id,
          },
        });

        return {
          trackingToken: order.trackingToken,
          shortfalls,
          shop: order.shop,
          productNames,
        };
      });
    } catch (err: any) {
      await fail(`Order creation failed: ${err?.message ?? 'unknown error'}`);
      return;
    }

    this.logger.log(`Payment SUCCESS for ${checkoutRequestId} — order ${orderNumber}`);

    // ── Emails. A mail outage must never undo a paid order. ──
    if (contactEmail) {
      const storefrontUrl = (this.config.get<string>('STOREFRONT_URL') ?? 'http://localhost:3000')
        .replace(/\/+$/, '');
      try {
        await this.emailService.sendPaymentReceivedEmail({
          recipientEmail: contactEmail,
          recipientName: contactName,
          orderNumber,
          amount: transaction.amount,
          mpesaReceiptNumber: extra.receipt,
          trackingUrl: `${storefrontUrl}/track?orderNumber=${encodeURIComponent(orderNumber)}`,
        });
      } catch (err: any) {
        this.logger.error(`Payment receipt email failed: ${err.message}`);
      }
    }

    // Tell the seller from the server, so it does not depend on their
    // dashboard being open in a browser.
    const owner = created.shop?.owner;
    if (owner?.email) {
      const sellerApp = (this.config.get<string>('SELLER_APP_URL') ?? '').replace(/\/+$/, '');
      try {
        await this.emailService.sendSellerNoticeEmail({
          recipientEmail: owner.email,
          recipientName: owner.name || created.shop?.name || 'Seller',
          subject: `New sale — order ${orderNumber}`,
          paragraphs: [
            `You have a new paid order, <strong>${this.escape(orderNumber)}</strong>, for <strong>KES ${transaction.amount.toLocaleString('en-KE')}</strong>.`,
            `Items: ${created.productNames.map((n) => this.escape(n)).join(', ')}`,
            ...(created.shortfalls.length
              ? [
                  `<strong>Stock ran short</strong> for: ${created.shortfalls.map((n) => this.escape(n)).join(', ')}. Please contact the buyer through your dashboard.`,
                ]
              : []),
            sellerApp
              ? `<a href="${sellerApp}/orders">Open your orders</a> to accept and prepare it.`
              : 'Open your seller dashboard to accept and prepare it.',
          ],
        });
      } catch (err: any) {
        this.logger.error(`Seller sale email failed: ${err.message}`);
      }
    }

    if (created.shortfalls.length) {
      await this.alertOps(`Stock shortfall on paid order ${orderNumber}`, [
        `Order <strong>${orderNumber}</strong> was paid for but stock ran short for: ${created.shortfalls.map((n) => this.escape(n)).join(', ')}.`,
        'The seller has been told. A partial refund may be needed.',
      ]);
    }
  }

  // ========================================
  // RECONCILIATION
  // ========================================

  /**
   * Find payments with no confirmed outcome and ask Safaricom about each.
   * Runs every minute. Covers a callback that never arrived (for example
   * because the server was restarting) and one that arrived after the timeout.
   */
  async reconcilePending(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      const now = Date.now();
      const rows = await this.prisma.client.mpesaTransaction.findMany({
        where: {
          createdAt: { gte: new Date(now - RECONCILE_WINDOW_MS), lt: new Date(now - 60_000) },
          OR: [
            { status: { in: CLAIMABLE } },
            { status: 'PROCESSING', updatedAt: { lt: new Date(now - STALE_PROCESSING_MS) } },
          ],
        },
        select: { checkoutRequestId: true },
        orderBy: { createdAt: 'asc' },
        take: 25,
      });

      let asked = 0;
      for (const { checkoutRequestId } of rows) {
        if (asked >= 5) break; // stay well inside Safaricom's rate limits
        const last = this.queryLog.get(checkoutRequestId);
        // Back off: 1, 2, 3 … up to 15 minutes between attempts.
        const wait = Math.min(last?.attempts ?? 0, 15) * 60_000;
        if (last && now - last.at < wait) continue;

        asked++;
        const verdict = await this.queryStkThrottled(checkoutRequestId);
        if (verdict.state !== 'UNKNOWN') await this.settle(checkoutRequestId, verdict);
      }

      // Forget payments that have left the window.
      for (const [id, entry] of this.queryLog) {
        if (now - entry.at > RECONCILE_WINDOW_MS) this.queryLog.delete(id);
      }
    } finally {
      this.reconciling = false;
    }
  }

  // ========================================
  // STATUS CHECK (polled by frontend)
  // ========================================

  /**
   * Returns the current status of a transaction plus the orderId once created.
   * The frontend polls this until status is SUCCESS, FAILED, CANCELLED, or TIMEOUT.
   */
  async getTransactionStatus(checkoutRequestId: string): Promise<{
    status: string;
    orderId: string | null;
    orderNumber: string | null;
    resultDescription: string | null;
    mpesaReceiptNumber: string | null;
    trackingToken: string | null;
  }> {
    const select = {
      status: true,
      orderId: true,
      orderNumber: true,
      resultDescription: true,
      mpesaReceiptNumber: true,
      createdAt: true,
      order: { select: { trackingToken: true } },
    } as const;

    let transaction = await this.prisma.client.mpesaTransaction.findUnique({
      where: { checkoutRequestId },
      select,
    });

    if (!transaction) {
      throw new BadRequestException(
        `Transaction not found: ${checkoutRequestId}`,
      );
    }

    if (transaction.status === 'PENDING') {
      const ageMs = Date.now() - new Date(transaction.createdAt).getTime();

      // If the callback has not arrived after 15 seconds, ask Safaricom
      // directly rather than waiting for it.
      if (ageMs > 15_000) {
        const verdict = await this.queryStkThrottled(checkoutRequestId);
        if (verdict.state !== 'UNKNOWN') {
          await this.settle(checkoutRequestId, verdict);
          transaction = await this.prisma.client.mpesaTransaction.findUnique({
            where: { checkoutRequestId },
            select,
          });
          if (!transaction) throw new BadRequestException(`Transaction not found: ${checkoutRequestId}`);
        }
      }

      // Still nothing after 5 minutes: stop the buyer waiting. The payment is
      // not written off; reconciliation keeps checking for 24 hours.
      if (transaction.status === 'PENDING' && ageMs > PENDING_TIMEOUT_MS) {
        await this.prisma.client.mpesaTransaction.updateMany({
          where: { checkoutRequestId, status: 'PENDING' },
          data: { status: 'TIMEOUT' },
        });
        return {
          status: 'TIMEOUT',
          orderId: null,
          orderNumber: transaction.orderNumber,
          resultDescription:
            'We have not received a confirmation from M-Pesa. If you entered your PIN, do not pay again: ' +
            'your order will appear once M-Pesa confirms, or use Track Order with this order number.',
          mpesaReceiptNumber: null,
          trackingToken: null,
        };
      }
    }

    // Internal states the apps do not know about.
    if (transaction.status === 'PROCESSING') {
      return {
        status: 'PENDING',
        orderId: null,
        orderNumber: transaction.orderNumber,
        resultDescription: null,
        mpesaReceiptNumber: null,
        trackingToken: null,
      };
    }
    if (transaction.status === 'PAID_NO_ORDER') {
      return {
        status: 'FAILED',
        orderId: null,
        orderNumber: transaction.orderNumber,
        resultDescription:
          'We received your payment but could not complete your order. Please do not pay again. ' +
          `Our team has been alerted and will contact you or refund you. Quote ${transaction.orderNumber ?? 'your M-Pesa message'}.`,
        mpesaReceiptNumber: transaction.mpesaReceiptNumber,
        trackingToken: null,
      };
    }

    return {
      status: transaction.status,
      orderId: transaction.orderId,
      orderNumber: transaction.orderNumber,
      resultDescription: transaction.resultDescription,
      mpesaReceiptNumber: transaction.mpesaReceiptNumber,
      trackingToken: transaction.order?.trackingToken ?? null,
    };
  }

  // ========================================
  // SMALL UTILITIES
  // ========================================

  private escape(value: string): string {
    return String(value).replace(/[&<>'"]/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[c] as string,
    );
  }

  /** 254712345678 → 2547****5678, so logs do not hold full phone numbers. */
  private maskPhone(phone: string): string {
    return phone.length > 8 ? `${phone.slice(0, 4)}****${phone.slice(-4)}` : '****';
  }

  /**
   * Email the operations mailbox (OPS_ALERT_EMAIL) about something that needs
   * a person. Always logged as well, so an unset address loses nothing.
   */
  private async alertOps(subject: string, paragraphs: string[]): Promise<void> {
    const to = this.config.get<string>('OPS_ALERT_EMAIL');
    if (!to) {
      this.logger.warn(`OPS_ALERT_EMAIL is not set; alert not emailed: ${subject}`);
      return;
    }
    try {
      await this.emailService.sendRenderedEmail({
        to: to.split(',').map((a) => a.trim()).filter(Boolean),
        subject: `[Quzaurban alert] ${subject}`,
        html: `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#1e293b">${paragraphs
          .map((p) => `<p>${p}</p>`)
          .join('')}</body></html>`,
      });
    } catch (err: any) {
      this.logger.error(`Could not email operations alert "${subject}": ${err?.message}`);
    }
  }
}
