/**
 * SellerController — thin alias layer under /seller for the seller-onboarding
 * frontend. Maps /seller/kyc-status and /seller/kyc-submit to the existing
 * KycService methods so we don't duplicate business logic.
 *
 * Files are held in memory by multer and uploaded to Cloudinary immediately —
 * no disk writes, works correctly on ephemeral Render instances.
 */
import {
  Controller,
  Get,
  Post,
  Req,
  Body,
  UploadedFiles,
  UseInterceptors,
  BadRequestException,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { KycService } from './kyc.service';
import { CreateKycDto } from './dto/create-kyc.dto';
import {
  uploadImageToCloudinary,
  uploadRawToCloudinary,
  privateDocumentStorageEnabled,
} from '../lib/cloudinary';
import { SignedDocumentUrlInterceptor } from './signed-document-url.interceptor';
import { ALLOWED_IMAGE_MIME_TYPES, SIZE_LIMITS } from '../lib/image-sanitizer';

const KYC_FOLDER = process.env.CLOUDINARY_FOLDER
  ? `${process.env.CLOUDINARY_FOLDER}/kyc`
  : 'quza/kyc';

/** MIME types accepted for KYC document slots. */
const KYC_ALLOWED_MIME = new Set([
  ...ALLOWED_IMAGE_MIME_TYPES,
  'application/pdf',
]);

@Controller('seller')
// Stored document references are turned into short-lived signed links on the way out.
@UseInterceptors(SignedDocumentUrlInterceptor)
export class SellerController {
  constructor(private readonly kycService: KycService) {}

  /**
   * GET /seller/kyc-status
   * Returns the current user's KYC status.
   */
  @Get('kyc-status')
  async getKycStatus(@Req() req: any) {
    return this.kycService.getKYCStatus(req.user.id);
  }

  /**
   * POST /seller/kyc-submit
   * Submits KYC documents for the current user.
   * The frontend sends files as separate fields: `idFile` and `businessLicense`.
   *
   * Security layers:
   *  • multer: KYC_ALLOWED_MIME allowlist + 8 MB cap per file.
   *  • Images → uploadImageToCloudinary: magic-byte check → sharp re-encode → UUID.
   *  • PDFs   → uploadRawToCloudinary: bypasses image sanitizer (PDF is not an image).
   */
  @Post('kyc-submit')
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'idFile', maxCount: 1 },
        { name: 'businessLicense', maxCount: 1 },
      ],
      {
        storage: memoryStorage(),
        limits: { fileSize: SIZE_LIMITS.KYC_IMAGE },
        fileFilter: (_req, file, cb) => {
          if (!KYC_ALLOWED_MIME.has(file.mimetype)) {
            return cb(
              new BadRequestException('Only JPG, PNG, WebP, HEIC or PDF files are accepted.') as any,
              false,
            );
          }
          cb(null, true);
        },
      },
    ),
  )
  async submitKyc(
    @Req() req: any,
    @Body() createKycDto: CreateKycDto,
    @UploadedFiles()
    files: { idFile?: Express.Multer.File[]; businessLicense?: Express.Multer.File[] },
  ) {
    const idFileArr = files?.idFile;
    const licenseArr = files?.businessLicense;

    if (!idFileArr?.length || !licenseArr?.length) {
      throw new BadRequestException(
        'Please upload both Government ID and Business License',
      );
    }

    const idFile = idFileArr[0];
    const licenseFile = licenseArr[0];

    // Route each file through the appropriate upload path.
    const uploadFile = (file: Express.Multer.File): Promise<string> =>
      // Identity documents go to private storage when it is switched on.
      ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)
        ? uploadImageToCloudinary(file.buffer, KYC_FOLDER, SIZE_LIMITS.KYC_IMAGE, { private: privateDocumentStorageEnabled() })
        : uploadRawToCloudinary(file.buffer, KYC_FOLDER, file.mimetype, { private: privateDocumentStorageEnabled() });

    const [idFileUrl, businessLicenseUrl] = await Promise.all([
      uploadFile(idFile),
      uploadFile(licenseFile),
    ]);

    return this.kycService.submitKYC(
      req.user.id,
      createKycDto,
      idFileUrl,
      businessLicenseUrl,
    );
  }
}
