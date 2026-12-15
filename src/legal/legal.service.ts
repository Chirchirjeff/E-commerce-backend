import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import {
  ACCEPTANCE_CONTEXTS,
  AcceptanceContext,
  CONSENT_PURPOSES,
  LEGAL_DOCUMENTS,
  LegalAudience,
  MARKETING_POLICY_VERSION,
  requiredDocumentsFor,
} from './legal-documents';

export interface RequestMeta {
  ip?: string | null;
  userAgent?: string | null;
}

export interface AcceptanceInput {
  documents?: Array<{ key?: unknown; version?: unknown }>;
  context?: string;
  channel?: string;
}

/** Pull the client IP and user-agent from a request, as evidence of the event. */
export function legalRequestMeta(req: any): RequestMeta {
  const forwarded = req?.headers?.['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  const userAgent = req?.headers?.['user-agent'];
  return {
    ip: (first?.trim() || req?.ip || null) as string | null,
    userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 512) : null,
  };
}

@Injectable()
export class LegalService {
  private readonly logger = new Logger(LegalService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * When true, registration and checkout are refused unless the request
   * carries acceptance of every required document at its current version.
   * Leave off until every client (including the released mobile app) sends
   * the `legal` field, otherwise older clients can no longer register or pay.
   */
  get enforcementEnabled(): boolean {
    return process.env.LEGAL_REQUIRE_ACCEPTANCE === 'true';
  }

  listDocuments() {
    return { documents: LEGAL_DOCUMENTS, marketingPolicyVersion: MARKETING_POLICY_VERSION };
  }

  /**
   * Keep only entries that name a known document at its CURRENT version.
   * An acceptance of a superseded version is worthless as evidence that the
   * person agreed to the terms in force, so it is rejected, not stored.
   */
  private normalise(input?: AcceptanceInput | null) {
    const seen = new Set<string>();
    const valid: Array<{ key: string; version: string }> = [];
    for (const entry of input?.documents ?? []) {
      const key = typeof entry?.key === 'string' ? entry.key : '';
      const version = typeof entry?.version === 'string' ? entry.version : '';
      const definition = LEGAL_DOCUMENTS.find((doc) => doc.key === key);
      if (!definition || definition.version !== version || seen.has(key)) continue;
      seen.add(key);
      valid.push({ key, version });
    }
    return valid;
  }

  /**
   * Throws when enforcement is on and the submission does not cover every
   * document the audience must accept. Call BEFORE creating the account or
   * starting the payment so nothing is created without a valid acceptance.
   */
  assertCovers(audience: LegalAudience, input?: AcceptanceInput | null): void {
    if (!this.enforcementEnabled) return;
    const accepted = new Set(this.normalise(input).map((doc) => doc.key));
    const missing = requiredDocumentsFor(audience).filter((doc) => !accepted.has(doc.key));
    if (missing.length > 0) {
      throw new BadRequestException({
        message: `Please read and accept: ${missing.map((doc) => doc.title).join(', ')}`,
        code: 'LEGAL_ACCEPTANCE_REQUIRED',
        documents: missing,
      });
    }
  }

  /** Write one append-only row per accepted document. Returns the rows written. */
  async record(params: {
    userId?: string | null;
    reference?: string | null;
    input?: AcceptanceInput | null;
    defaultContext: AcceptanceContext;
    meta?: RequestMeta;
  }) {
    const documents = this.normalise(params.input);
    if (documents.length === 0) return [];
    if (!params.userId && !params.reference) return [];

    const requested = params.input?.context;
    const context = (ACCEPTANCE_CONTEXTS as readonly string[]).includes(requested ?? '')
      ? (requested as AcceptanceContext)
      : params.defaultContext;
    const channel =
      typeof params.input?.channel === 'string' ? params.input.channel.slice(0, 32) : null;

    return this.prisma.client.$transaction(
      documents.map((doc) =>
        this.prisma.client.legalAcceptance.create({
          data: {
            userId: params.userId ?? null,
            reference: params.reference ?? null,
            documentKey: doc.key,
            version: doc.version,
            context,
            channel,
            ipAddress: params.meta?.ip ?? null,
            userAgent: params.meta?.userAgent ?? null,
          },
          select: { id: true, documentKey: true, version: true, acceptedAt: true },
        }),
      ),
    );
  }

  /**
   * Record the acceptance sent with a registration request. The account has
   * just been created, so it is looked up by the email it registered with.
   * A failure here is logged and does not undo the registration: the user is
   * asked again at next sign-in because the document still shows as pending.
   */
  async recordForNewAccount(
    email: unknown,
    input: AcceptanceInput | null | undefined,
    defaultContext: AcceptanceContext,
    meta: RequestMeta,
  ): Promise<void> {
    try {
      const normalised = String(email ?? '').trim().toLowerCase();
      if (!normalised || !input) return;
      const user = await this.prisma.client.user.findUnique({
        where: { email: normalised },
        select: { id: true },
      });
      if (!user) return;
      await this.record({ userId: user.id, input, defaultContext, meta });
    } catch (error: any) {
      this.logger.error(`Could not record legal acceptance at registration: ${error?.message}`);
    }
  }

  /** The user's acceptance history plus what they still need to accept. */
  async statusFor(userId: string, audience?: LegalAudience) {
    const rows = await this.prisma.client.legalAcceptance.findMany({
      where: { userId },
      orderBy: { acceptedAt: 'desc' },
      select: {
        id: true,
        documentKey: true,
        version: true,
        context: true,
        channel: true,
        acceptedAt: true,
      },
    });
    const current = new Set(rows.map((row) => `${row.documentKey}@${row.version}`));
    const required = audience ? requiredDocumentsFor(audience) : [];
    const pending = required.filter((doc) => !current.has(`${doc.key}@${doc.version}`));
    return { acceptances: rows, pending };
  }

  // ── Consent to optional processing (marketing) ─────────────────────────────

  async setConsent(
    userId: string,
    body: { purpose: string; granted: boolean; channel?: string },
    meta: RequestMeta,
  ) {
    if (!(CONSENT_PURPOSES as readonly string[]).includes(body.purpose)) {
      throw new BadRequestException('Unknown consent purpose');
    }
    await this.prisma.client.consentRecord.create({
      data: {
        userId,
        purpose: body.purpose,
        granted: body.granted === true,
        policyVersion: MARKETING_POLICY_VERSION,
        channel: body.channel?.slice(0, 32) ?? null,
        ipAddress: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
      },
    });
    return this.consentsFor(userId);
  }

  /**
   * Current state per purpose. No record means no consent: optional
   * processing is off until the user switches it on.
   */
  async consentsFor(userId: string) {
    const rows = await this.prisma.client.consentRecord.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { purpose: true, granted: true, policyVersion: true, createdAt: true },
    });
    const consents = CONSENT_PURPOSES.map((purpose) => {
      const latest = rows.find((row) => row.purpose === purpose);
      return {
        purpose,
        granted: latest?.granted ?? false,
        decidedAt: latest?.createdAt ?? null,
        policyVersion: latest?.policyVersion ?? null,
      };
    });
    return { consents, marketingPolicyVersion: MARKETING_POLICY_VERSION };
  }

  /** True only when the latest decision for the purpose is a grant. */
  async hasConsent(userId: string, purpose: string): Promise<boolean> {
    const latest = await this.prisma.client.consentRecord.findFirst({
      where: { userId, purpose },
      orderBy: { createdAt: 'desc' },
      select: { granted: true },
    });
    return latest?.granted === true;
  }

  // ── Admin: read-only audit view ────────────────────────────────────────────

  async adminList(filters: { userId?: string; reference?: string; documentKey?: string; take?: number }) {
    const take = Math.min(Math.max(Number(filters.take) || 50, 1), 200);
    return this.prisma.client.legalAcceptance.findMany({
      where: {
        ...(filters.userId ? { userId: filters.userId } : {}),
        ...(filters.reference ? { reference: filters.reference } : {}),
        ...(filters.documentKey ? { documentKey: filters.documentKey } : {}),
      },
      orderBy: { acceptedAt: 'desc' },
      take,
      include: { user: { select: { id: true, name: true, email: true } } },
    });
  }
}
