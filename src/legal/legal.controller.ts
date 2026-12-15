/**
 * LegalController
 * ===============
 * GET  /legal/documents          — public: documents that need acceptance, with current versions
 * GET  /legal/acceptances/me     — signed-in user: history + documents still pending (?audience=buyer|seller)
 * POST /legal/acceptances        — signed-in user: record acceptance of the current versions
 * GET  /legal/consents/me        — signed-in user: current marketing consent state
 * POST /legal/consents           — signed-in user: grant or withdraw one marketing consent
 * GET  /legal/admin/acceptances  — admin (can_manage_settings): read-only audit list
 *
 * Acceptances sent with registration and guest checkout are recorded by the
 * auth and mpesa controllers; there is deliberately no unauthenticated write
 * endpoint here.
 */
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { SkipGuard } from '../auth/decorators/skip-guard.decorator';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { LegalService, legalRequestMeta } from './legal.service';
import { LegalAcceptanceDto, SetConsentDto } from './dto/legal.dto';
import type { LegalAudience } from './legal-documents';

function audienceFrom(value: unknown): LegalAudience | undefined {
  return value === 'buyer' || value === 'seller' ? value : undefined;
}

/** Acceptances and consents belong to buyer/seller accounts, not admin logins. */
function userIdOf(req: any): string {
  if (!req?.user?.id || req.user.isAdmin) {
    throw new ForbiddenException('This endpoint is for buyer and seller accounts');
  }
  return req.user.id;
}

@Controller('legal')
export class LegalController {
  constructor(private readonly legal: LegalService) {}

  @Get('documents')
  @SkipGuard()
  documents() {
    return this.legal.listDocuments();
  }

  @Get('acceptances/me')
  myAcceptances(@Req() req: any, @Query('audience') audience?: string) {
    return this.legal.statusFor(userIdOf(req), audienceFrom(audience));
  }

  @Post('acceptances')
  async accept(
    @Req() req: any,
    @Body() body: LegalAcceptanceDto,
    @Query('audience') audience?: string,
  ) {
    const userId = userIdOf(req);
    await this.legal.record({
      userId,
      input: body,
      defaultContext: 'REACCEPTANCE',
      meta: legalRequestMeta(req),
    });
    return this.legal.statusFor(userId, audienceFrom(audience));
  }

  @Get('consents/me')
  myConsents(@Req() req: any) {
    return this.legal.consentsFor(userIdOf(req));
  }

  @Post('consents')
  setConsent(@Req() req: any, @Body() body: SetConsentDto) {
    return this.legal.setConsent(userIdOf(req), body, legalRequestMeta(req));
  }

  @Get('admin/acceptances')
  @UseGuards(PermissionsGuard)
  @RequirePermissions('can_manage_settings')
  adminAcceptances(
    @Query('userId') userId?: string,
    @Query('reference') reference?: string,
    @Query('documentKey') documentKey?: string,
    @Query('take') take?: string,
  ) {
    return this.legal.adminList({ userId, reference, documentKey, take: Number(take) });
  }
}
