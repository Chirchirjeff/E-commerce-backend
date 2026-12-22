import { jwtSecret } from './jwt-secret';

describe('jwtSecret', () => {
  const original = process.env.JWT_SECRET;
  afterEach(() => {
    process.env.JWT_SECRET = original;
  });

  it('refuses to run without a secret', () => {
    delete process.env.JWT_SECRET;
    expect(() => jwtSecret()).toThrow(/JWT_SECRET/);
  });

  it.each(['your-secret-key', 'your-jwt-secret-here', '   '])('refuses the placeholder %p', (value) => {
    process.env.JWT_SECRET = value;
    expect(() => jwtSecret()).toThrow(/JWT_SECRET/);
  });

  it('returns a real secret unchanged', () => {
    process.env.JWT_SECRET = 'k'.repeat(64);
    expect(jwtSecret()).toBe('k'.repeat(64));
  });
});
