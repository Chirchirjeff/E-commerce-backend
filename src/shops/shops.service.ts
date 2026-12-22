import { Injectable, NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { CreateShopDto } from './dto/create-shop.dto';
import { UpdateShopDto } from './dto/update-shop.dto';

/** The signed-in caller as set on the request by JwtAuthGuard (null for guests). */
type Caller = { id?: string; isAdmin?: boolean } | null | undefined;

/**
 * What anyone may see about a shop. Deliberately excludes the owner's name and
 * login email, the contact email and phone, and the verification notes.
 */
const PUBLIC_SHOP_SELECT = {
  id: true,
  name: true,
  businessDescription: true,
  businessLogo: true,
  coverPhoto: true,
  slug: true,
  verificationStatus: true,
  createdAt: true,
  _count: { select: { products: true, reviews: true } },
} as const;

/** The only fields a seller (or an admin) may change through the shop endpoints. */
const EDITABLE_SHOP_FIELDS = [
  'name',
  'businessDescription',
  'businessLogo',
  'coverPhoto',
  'contactEmail',
  'contactPhone',
] as const;

@Injectable()
export class ShopsService {
  constructor(private prisma: PrismaService) {}

  // Get the Prisma client instance
  private get client() {
    return this.prisma.client;
  }

  /**
   * Throws unless the caller owns the shop or is an administrator.
   * Used by every endpoint that reads private figures or changes a shop.
   */
  async assertCanManage(shopId: string, user: Caller) {
    const shop = await this.client.shop.findUnique({
      where: { id: shopId },
      select: { ownerId: true },
    });
    if (!shop) throw new NotFoundException(`Shop with ID ${shopId} not found`);
    if (!user?.id || (!user.isAdmin && shop.ownerId !== user.id)) {
      throw new ForbiddenException('You can only manage your own shop');
    }
  }

  async create(createShopDto: CreateShopDto, userId: string) {
    // Generate slug from name
    const slug = createShopDto.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

    return this.client.shop.create({
      data: {
        // Only the profile fields: never ownerId or verificationStatus.
        name: createShopDto.name,
        businessDescription: createShopDto.businessDescription,
        businessLogo: createShopDto.businessLogo,
        coverPhoto: createShopDto.coverPhoto,
        slug,
        ownerId: userId,
      },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });
  }

  async findAll(limit: number = 10, page: number = 1, user?: Caller) {
    // Guard against NaN and unbounded page sizes from the query string.
    limit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 100) : 10;
    page = Number.isFinite(page) ? Math.max(Math.trunc(page), 1) : 1;
    const skip = (page - 1) * limit;
    const isAdmin = !!user?.isAdmin;

    // Administrators get the full record; the public gets the profile only.
    const [shops, total] = await Promise.all([
      isAdmin
        ? this.client.shop.findMany({
            take: limit,
            skip,
            include: {
              _count: {
                select: { orders: true, products: true, reviews: true },
              },
              owner: { select: { id: true, name: true, email: true } },
            },
            orderBy: { createdAt: 'desc' },
          })
        : this.client.shop.findMany({
            take: limit,
            skip,
            select: PUBLIC_SHOP_SELECT,
            orderBy: { createdAt: 'desc' },
          }),
      this.client.shop.count(),
    ]);

    return {
      data: shops,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getTopVendors(limit: number = 8) {
    const vendors = await this.client.shop.findMany({
      take: limit,
      orderBy: {
        orders: {
          _count: 'desc',
        },
      },
      include: {
        _count: {
          select: { orders: true, products: true },
        },
      },
    });

    // Get revenue per vendor
    const vendorRevenue = await Promise.all(
      vendors.map(async (vendor) => {
        const revenue = await this.client.order.aggregate({
          where: { shopId: vendor.id, status: { not: 'cancelled' } },
          _sum: { total: true },
        });

        // Get average rating
        const rating = await this.client.review.aggregate({
          where: { shopId: vendor.id, status: 'approved' },
          _avg: { rating: true },
        });

        return {
          name: vendor.name,
          revenue: revenue._sum.total || 0,
          orders: vendor._count.orders,
          rating: Number(rating._avg.rating?.toFixed(1)) || 0,
        };
      })
    );

    return vendorRevenue.sort((a, b) => b.revenue - a.revenue);
  }

  async getShopStats(shopId: string) {
    const [orders, revenue, products, rating, customers, orderStatusStats] = await Promise.all([
      this.client.order.count({ where: { shopId } }),
      this.client.order.aggregate({
        where: { shopId, status: { not: 'cancelled' } },
        _sum: { total: true },
      }),
      this.client.product.count({ where: { shopId } }),
      this.client.review.aggregate({
        where: { shopId, status: 'approved' },
        _avg: { rating: true },
      }),
      // Count unique customers (buyers) who ordered from this shop
      this.client.order.findMany({
        where: { shopId },
        distinct: ['buyerId'],
        select: { buyerId: true },
      }),
      // Order status distribution
      this.client.order.groupBy({
        by: ['status'],
        where: { shopId },
        _count: true,
      }),
    ]);

    return {
      totalOrders: orders,
      totalRevenue: revenue._sum.total || 0,
      totalProducts: products,
      averageRating: Number(rating._avg.rating?.toFixed(1)) || 0,
      totalCustomers: customers.length,
      orderStatusDistribution: orderStatusStats.map((stat) => ({
        name: stat.status,
        value: stat._count,
      })),
    };
  }

  async findMine(userId: string) {
    return this.client.shop.findMany({
      where: { ownerId: userId },
      include: {
        _count: {
          select: { orders: true, products: true },
        },
      },
    });
  }

  async findBySlug(slug: string) {
    const shop = await this.client.shop.findUnique({
      where: { slug },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        _count: {
          select: { orders: true, products: true, reviews: true },
        },
      },
    });

    if (!shop) {
      throw new NotFoundException(`Shop with slug ${slug} not found`);
    }

    return shop;
  }

  async findOne(id: string, user?: Caller) {
    // A signed-in buyer or another seller sees the public profile only.
    if (user !== undefined) {
      const ownerRow = await this.client.shop.findUnique({
        where: { id },
        select: { ownerId: true },
      });
      if (!ownerRow) throw new NotFoundException(`Shop with ID ${id} not found`);
      if (!user?.isAdmin && ownerRow.ownerId !== user?.id) {
        return this.client.shop.findUnique({ where: { id }, select: PUBLIC_SHOP_SELECT });
      }
    }

    const shop = await this.client.shop.findUnique({
      where: { id },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        _count: {
          select: { orders: true, products: true, reviews: true },
        },
      },
    });

    if (!shop) {
      throw new NotFoundException(`Shop with ID ${id} not found`);
    }

    return shop;
  }

  /**
   * Return marketplace categories that this shop actually has products in.
   * Uses a single grouped DB query instead of fetching all products client-side.
   */
  async getShopCategories(shopId: string) {
    // Verify shop exists
    const shop = await this.client.shop.findUnique({
      where: { id: shopId },
      select: { id: true },
    });

    if (!shop) {
      throw new NotFoundException(`Shop with ID ${shopId} not found`);
    }

    // Group products by marketplaceCategoryId to find which categories are used
    const grouped = await this.client.product.groupBy({
      by: ['marketplaceCategoryId'],
      where: { shopId },
    });

    const categoryIds = grouped.map((g) => g.marketplaceCategoryId);

    if (categoryIds.length === 0) {
      return [];
    }

    // Fetch the full category records in one query
    return this.client.marketplaceCategory.findMany({
      where: {
        id: { in: categoryIds },
        isActive: true,
      },
      orderBy: [{ level: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    });
  }

  async update(id: string, updateShopDto: UpdateShopDto, user: Caller) {
    await this.assertCanManage(id, user);

    // Apply only known profile fields. The request body is not trusted:
    // without this, a caller could set ownerId or verificationStatus.
    const data: Record<string, string> = {};
    for (const field of EDITABLE_SHOP_FIELDS) {
      const value = (updateShopDto as Record<string, unknown>)?.[field];
      if (typeof value === 'string') data[field] = value;
    }
    if (data.name !== undefined && data.name.trim().length < 3) {
      throw new BadRequestException('Shop name must be at least 3 characters');
    }

    // If name is being updated, regenerate slug
    let slug: string | undefined;
    if (data.name) {
      slug = data.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    }

    return this.client.shop.update({
      where: { id },
      data: {
        ...data,
        ...(slug && { slug }),
      },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });
  }
}