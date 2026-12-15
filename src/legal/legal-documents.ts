/**
 * Registry of the legal documents that users are asked to ACCEPT.
 *
 * The full text lives in the workspace-level `legal/` folder and is copied
 * into each client app by `legal/scripts/sync-legal.mjs`. This file holds only
 * what the server needs to validate and record an acceptance: the stable key,
 * the current version and who must accept it.
 *
 * Changing a version here makes every earlier acceptance of that document
 * stale: `GET /legal/acceptances/me` then lists it as pending and the clients
 * ask the user to accept again. Bump a version only for a material change.
 *
 * Notices (privacy policy, cookie policy, ...) are not listed: they inform,
 * they are not accepted, and showing them must not be recorded as consent.
 */

export type LegalAudience = 'buyer' | 'seller';

export interface LegalDocumentDefinition {
  /** Stable identifier; also the URL slug in the client apps. */
  key: string;
  title: string;
  /** Version currently in force. */
  version: string;
  /** Audiences that must accept this document before using the platform. */
  requiredFor: LegalAudience[];
}

export const LEGAL_DOCUMENTS: LegalDocumentDefinition[] = [
  {
    key: 'general-terms',
    title: 'General Terms and Conditions of Use',
    version: '0.1-draft',
    requiredFor: ['buyer', 'seller'],
  },
  {
    key: 'buyer-terms',
    title: 'Buyer Terms and Conditions',
    version: '0.1-draft',
    requiredFor: ['buyer'],
  },
  {
    key: 'seller-agreement',
    title: 'Seller Agreement',
    version: '0.1-draft',
    requiredFor: ['seller'],
  },
];

export const ACCEPTANCE_CONTEXTS = [
  'REGISTRATION',
  'SELLER_ONBOARDING',
  'CHECKOUT',
  'REACCEPTANCE',
] as const;
export type AcceptanceContext = (typeof ACCEPTANCE_CONTEXTS)[number];

export const CONSENT_PURPOSES = [
  'MARKETING_EMAIL',
  'MARKETING_SMS',
  'MARKETING_WHATSAPP',
] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

/** Version of the Marketing Communications and Consent Policy in force. */
export const MARKETING_POLICY_VERSION = '0.1-draft';

export function requiredDocumentsFor(audience: LegalAudience): LegalDocumentDefinition[] {
  return LEGAL_DOCUMENTS.filter((doc) => doc.requiredFor.includes(audience));
}
