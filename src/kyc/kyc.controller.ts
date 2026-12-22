// src/kyc/kyc.controller.ts
import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
  Req,
  UploadedFiles,
  UseInterceptors,
  BadRequestException,
  ForbiddenException,
  Query,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { KycService } from './kyc.service';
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

import { CreateKycDto } from './dto/create-kyc.dto';
import { UpdateKycDto } from './dto/update-kyc.dto';
import { ReviewKycDto } from './dto/review-kyc.dto';
// Import from the correct locations
import { JwtAuthGuard } from '../auth/jwt-auth.guard'; // Your existing guard
import { RolesGuard } from '../auth//guards/roles.guard'; // Your existing guard
import { Roles } from '../auth/decorators/roles.decorator';

@Controller('kyc')
// Stored document references are turned into short-lived signed links on the way out.
@UseInterceptors(SignedDocumentUrlInterceptor)
export class KycController {
  constructor(private readonly kycService: KycService) {}

  /**
   * Submit KYC
   *
   * Security layers:
   *  • multer: KYC_ALLOWED_MIME allowlist (image + PDF) + 8 MB cap per file.
   *  • Images → uploadImageToCloudinary: magic-byte check → sharp re-encode → UUID.
   *  • PDFs   → uploadRawToCloudinary: passed through as-is (images cannot spoof PDF).
   */
  @Post('submit')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    FilesInterceptor('files', 2, {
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
    }),
  )
  async submitKYC(
    @Req() req: any,
    @Body() createKycDto: CreateKycDto,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    const userId = req.user.id;

    if (!files || files.length < 2) {
      throw new BadRequestException(
        'Please upload both Government ID and Business License',
      );
    }

    // Route each file through the appropriate upload path.
    const uploadFile = (file: Express.Multer.File): Promise<string> =>
      // Identity documents go to private storage when it is switched on.
      ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)
        ? uploadImageToCloudinary(file.buffer, KYC_FOLDER, SIZE_LIMITS.KYC_IMAGE, { private: privateDocumentStorageEnabled() })
        : uploadRawToCloudinary(file.buffer, KYC_FOLDER, file.mimetype, { private: privateDocumentStorageEnabled() });

    const [idFileUrl, businessLicenseUrl] = await Promise.all([
      uploadFile(files[0]),
      uploadFile(files[1]),
    ]);

    return this.kycService.submitKYC(
      userId,
      createKycDto,
      idFileUrl,
      businessLicenseUrl,
    );
  }

  /**
   * Get my KYC status
   */
  @Get('me')
  @UseGuards(JwtAuthGuard)
  async getMyKYC(@Req() req: any) {
    const userId = req.user.id;
    return this.kycService.getKYCStatus(userId);
  }

  /**
   * Get KYC by ID - Admin only
   */
  @Get(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async getKYCById(@Param('id') id: string) {
    return this.kycService.getKYCById(id);
  }

  /**
   * Get KYC by user ID - Admin only
   */
  @Get('user/:userId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async getKYCByUserId(@Param('userId') userId: string) {
    return this.kycService.getKYCByUserId(userId);
  }

  /**
   * Update KYC - Admin only
   */
  @Put(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async updateKYC(
    @Param('id') id: string,
    @Body() updateKycDto: UpdateKycDto,
  ) {
    return this.kycService.updateKYC(id, updateKycDto);
  }

  /**
   * Approve KYC - Admin only
   */
  @Post(':id/approve')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async approveKYC(
    @Param('id') id: string,
    @Req() req: any,
    @Body() reviewKycDto: ReviewKycDto,
  ) {
    const adminId = req.user.id;
    return this.kycService.approveKYC(id, adminId, reviewKycDto.comment);
  }

  /**
   * Reject KYC - Admin only
   */
  @Post(':id/reject')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async rejectKYC(
    @Param('id') id: string,
    @Req() req: any,
    @Body() reviewKycDto: ReviewKycDto,
  ) {
    const adminId = req.user.id;
    if (!reviewKycDto.reason) {
      throw new BadRequestException('Reason is required for rejection');
    }
    return this.kycService.rejectKYC(id, adminId, reviewKycDto.reason);
  }

  /**
   * Get all pending KYC - Admin only
   */
  @Get('admin/pending')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async getPendingKYC() {
    return this.kycService.getPendingKYC();
  }

  /**
   * Get all KYC with filters - Admin only
   */
  @Get('admin/all')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async getAllKYC(
    @Query('status') status?: string,
    @Query('from') fromDate?: string,
    @Query('to') toDate?: string,
  ) {
    return this.kycService.getAllKYC({
      status: status as any,
      fromDate: fromDate ? new Date(fromDate) : undefined,
      toDate: toDate ? new Date(toDate) : undefined,
    });
  }

  /**
   * Get KYC statistics - Admin only
   */
  @Get('admin/stats')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async getKYCStats() {
    return this.kycService.getKYCStats();
  }

  /**
   * Delete KYC - Admin only
   */
  @Delete(':id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('ADMIN')
  async deleteKYC(@Param('id') id: string) {
    return this.kycService.deleteKYC(id);
  }
}