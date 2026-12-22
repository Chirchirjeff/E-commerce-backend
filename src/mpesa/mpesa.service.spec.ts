import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { MpesaService } from './mpesa.service';
import { PrismaService } from '../prisma.service';
import { EmailService } from '../email/email.service';

jest.mock('axios');
const http = axios as jest.Mocked<typeof axios>;

const ENV: Record<string, string> = {
  CONSUMER_KEY: 'key',
  CONSUMER_SECRET: 'secret',
  SHORT_CODE: '174379',
  PASSKEY: 'passkey',
  MPESA_CALLBACK_URL: 'https://api.quza.test/mpesa/callback',
  STOREFRONT_URL: 'https://shop.quza.test/',
  SELLER_APP_URL: 'https://seller.quza.test',
  OPS_ALERT_EMAIL: 'ops@quza.test',
};

const product = (over: Record<string, unknown> = {}) => ({
  id: 'product-1',
  name: 'Hoodie',
  price: 1500,
  salePrice: null,
  stockQuantity: 5,
  shopId: 'shop-1',
  ...over,
});

const stkBody = (over: Record<string, unknown> = {}, payload: Record<string, unknown> = {}) =>
  ({
    phoneNumber: '0712345678',
    amount: 1505,
    orderPayload: {
      customerName: 'Buyer',
      customerEmail: 'buyer@example.com',
      customerPhone: '0712345678',
      deliveryAddress: 'Nairobi CBD Pickup Point',
      deliveryCity: 'Nairobi',
      deliveryState: 'Nairobi',
      deliveryZip: '00100',
      shopId: 'shop-1',
      pickupStationId: 'nairobi-cbd',
      items: [{ productId: 'product-1', quantity: 1, price: 1500 }],
      total: 1505,
      ...payload,
    },
    ...over,
  }) as any;

const callback = (resultCode: number, id = 'checkout-1') => ({
  Body: {
    stkCallback: {
      CheckoutRequestID: id,
      ResultCode: resultCode,
      ResultDesc: resultCode === 0 ? 'The service request is processed successfully.' : 'Request cancelled by user',
      ...(resultCode === 0
        ? {
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 1505 },
                { Name: 'MpesaReceiptNumber', Value: 'RCP123' },
              ],
            },
          }
        : {}),
    },
  },
});

describe('MpesaService', () => {
  let service: MpesaService;
  let env: Record<string, string>;
  let db: Record<string, any>;
  let tx: Record<string, any>;
  let emailService: Record<string, jest.Mock>;
  let row: Record<string, any>;

  /** Safaricom's reply to "what happened to this STK push?" */
  const safaricomSays = (resultCode: string | null) => {
    http.post.mockImplementation(async (url: string) => {
      if (url.includes('stkpushquery')) {
        if (resultCode === null) {
          const err: any = new Error('Request failed with status code 500');
          err.response = { status: 500, data: { errorMessage: 'The transaction is being processed' } };
          throw err;
        }
        return { data: { ResponseCode: '0', ResultCode: resultCode, ResultDesc: 'from query' } };
      }
      return {
        data: {
          ResponseCode: '0',
          ResponseDescription: 'Success. Request accepted for processing',
          CheckoutRequestID: 'checkout-1',
          MerchantRequestID: 'merchant-1',
        },
      };
    });
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    env = { ...ENV };
    http.get.mockResolvedValue({ data: { access_token: 'token', expires_in: '3599' } });
    safaricomSays('0');

    row = {
      checkoutRequestId: 'checkout-1',
      status: 'PENDING',
      amount: 1505,
      phoneNumber: '254712345678',
      orderNumber: 'QZ0000000001',
      mpesaReceiptNumber: null,
      createdAt: new Date(),
      callbackMetadata: {
        buyerId: 'buyer-1',
        shopId: 'shop-1',
        customerName: 'Buyer',
        customerPhone: '0712345678',
        customerEmail: 'buyer@example.com',
        deliveryAddress: 'Nairobi CBD Pickup Point',
        deliveryCity: 'Nairobi',
        items: [{ productId: 'product-1', quantity: 1, price: 1500 }],
        itemsTotal: 1500,
        deliveryFee: 5,
      },
    };

    tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ value: 1n }]),
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'buyer-1' }) },
      order: {
        create: jest.fn().mockResolvedValue({
          id: 'order-1',
          trackingToken: 'private-token',
          shop: { name: 'Shop', owner: { name: 'Seller', email: 'seller@example.com' } },
        }),
      },
      product: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Hoodie' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      orderEvent: { create: jest.fn().mockResolvedValue({}) },
      mpesaTransaction: { update: jest.fn().mockImplementation(async ({ data }) => Object.assign(row, data)) },
    };

    db = {
      shop: { findUnique: jest.fn().mockResolvedValue({ id: 'shop-1' }) },
      product: { findMany: jest.fn().mockResolvedValue([product()]) },
      mpesaTransaction: {
        create: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockImplementation(async () => ({ ...row })),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockImplementation(async ({ data }) => Object.assign(row, data)),
        // Honour the status filter so the "settle exactly once" lock is real.
        updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
          const allowed: string[] = where.status?.in ?? where.OR?.[0]?.status?.in ?? [where.status];
          if (!allowed.includes(row.status)) return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      $transaction: jest.fn((fn) => fn(tx)),
    };

    emailService = {
      sendPaymentReceivedEmail: jest.fn().mockResolvedValue(undefined),
      sendSellerNoticeEmail: jest.fn().mockResolvedValue(undefined),
      sendRenderedEmail: jest.fn().mockResolvedValue('id'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MpesaService,
        { provide: ConfigService, useValue: { get: (key: string) => env[key] } },
        { provide: PrismaService, useValue: { client: db } },
        { provide: EmailService, useValue: emailService },
      ],
    }).compile();

    service = module.get<MpesaService>(MpesaService);
  });

  const stkRequest = () => http.post.mock.calls.find(([url]) => String(url).includes('stkpush/v1'))?.[1] as any;

  describe('starting a payment', () => {
    it('charges the price from the database plus the station fee', async () => {
      await service.initiateStkPush(stkBody(), 'buyer-1');

      expect(stkRequest().Amount).toBe(1505);
      const saved = db.mpesaTransaction.create.mock.calls[0][0].data;
      expect(saved.amount).toBe(1505);
      expect(saved.callbackMetadata).toMatchObject({
        items: [{ productId: 'product-1', quantity: 1, price: 1500 }],
        itemsTotal: 1500,
        deliveryFee: 5,
        pickupStationId: 'nairobi-cbd',
      });
    });

    it('refuses an amount lower than the real total and charges nothing', async () => {
      const cheap = stkBody({ amount: 1 }, { items: [{ productId: 'product-1', quantity: 1, price: 1 }], total: 1 });

      await expect(service.initiateStkPush(cheap, null)).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ expectedAmount: 1505 }),
      });
      expect(stkRequest()).toBeUndefined();
      expect(db.mpesaTransaction.create).not.toHaveBeenCalled();
    });

    it('uses the sale price only when it is lower than the regular price', async () => {
      db.product.findMany.mockResolvedValue([product({ salePrice: 1000 })]);
      await service.initiateStkPush(stkBody({ amount: 1005 }), null);
      expect(stkRequest().Amount).toBe(1005);
    });

    it('recognises the station from the address for older clients', async () => {
      await service.initiateStkPush(stkBody({}, { pickupStationId: undefined }), null);
      expect(stkRequest().Amount).toBe(1505);
    });

    it('rejects an unknown pickup station', async () => {
      await expect(
        service.initiateStkPush(stkBody({}, { pickupStationId: 'nowhere' }), null),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('rejects a product from another shop', async () => {
      db.product.findMany.mockResolvedValue([product({ shopId: 'shop-2' })]);
      await expect(service.initiateStkPush(stkBody(), null)).rejects.toMatchObject({ status: 400 });
      expect(stkRequest()).toBeUndefined();
    });

    it('rejects an order for more than is in stock', async () => {
      db.product.findMany.mockResolvedValue([product({ stockQuantity: 0 })]);
      await expect(service.initiateStkPush(stkBody(), null)).rejects.toMatchObject({ status: 409 });
      expect(stkRequest()).toBeUndefined();
    });

    it('links the order to the signed-in buyer, not to a buyerId in the request', async () => {
      await service.initiateStkPush(stkBody({}, { buyerId: 'someone-else' }), 'buyer-1');
      expect(db.mpesaTransaction.create.mock.calls[0][0].data.callbackMetadata.buyerId).toBe('buyer-1');

      db.mpesaTransaction.create.mockClear();
      await service.initiateStkPush(stkBody({}, { buyerId: 'someone-else' }), null);
      expect(db.mpesaTransaction.create.mock.calls[0][0].data.callbackMetadata.buyerId).toBeNull();
    });

    it('puts the callback secret in the address given to Safaricom', async () => {
      env.MPESA_CALLBACK_SECRET = 's3cret';
      await service.initiateStkPush(stkBody(), null);
      expect(stkRequest().CallBackURL).toBe('https://api.quza.test/mpesa/callback/s3cret');
    });

    it('does not pass Safaricom error details to the buyer', async () => {
      http.post.mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 500, data: { errorMessage: 'internal detail' } } }));
      await expect(service.initiateStkPush(stkBody(), null)).rejects.toMatchObject({
        status: 503,
        message: expect.not.stringContaining('internal detail'),
      });
    });
  });

  describe('callback secret', () => {
    it('lets callbacks through when no secret is configured', () => {
      expect(service.isCallbackAuthorised(undefined)).toBe(true);
    });

    it('requires the exact secret once one is configured', () => {
      env.MPESA_CALLBACK_SECRET = 's3cret';
      expect(service.isCallbackAuthorised('s3cret')).toBe(true);
      expect(service.isCallbackAuthorised('wrong')).toBe(false);
      expect(service.isCallbackAuthorised(undefined)).toBe(false);
    });
  });

  describe('callback', () => {
    it('creates the order and emails buyer and seller once Safaricom confirms payment', async () => {
      await service.handleCallback(callback(0));

      expect(tx.order.create).toHaveBeenCalledTimes(1);
      expect(tx.order.create.mock.calls[0][0].data).toMatchObject({
        orderNumber: 'QZ0000000001',
        total: 1505,
        paymentStatus: 'PAID',
        buyerId: 'buyer-1',
      });
      expect(row.status).toBe('SUCCESS');
      expect(row.mpesaReceiptNumber).toBe('RCP123');
      expect(emailService.sendPaymentReceivedEmail).toHaveBeenCalledWith({
        recipientEmail: 'buyer@example.com',
        recipientName: 'Buyer',
        orderNumber: 'QZ0000000001',
        amount: 1505,
        mpesaReceiptNumber: 'RCP123',
        trackingUrl: 'https://shop.quza.test/track?orderNumber=QZ0000000001',
      });
      expect(emailService.sendSellerNoticeEmail).toHaveBeenCalledWith(
        expect.objectContaining({ recipientEmail: 'seller@example.com' }),
      );
    });

    it('ignores a forged success callback: no order when Safaricom says it was not paid', async () => {
      safaricomSays('1032');
      await service.handleCallback(callback(0));

      expect(tx.order.create).not.toHaveBeenCalled();
      expect(row.status).toBe('CANCELLED');
      expect(emailService.sendPaymentReceivedEmail).not.toHaveBeenCalled();
    });

    it('leaves the payment pending when Safaricom cannot confirm either way', async () => {
      safaricomSays(null);
      await service.handleCallback(callback(0));

      expect(tx.order.create).not.toHaveBeenCalled();
      expect(row.status).toBe('PENDING');
    });

    it('does not let a forged failure callback cancel a payment that went through', async () => {
      await service.handleCallback(callback(1032));

      expect(row.status).toBe('SUCCESS');
      expect(tx.order.create).toHaveBeenCalledTimes(1);
    });

    it('still creates the order when the confirmation arrives after the timeout', async () => {
      row.status = 'TIMEOUT';
      await service.handleCallback(callback(0));

      expect(row.status).toBe('SUCCESS');
      expect(tx.order.create).toHaveBeenCalledTimes(1);
    });

    it('creates only one order when the callback is delivered twice', async () => {
      await service.handleCallback(callback(0));
      await service.handleCallback(callback(0));

      expect(tx.order.create).toHaveBeenCalledTimes(1);
    });

    it('flags a paid transaction and alerts operations when the order cannot be created', async () => {
      tx.order.create.mockRejectedValue(new Error('db down'));
      await service.handleCallback(callback(0));

      expect(row.status).toBe('PAID_NO_ORDER');
      expect(emailService.sendRenderedEmail).toHaveBeenCalledWith(
        expect.objectContaining({ to: ['ops@quza.test'] }),
      );

      const status = await service.getTransactionStatus('checkout-1');
      expect(status.status).toBe('FAILED');
      expect(status.resultDescription).toContain('do not pay again');
    });

    it('never takes stock below zero, and records the shortfall', async () => {
      tx.product.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
      await service.handleCallback(callback(0));

      expect(row.status).toBe('SUCCESS');
      expect(tx.product.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'product-1' },
        data: { stockQuantity: 0 },
      });
      expect(tx.orderEvent.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ type: 'STOCK_SHORTFALL' }) }),
      );
    });
  });

  describe('reconciliation', () => {
    it('settles a paid transaction whose callback never arrived', async () => {
      db.mpesaTransaction.findMany.mockResolvedValue([{ checkoutRequestId: 'checkout-1' }]);
      await service.reconcilePending();

      expect(row.status).toBe('SUCCESS');
      expect(tx.order.create).toHaveBeenCalledTimes(1);
    });

    it('marks a transaction failed once Safaricom says it was not paid', async () => {
      safaricomSays('1037');
      db.mpesaTransaction.findMany.mockResolvedValue([{ checkoutRequestId: 'checkout-1' }]);
      await service.reconcilePending();

      expect(row.status).toBe('FAILED');
      expect(tx.order.create).not.toHaveBeenCalled();
    });
  });

  describe('status polling', () => {
    it('asks Safaricom directly when the callback is late', async () => {
      row.createdAt = new Date(Date.now() - 30_000);
      const status = await service.getTransactionStatus('checkout-1');

      expect(status.status).toBe('SUCCESS');
    });

    it('times out after five minutes without writing the payment off', async () => {
      safaricomSays(null);
      row.createdAt = new Date(Date.now() - 6 * 60_000);
      const status = await service.getTransactionStatus('checkout-1');

      expect(status.status).toBe('TIMEOUT');
      expect(status.resultDescription).toContain('do not pay again');
    });
  });
});
