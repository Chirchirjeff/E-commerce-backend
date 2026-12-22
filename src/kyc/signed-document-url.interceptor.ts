import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, map } from 'rxjs';
import { withSignedDocumentUrls } from '../lib/cloudinary';

/**
 * Identity documents kept in private storage are saved in the database as a
 * reference, not a URL (see lib/cloudinary.ts). Every route on the KYC
 * controllers already checks that the caller is the seller concerned or an
 * administrator; this interceptor then swaps each reference in the response
 * for a signed download link that expires after five minutes.
 *
 * Older records that still hold a public URL pass through unchanged.
 */
@Injectable()
export class SignedDocumentUrlInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(map((body) => withSignedDocumentUrls(body)));
  }
}
