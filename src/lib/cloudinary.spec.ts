jest.mock('file-type', () => ({ fileTypeFromBuffer: jest.fn() }));

import { isPrivateRef, signedDocumentUrl, withSignedDocumentUrls } from './cloudinary';
import { v2 as cloudinary } from 'cloudinary';

describe('private document references', () => {
  beforeAll(() => {
    cloudinary.config({ cloud_name: 'demo', api_key: 'key', api_secret: 'secret' });
  });

  const ref = 'cld-private:image:jpg:quza/kyc/1b2c';

  it('recognises a private reference and leaves ordinary URLs alone', () => {
    expect(isPrivateRef(ref)).toBe(true);
    expect(isPrivateRef('https://res.cloudinary.com/demo/image/upload/a.jpg')).toBe(false);
    expect(signedDocumentUrl('https://res.cloudinary.com/demo/image/upload/a.jpg')).toBe(
      'https://res.cloudinary.com/demo/image/upload/a.jpg',
    );
  });

  it('turns a reference into a signed link that expires', () => {
    const url = new URL(signedDocumentUrl(ref, 300));
    expect(url.searchParams.get('public_id')).toBe('quza/kyc/1b2c');
    expect(url.searchParams.get('type')).toBe('authenticated');
    expect(url.searchParams.get('signature')).toBeTruthy();
    const expires = Number(url.searchParams.get('expires_at'));
    expect(expires).toBeGreaterThan(Date.now() / 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() / 1000 + 301);
  });

  it('signs references anywhere in a response and keeps other values intact', () => {
    const when = new Date();
    const out = withSignedDocumentUrls({
      id: 'kyc-1',
      idFile: ref,
      businessLicense: 'https://res.cloudinary.com/demo/raw/upload/old.pdf',
      submittedAt: when,
      reviews: [{ note: 'ok', doc: ref }],
    });
    expect(out.idFile).toMatch(/^https:\/\//);
    expect(out.idFile).not.toContain('cld-private');
    expect(out.businessLicense).toBe('https://res.cloudinary.com/demo/raw/upload/old.pdf');
    expect(out.submittedAt).toBe(when);
    expect(out.reviews[0].doc).toMatch(/^https:\/\//);
  });
});
