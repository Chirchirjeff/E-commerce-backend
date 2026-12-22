/**
 * Move sellers' existing identity documents from public Cloudinary addresses
 * to private ("authenticated") storage, and replace the URLs saved in the
 * database with private references.
 *
 *   Dry run (changes nothing, lists what would move):
 *     npx ts-node --transpile-only prisma/scripts/make-kyc-docs-private.ts
 *
 *   For real:
 *     npx ts-node --transpile-only prisma/scripts/make-kyc-docs-private.ts --apply
 *
 * Before running with --apply:
 *   1. Take a database backup.
 *   2. Deploy the API with KYC_PRIVATE_STORAGE=true and confirm in the admin
 *      dashboard that a NEWLY submitted document opens.
 *
 * NOT YET RUN against a real Cloudinary account. Run the dry run first, then
 * apply to one record (--limit 1) and check it opens before doing the rest.
 * Safe to re-run: records already holding a private reference are skipped.
 */
import * as dotenv from 'dotenv';
import { join } from 'path';
dotenv.config({ path: join(__dirname, '..', '..', '.env') });

import { PrismaClient } from '@prisma/client';
import { v2 as cloudinary } from 'cloudinary';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const APPLY = process.argv.includes('--apply');
const limitArg = process.argv.indexOf('--limit');
const LIMIT = limitArg > -1 ? Number(process.argv[limitArg + 1]) : Infinity;

const PUBLIC_URL =
  /res\.cloudinary\.com\/[^/]+\/(image|raw|video)\/upload\/(?:v\d+\/)?(.+)$/i;

/** Public URL → { resourceType, publicId, format } or null if it is not one. */
function parse(url: string) {
  const match = PUBLIC_URL.exec(url);
  if (!match) return null;
  const resourceType = match[1].toLowerCase();
  const path = decodeURIComponent(match[2]);
  if (resourceType === 'raw') return { resourceType, publicId: path, format: '' };
  const dot = path.lastIndexOf('.');
  return dot > -1
    ? { resourceType, publicId: path.slice(0, dot), format: path.slice(dot + 1) }
    : { resourceType, publicId: path, format: '' };
}

async function makePrivate(url: string): Promise<string> {
  const asset = parse(url);
  if (!asset) return url; // already private, or not a Cloudinary upload URL
  const ref = `cld-private:${asset.resourceType}:${asset.format}:${asset.publicId}`;
  if (!APPLY) return ref;
  await cloudinary.uploader.rename(asset.publicId, asset.publicId, {
    resource_type: asset.resourceType,
    type: 'upload',
    to_type: 'authenticated',
    invalidate: true, // purge the public copy from Cloudinary's CDN
  });
  return ref;
}

async function main() {
  const prisma = new PrismaClient();
  const records = await prisma.kYC.findMany({
    select: { id: true, idFile: true, businessLicense: true },
  });

  let moved = 0;
  for (const record of records) {
    if (moved >= LIMIT) break;
    const idFile = await makePrivate(record.idFile);
    const businessLicense = await makePrivate(record.businessLicense);
    if (idFile === record.idFile && businessLicense === record.businessLicense) continue;

    moved++;
    console.log(`${APPLY ? 'Moved' : 'Would move'} documents for KYC ${record.id}`);
    if (APPLY) {
      await prisma.kYC.update({ where: { id: record.id }, data: { idFile, businessLicense } });
    }
  }

  console.log(
    `${moved} of ${records.length} record(s) ${APPLY ? 'moved to private storage' : 'would be moved (dry run; add --apply)'}.`,
  );
  await prisma.$disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
