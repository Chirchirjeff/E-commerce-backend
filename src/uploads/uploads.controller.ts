import {
  Controller,
  Post,
  UploadedFiles,
  UseInterceptors,
  BadRequestException,
  UseGuards,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { uploadImageToCloudinary } from '../lib/cloudinary';
import { ALLOWED_IMAGE_MIME_TYPES, SIZE_LIMITS } from '../lib/image-sanitizer';

// Maximum images per request — prevents bulk-upload abuse.
const MAX_FILES = 10;

@Controller('uploads')
export class UploadsController {
  /**
   * POST /uploads  (multipart/form-data, field "files")
   *
   * General-purpose image upload endpoint used by the seller and admin
   * frontends for product images and shop branding assets.
   *
   * Security layers:
   *  • Requires a valid JWT — previously this endpoint had @SkipGuard().
   *    Unauthenticated callers can no longer push files to Cloudinary.
   *  • multer interceptor: MIME allowlist (image-only) + 8 MB hard cap per file.
   *  • uploadImageToCloudinary: magic-byte check → sharp re-encode → UUID rename.
   */
  @UseGuards(JwtAuthGuard)
  @Post()
  @UseInterceptors(
    FilesInterceptor('files', MAX_FILES, {
      storage: memoryStorage(),
      fileFilter: (_req, file, cb) => {
        // Tightened allowlist: images only, no video, no arbitrary binary.
        // We rely on ALLOWED_IMAGE_MIME_TYPES so the list is defined once.
        if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
          return cb(
            new BadRequestException(
              'Only JPG, PNG, WebP and HEIC images are accepted.',
            ) as any,
            false,
          );
        }
        cb(null, true);
      },
      limits: {
        // 8 MB per file — aligns with Shopify, WooCommerce, and Amazon.
        fileSize: SIZE_LIMITS.IMAGE,
      },
    }),
  )
  async upload(@UploadedFiles() files: Express.Multer.File[]) {
    if (!files || files.length === 0) {
      throw new BadRequestException('No files uploaded.');
    }

    const folder = process.env.CLOUDINARY_FOLDER ?? 'quza';

    // sanitizeImage() runs inside uploadImageToCloudinary for every file:
    // magic-byte check → sharp re-encode (strips metadata) → UUID filename.
    const urls = await Promise.all(
      files.map((file) =>
        uploadImageToCloudinary(file.buffer, folder, SIZE_LIMITS.IMAGE),
      ),
    );

    return { files: urls };
  }
}
