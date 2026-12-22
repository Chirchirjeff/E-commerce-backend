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
import { jwtSecret } from './jwt-secret';
import { GENERAL_THROTTLE } from './throttle.constants';

@Module({
  imports: [
    PassportModule.register({ session: false }),
    // registerAsync so the secret is read at start-up (after .env is loaded)
    // and a missing secret stops the API from booting. See jwt-secret.ts.
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: jwtSecret(),
        signOptions: { expiresIn: '30m' },
      }),
    }),
    /**
     * IP-level rate limiting.
     *
     * The guard registered below with APP_GUARD is GLOBAL in Nest: it covers
     * every route in the API, not only this module. The defaults here are
     * therefore the general limits, sized for normal browsing and payment
     * polling. Sensitive routes opt in to STRICT_THROTTLE (the whole
     * AuthController, starting a payment, guest order lookup).
     *
     * Two tiers, both of which must pass: "burst" (per minute) and "hourly".
     * They complement the per-account lockout in LockoutService.
     */
    ThrottlerModule.forRoot([
      { name: 'burst', ...GENERAL_THROTTLE.burst },
      { name: 'hourly', ...GENERAL_THROTTLE.hourly },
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
    // Global: applies to every route in the API (see the note above).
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
