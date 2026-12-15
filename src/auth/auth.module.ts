import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { JwtAuthGuard } from './jwt-auth.guard';
import { PermissionsGuard } from './guards/permissions.guard';
import { GoogleStrategy } from './strategies/google.strategy';
import { LockoutService } from './lockout.service';
import { PrismaModule } from '../prisma.module';
import { EmailModule } from '../email/email.module';
import { LegalModule } from '../legal/legal.module';

@Module({
  imports: [
    PassportModule.register({ session: false }),
    JwtModule.register({
      secret: process.env.JWT_SECRET || 'your-secret-key',
      signOptions: { expiresIn: '30m' },
    }),
    /**
     * IP-level rate limiting for the auth module.
     *
     * Two tiers (both must pass for the request to proceed):
     *   "burst"  — prevents sudden spikes: max 10 attempts per 60 s window
     *   "hourly" — sustained-attack cap:   max 30 attempts per hour
     *
     * These run server-side and cannot be bypassed from the browser.
     * They complement the per-account lockout in LockoutService.
     */
    ThrottlerModule.forRoot([
      { name: 'burst',  ttl: 60_000,       limit: 10 },
      { name: 'hourly', ttl: 3_600_000,    limit: 30 },
    ]),
    PrismaModule,
    EmailModule,
    LegalModule,
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    LockoutService,
    JwtAuthGuard,
    PermissionsGuard,
    GoogleStrategy,
    // Apply IP throttling to every route in this module.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
  exports: [
    AuthService,
    LockoutService,
    JwtAuthGuard,
    PermissionsGuard,
    JwtModule,
  ],
})
export class AuthModule {}
