/**
 * Shared Cloudinary upload utility.
 * Used by UploadsController, KYC controllers, auth (avatars), and system-docs.
 *
 * Security note
 * ─────────────
 * Every image buffer passes through sanitizeImage() before being streamed to
 * Cloudinary.  sanitizeImage():
 *   1. Enforces a hard size cap.
 *   2. Checks magic bytes (not just the Content-Type header) via file-type.
 *   3. Fully re-encodes the image with sharp, destroying any embedded scripts,
 *      polyglot payloads, and all EXIF/XMP metadata.
 *   4. Returns a UUID-based filename that replaces whatever the client sent.
 *
 * Non-image uploads (PDF, Word, JSON, …) bypass sanitizeImage() and are stored
 * via uploadRawToCloudinary — they carry their own allow-list in the calling
 * controller and are always served as `resource_type: 'raw'`.
 */
import { v2 as cloudinary } from 'cloudinary';
import { sanitizeImage, SIZE_LIMITS } from './image-sanitizer';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// ─── Internal stream helper ───────────────────────────────────────────────────

function streamToCloudinary(
  buffer: Buffer,
  options: import('cloudinary').UploadApiOptions,
): Promise<{ secure_url: string; public_id: string; format?: string }> {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(options, (error, result) => {
      if (error || !result) {
        return reject(error ?? new Error('Cloudinary upload failed'));
      }
      resolve({ secure_url: result.secure_url, public_id: result.public_id, format: result.format });
    });
    stream.end(buffer);
  });
}

// ─── Private documents (identity documents, licences) ────────────────────────
//
// A normal Cloudinary upload gets a public address: anyone holding the link
// can open the file, for ever. That is wrong for identity documents.
//
// With `private: true` the file is stored with Cloudinary's "authenticated"
// delivery type, which has no public address. Instead of a URL, the upload
// returns a reference of the form
//
//     cld-private:<resource_type>:<format>:<public_id>
//
// which is what gets saved in the database. When an authorised person needs to
// see the document, signedDocumentUrl() turns the reference into a download
// link signed with the API secret that stops working after a few minutes.
//
// Switched on with KYC_PRIVATE_STORAGE=true. Left off, uploads behave exactly
// as before. See docs/go-live-hardening.md before enabling it.

export const PRIVATE_REF_PREFIX = 'cld-private:';

export function privateDocumentStorageEnabled(): boolean {
  return process.env.KYC_PRIVATE_STORAGE === 'true';
}

export function isPrivateRef(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith(PRIVATE_REF_PREFIX);
}

function privateRef(resourceType: string, format: string | undefined, publicId: string): string {
  return `${PRIVATE_REF_PREFIX}${resourceType}:${format ?? ''}:${publicId}`;
}

/**
 * A short-lived, signed download link for a private document reference.
 * Anything that is not a private reference (an older public URL) is returned
 * unchanged.
 */
export function signedDocumentUrl(ref: string, ttlSeconds = 300): string {
  if (!isPrivateRef(ref)) return ref;
  const [resourceType, format, ...rest] = ref.slice(PRIVATE_REF_PREFIX.length).split(':');
  const publicId = rest.join(':');
  return cloudinary.utils.private_download_url(publicId, format, {
    resource_type: resourceType,
    type: 'authenticated',
    expires_at: Math.floor(Date.now() / 1000) + ttlSeconds,
    attachment: false,
  });
}

/**
 * Walk a response object and replace every private document reference with a
 * signed link. Dates, numbers and everything else pass through untouched.
 */
export function withSignedDocumentUrls<T>(value: T, depth = 0): T {
  if (isPrivateRef(value)) return signedDocumentUrl(value) as unknown as T;
  if (depth > 6 || value === null || typeof value !== 'object' || value instanceof Date) return value;
  if (Array.isArray(value)) {
    return value.map((item) => withSignedDocumentUrls(item, depth + 1)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = withSignedDocumentUrls(item, depth + 1);
  }
  return out as T;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Sanitize an image buffer and upload it to Cloudinary.
 *
 * The original filename is discarded; a UUID-based public_id is used instead.
 * All metadata is stripped during re-encoding by sanitizeImage().
 *
 * @param buffer    Raw multer buffer (image only — do NOT pass PDFs here).
 * @param folder    Cloudinary folder prefix, e.g. "quza/products".
 * @param sizeLimit One of SIZE_LIMITS.*; defaults to SIZE_LIMITS.IMAGE (8 MB).
 * @returns         The Cloudinary secure_url for the stored image.
 */
export async function uploadImageToCloudinary(
  buffer: Buffer,
  folder: string,
  sizeLimit: number = SIZE_LIMITS.IMAGE,
  options: { private?: boolean } = {},
): Promise<string> {
  // Sanitize: magic-byte check → re-encode → UUID filename
  const sanitized = await sanitizeImage(buffer, sizeLimit);

  const { secure_url, public_id, format } = await streamToCloudinary(sanitized.buffer, {
    folder,
    resource_type: 'image',
    ...(options.private ? { type: 'authenticated' } : {}),
    // Use the UUID as the public_id so the name stored in Cloudinary is never
    // derived from client input.  Strip the extension — Cloudinary appends it.
    public_id: sanitized.filename.replace(/\.[^.]+$/, ''),
    // Overwrite: false ensures a name collision (UUID re-use) doesn't silently
    // replace an existing asset.  UUIDs make this astronomically unlikely, but
    // the guard is cheap.
    overwrite: false,
  });

  return options.private ? privateRef('image', format, public_id) : secure_url;
}

/**
 * Upload a profile avatar: sanitize → re-encode → face-crop on Cloudinary.
 *
 * Returns both the delivery URL and the public_id (required for deletion).
 * The face-crop transformation (512 × 512, gravity: face) is applied by
 * Cloudinary so every client renders a circle without extra work.
 *
 * @param buffer    Raw multer buffer (image only).
 * @param folder    Cloudinary folder prefix, e.g. "quza/avatars".
 * @returns         { url, publicId }
 */
export async function uploadAvatarToCloudinary(
  buffer: Buffer,
  folder: string,
): Promise<{ url: string; publicId: string }> {
  // Avatars are capped at 5 MB — they are displayed small and larger files
  // waste CDN bandwidth.
  const sanitized = await sanitizeImage(buffer, SIZE_LIMITS.AVATAR);

  const { secure_url, public_id } = await streamToCloudinary(sanitized.buffer, {
    folder,
    resource_type: 'image',
    public_id: sanitized.filename.replace(/\.[^.]+$/, ''),
    overwrite: false,
    transformation: [
      { width: 512, height: 512, crop: 'fill', gravity: 'face' },
      { quality: 'auto', fetch_format: 'jpg' },
    ],
  });

  return { url: secure_url, publicId: public_id };
}

/**
 * Upload a non-image file (PDF, Word, JSON, CSV, …) to Cloudinary as a raw
 * resource.  The caller is responsible for validating the MIME type before
 * calling this function.
 *
 * The original filename is still discarded; a UUID public_id is generated here.
 *
 * @param buffer    Raw multer buffer.
 * @param folder    Cloudinary folder prefix.
 * @param mimetype  MIME type of the file (used only for logging; not trusted).
 * @returns         The Cloudinary secure_url.
 */
export async function uploadRawToCloudinary(
  buffer: Buffer,
  folder: string,
  mimetype: string,
  options: { private?: boolean } = {},
): Promise<string> {
  const { randomUUID } = await import('crypto');
  const resourceType = mimetype.startsWith('video/') ? 'video' : 'raw';

  const { secure_url, public_id } = await streamToCloudinary(buffer, {
    folder,
    resource_type: resourceType,
    ...(options.private ? { type: 'authenticated' } : {}),
    public_id: randomUUID(),
    overwrite: false,
  });

  // Raw files have no separate format: the public_id is the whole name.
  return options.private ? privateRef(resourceType, '', public_id) : secure_url;
}

/**
 * @deprecated Use uploadImageToCloudinary() for images or uploadRawToCloudinary()
 * for non-image files.  This shim is kept temporarily so callers that have not
 * yet been migrated continue to compile; it will be removed once all callers
 * are updated.
 */
export async function uploadToCloudinary(
  buffer: Buffer,
  folder: string,
  mimetype: string,
): Promise<string> {
  if (mimetype.startsWith('image/')) {
    return uploadImageToCloudinary(buffer, folder);
  }
  return uploadRawToCloudinary(buffer, folder, mimetype);
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Extract the public_id from a Cloudinary delivery URL, or null. */
export function cloudinaryPublicId(url: string): string | null {
  const m = url.match(
    /res\.cloudinary\.com\/[^/]+\/(?:image|video|raw)\/upload\/(?:[^/]*,[^/]*\/)*(?:v\d+\/)?(.+?)\.[a-z0-9]+$/i,
  );
  return m ? decodeURIComponent(m[1]) : null;
}

/** Best-effort delete — a failure only leaves an orphaned asset. */
export async function destroyCloudinaryImage(publicId: string): Promise<void> {
  try {
    await cloudinary.uploader.destroy(publicId, { resource_type: 'image' });
  } catch {
    /* ignore */
  }
}
