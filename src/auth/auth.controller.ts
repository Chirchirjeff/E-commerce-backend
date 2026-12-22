// src/auth/auth.controller.ts
import {
  Controller,
  Post,
  Get,
  Patch,
  Delete,
  Param,
  Body,
  UseGuards,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  Query,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Throttle, SkipThrottle } from '@nestjs/throttler';
import { GENERAL_THROTTLE, STRICT_THROTTLE } from './throttle.constants';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { SkipGuard } from './decorators/skip-guard.decorator';
import { ALLOWED_IMAGE_MIME_TYPES, SIZE_LIMITS } from '../lib/image-sanitizer';
import { LegalService, legalRequestMeta } from '../legal/legal.service';

/**
 * Every route here is rate limited strictly by default (sign-in, codes and
 * password resets are what an attacker hammers). Read-only profile routes
 * that the apps call on each screen opt back in to the general limit.
 */
@Controller('auth')
@Throttle(STRICT_THROTTLE)
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly legalService: LegalService,
  ) {}

  /**
   * Admin login — public, no token required.
   * Step 1: validates credentials, issues OTP, returns { otpRequired, email }.
   * Stricter throttle: 5 attempts per 60 s, 15 per hour.
   */
  @Post('admin/login')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  @Throttle({ burst: { ttl: 60_000, limit: 5 }, hourly: { ttl: 3_600_000, limit: 15 } })
  async adminLogin(@Body() body: { email: string; password: string }) {
    return this.authService.adminLogin(body.email, body.password);
  }

  /**
   * Admin login — Step 2: verify OTP, receive JWT.
   */
  @Post('admin/login/verify')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  @Throttle({ burst: { ttl: 60_000, limit: 10 }, hourly: { ttl: 3_600_000, limit: 30 } })
  async verifyAdminLoginCode(@Body() body: { email: string; code: string }) {
    return this.authService.verifyAdminLoginCode(body);
  }

  // ── Admin password reset ─────────────────────────────────────────────────

  @Post('admin/password-reset/request')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  @Throttle({ burst: { ttl: 60_000, limit: 5 }, hourly: { ttl: 3_600_000, limit: 10 } })
  async requestAdminPasswordReset(@Body() body: { email: string }) {
    return this.authService.requestAdminPasswordReset(body?.email);
  }

  @Post('admin/password-reset/verify')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  async verifyAdminPasswordResetCode(@Body() body: { email: string; code: string }) {
    return this.authService.verifyAdminPasswordResetCode(body?.email, body?.code);
  }

  @Post('admin/password-reset/confirm')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  async confirmAdminPasswordReset(@Body() body: { email: string; code: string; password: string }) {
    return this.authService.confirmAdminPasswordReset(body ?? ({} as any));
  }

  /**
   * Seller registration — public, no token required
   */
  @Post('register')
  @SkipGuard()
  async register(@Body() body: any, @Req() req: any) {
    // `body.legal` carries the seller's acceptance of the General Terms and
    // Seller Agreement (see src/legal). Refused up front when enforcement is on.
    this.legalService.assertCovers('seller', body?.legal);
    const result = await this.authService.register(body);
    await this.legalService.recordForNewAccount(
      body?.email,
      body?.legal,
      'SELLER_ONBOARDING',
      legalRequestMeta(req),
    );
    return result;
  }

  /**
   * Seller login — public, no token required.
   * Step 1: validates credentials, issues OTP, returns { otpRequired, email }.
   */
  @Post('login')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  @Throttle({ burst: { ttl: 60_000, limit: 8 }, hourly: { ttl: 3_600_000, limit: 25 } })
  async sellerLogin(@Body() body: { email: string; password: string }) {
    return this.authService.sellerLogin(body.email, body.password);
  }

  /**
   * Seller login — Step 2: verify OTP, receive JWT.
   */
  @Post('login/verify')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  @Throttle({ burst: { ttl: 60_000, limit: 10 }, hourly: { ttl: 3_600_000, limit: 30 } })
  async verifySellerLoginCode(@Body() body: { email: string; code: string }) {
    return this.authService.verifySellerLoginCode(body);
  }

  @Post('buyer/register')
  @SkipGuard()
  async registerBuyer(
    @Body() body: { name: string; email: string; password: string; phone?: string; legal?: any },
    @Req() req: any,
  ) {
    // `body.legal` carries the buyer's acceptance of the General Terms and Buyer Terms.
    this.legalService.assertCovers('buyer', body?.legal);
    const result = await this.authService.registerBuyer(body);
    await this.legalService.recordForNewAccount(
      body?.email,
      body?.legal,
      'REGISTRATION',
      legalRequestMeta(req),
    );
    return result;
  }

  @Post('buyer/login')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  @Throttle({ burst: { ttl: 60_000, limit: 8 }, hourly: { ttl: 3_600_000, limit: 25 } })
  async beginBuyerLogin(@Body() body: { email: string; password: string }) {
    return this.authService.beginBuyerLogin(body);
  }

  @Post('buyer/verify')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  async verifyBuyerCode(@Body() body: { email: string; code: string; purpose: 'LOGIN' | 'VERIFY_EMAIL' }) {
    return this.authService.verifyBuyerCode(body);
  }

  // ── Password reset by emailed code (buyers and sellers) ─────────────────
  // The buyer/* paths are kept for app versions already in people's hands.

  @Post(['password-reset/request', 'buyer/password-reset/request'])
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  async requestPasswordReset(@Body() body: { email: string }) {
    return this.authService.requestPasswordReset(body?.email);
  }

  @Post('password-reset/verify')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  async verifyPasswordResetCode(@Body() body: { email: string; code: string }) {
    return this.authService.verifyPasswordResetCode(body?.email, body?.code);
  }

  @Post(['password-reset/confirm', 'buyer/password-reset/confirm'])
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  async confirmPasswordReset(
    @Body() body: { email?: string; code?: string; token?: string; password: string },
  ) {
    return this.authService.confirmPasswordReset(body ?? ({} as any));
  }

  /** Get current seller profile — protected */
  @Get('me')
  @Throttle(GENERAL_THROTTLE)
  async getSellerProfile(@Req() req: any) {
    return this.authService.getSellerProfile(req.user.id);
  }

  /** Buyer edits their own name, username and phone. */
  @Patch('me')
  async updateBuyerProfile(
    @Req() req: any,
    @Body() body: { name?: string; phone?: string | null; username?: string | null },
  ) {
    return this.authService.updateBuyerProfile(req.user.id, body);
  }

  /** GET /auth/me/username-check?username=jane.doe — live availability. */
  @Get('me/username-check')
  @Throttle(GENERAL_THROTTLE)
  async checkUsername(@Req() req: any, @Query('username') username: string) {
    return this.authService.checkUsername(req.user.id, username);
  }

  /**
   * POST /auth/me/avatar (multipart/form-data, field "file") — set profile photo.
   *
   * Security layers:
   *  • multer: ALLOWED_IMAGE_MIME_TYPES allowlist + 5 MB hard cap.
   *  • authService.setAvatar → uploadAvatarToCloudinary → sanitizeImage:
   *    magic-byte check → sharp re-encode (strips EXIF/metadata) → UUID rename.
   */
  @Post('me/avatar')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: SIZE_LIMITS.AVATAR },
      fileFilter: (_req, file, cb) => {
        if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
          return cb(
            new BadRequestException('Use a JPG, PNG, WebP or HEIC photo.') as any,
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadAvatar(@Req() req: any, @UploadedFile() file: Express.Multer.File) {
    return this.authService.setAvatar(req.user.id, file);
  }

  @Delete('me/avatar')
  async removeAvatar(@Req() req: any) {
    return this.authService.removeAvatar(req.user.id);
  }

  /** Step 1 of an email change: code goes to the new address. */
  @Post('me/email/request')
  @HttpCode(HttpStatus.OK)
  async requestEmailChange(@Req() req: any, @Body() body: { newEmail: string; currentPassword: string }) {
    return this.authService.requestEmailChange(req.user.id, body);
  }

  /** Step 2: confirm the code; returns a fresh token and the updated account. */
  @Post('me/email/confirm')
  @HttpCode(HttpStatus.OK)
  async confirmEmailChange(@Req() req: any, @Body() body: { code: string }) {
    return this.authService.confirmEmailChange(req.user.id, body?.code);
  }

  /** Buyer changes their password while signed in. */
  @Post('me/password')
  @HttpCode(HttpStatus.OK)
  async changeBuyerPassword(@Req() req: any, @Body() body: { currentPassword: string; newPassword: string }) {
    return this.authService.changeBuyerPassword(req.user.id, body);
  }

  @Post('me/addresses')
  async saveBuyerAddress(@Req() req: any, @Body() body: any) {
    return this.authService.saveBuyerAddress(req.user.id, body);
  }

  @Patch('me/addresses/:id/default')
  async setDefaultBuyerAddress(@Req() req: any, @Param('id') id: string) {
    return this.authService.setDefaultBuyerAddress(req.user.id, id);
  }

  @Delete('me/addresses/:id')
  async deleteBuyerAddress(@Req() req: any, @Param('id') id: string) {
    return this.authService.deleteBuyerAddress(req.user.id, id);
  }

  /**
   * POST /auth/google/mobile
   * Called by the Mall React Native app after native Google sign-in.
   */
  @Post('google/mobile')
  @SkipGuard()
  @HttpCode(HttpStatus.OK)
  async googleMobileLogin(@Body() body: { idToken: string }) {
    if (!body?.idToken) {
      throw new BadRequestException('idToken is required');
    }
    return this.authService.googleMobileLogin(body.idToken);
  }

  /**
   * GET /auth/google?app=seller|buyer
   * Initiates the Google OAuth redirect.
   */
  @Get('google')
  @SkipGuard()
  @SkipThrottle()
  googleAuth(@Query('app') app: string, @Req() req: any, @Res() res: Response) {
    const state = app === 'seller' ? 'seller' : 'buyer';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const passport = require('passport') as typeof import('passport');
    passport.authenticate('google', {
      scope: ['email', 'profile'],
      state,
      session: false,
    } as any)(req, res, () => {});
  }

  /**
   * GET /auth/google/callback
   * Google redirects here after the user approves.
   */
  @Get('google/callback')
  @SkipGuard()
  @SkipThrottle()
  @UseGuards(AuthGuard('google'))
  async googleAuthCallback(
    @Req() req: any,
    @Query('state') state: string,
    @Res() res: Response,
  ) {
    const { access_token } = req.user as { access_token: string; isNewUser: boolean };

    const isSeller = state === 'seller';
    const baseUrl = isSeller
      ? (process.env.SELLER_APP_URL ?? 'http://localhost:3002')
      : (process.env.WEBAPP_URL ?? 'http://localhost:3000');

    return res.redirect(
      `${baseUrl}/auth/google/callback?token=${encodeURIComponent(access_token)}`,
    );
  }

  /** GET /auth/admin/me — protected, skip throttle (not a login endpoint) */
  @Get('admin/me')
  @Throttle(GENERAL_THROTTLE)
  @UseGuards(JwtAuthGuard)
  @SkipThrottle()
  async getAdminProfile(@Req() req: any) {
    return this.authService.getAdminProfile(req.user.sub);
  }
}
