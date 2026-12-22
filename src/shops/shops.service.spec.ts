import { ShopsService } from './shops.service';

describe('ShopsService access rules', () => {
  let db: Record<string, any>;
  let service: ShopsService;

  const owner = { id: 'owner-1', isAdmin: false };
  const stranger = { id: 'other-user', isAdmin: false };
  const admin = { id: 'admin-1', isAdmin: true };

  beforeEach(() => {
    db = {
      shop: {
        findUnique: jest.fn().mockResolvedValue({ ownerId: 'owner-1' }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    service = new ShopsService({ client: db } as any);
  });

  it('refuses a shop update from a user who does not own it', async () => {
    await expect(service.update('shop-1', { name: 'Hijacked' } as any, stranger)).rejects.toMatchObject({ status: 403 });
    expect(db.shop.update).not.toHaveBeenCalled();
  });

  it('lets the owner and an administrator update the shop', async () => {
    await service.update('shop-1', { businessDescription: 'New' } as any, owner);
    await service.update('shop-1', { businessDescription: 'New' } as any, admin);
    expect(db.shop.update).toHaveBeenCalledTimes(2);
  });

  it('applies only profile fields, never ownership or verification status', async () => {
    await service.update(
      'shop-1',
      { name: 'My Shop', ownerId: 'other-user', verificationStatus: 'ACTIVE', verifiedBy: 'me' } as any,
      owner,
    );
    expect(db.shop.update.mock.calls[0][0].data).toEqual({ name: 'My Shop', slug: 'my-shop' });
  });

  it('gives the public a shop list without owner or contact details', async () => {
    await service.findAll(10, 1, null);
    const query = db.shop.findMany.mock.calls[0][0];
    expect(query.include).toBeUndefined();
    expect(Object.keys(query.select)).not.toEqual(
      expect.arrayContaining(['owner', 'ownerId', 'contactEmail', 'contactPhone', 'rejectionReason']),
    );
  });

  it('gives an administrator the full shop list', async () => {
    await service.findAll(10, 1, admin);
    expect(db.shop.findMany.mock.calls[0][0].include.owner).toBeDefined();
  });

  it('caps the page size', async () => {
    await service.findAll(100000, 1, null);
    expect(db.shop.findMany.mock.calls[0][0].take).toBe(100);
  });

  it('shows another signed-in user only the public profile of a shop', async () => {
    await service.findOne('shop-1', stranger);
    expect(db.shop.findUnique).toHaveBeenLastCalledWith(
      expect.objectContaining({ select: expect.not.objectContaining({ owner: expect.anything() }) }),
    );
  });

  it('keeps sales figures to the owner and administrators', async () => {
    await expect(service.assertCanManage('shop-1', stranger)).rejects.toMatchObject({ status: 403 });
    await expect(service.assertCanManage('shop-1', owner)).resolves.toBeUndefined();
    await expect(service.assertCanManage('shop-1', admin)).resolves.toBeUndefined();
  });
});
