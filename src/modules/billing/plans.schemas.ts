import { z } from 'zod';
import { exactObject } from '../../lib/exactObject.js';
import { entitlementsDoc } from './catalog.js';

/** Module 22 (plans/22-monetisation-recording.md): plans, coupons, orders. Money in paise. */
export const BILLING_PERIODS = ['monthly', 'yearly', 'one_time'] as const;
export const AUDIENCES = ['client', 'advocate'] as const;
export const ORDER_STATUSES = [
  'created',
  'paid',
  'granted',
  'failed',
  'refunded',
  'expired',
] as const;

const paise = z.number().int().min(0).max(100_000_000); // up to ₹10 lakh
const idParam = z.object({ id: z.string().uuid() }).strict();
export const planParams = idParam;
export const couponParams = idParam;
export const orderParams = idParam;

const name = z.string().trim().min(1).max(80);
const description = z.string().trim().max(1000).nullable();
/** Checked against the plan's audience in the service (catalog.ts). */
const entitlementsInput = z.record(z.unknown());

export const createPlanBody = exactObject({
  name,
  description: description.optional(),
  pricePaise: paise.refine((v) => v > 0, { message: 'A paid plan needs a price above 0.' }),
  billingPeriod: z.enum(BILLING_PERIODS),
  audience: z.enum(AUDIENCES),
  entitlements: entitlementsInput.default({}),
  isActive: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});
export type CreatePlanBody = z.infer<typeof createPlanBody>;

export const updatePlanBody = exactObject(
  {
    name: name.optional(),
    description: description.optional(),
    pricePaise: paise.optional(),
    billingPeriod: z.enum(BILLING_PERIODS).optional(),
    entitlements: entitlementsInput.optional(),
    isActive: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  },
  { atLeastOne: true },
);
export type UpdatePlanBody = z.infer<typeof updatePlanBody>;

export const reorderPlansBody = exactObject({
  ids: z.array(z.string().uuid()).min(1).max(100),
});
export type ReorderPlansBody = z.infer<typeof reorderPlansBody>;

export const adminPlansQuery = z
  .object({
    audience: z.enum(AUDIENCES).optional(),
    includeArchived: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
  })
  .strict();
export type AdminPlansQuery = z.infer<typeof adminPlansQuery>;

const time = z.string().datetime();

export const planSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable(),
  pricePaise: z.string().describe('Paise, as a string (bigint).'),
  currency: z.literal('INR'),
  billingPeriod: z.enum(BILLING_PERIODS),
  audience: z.enum(AUDIENCES),
  entitlements: entitlementsDoc,
  isFree: z.boolean().describe('The FREE plan: everyone without a paid plan uses it.'),
  sortOrder: z.number().int(),
});
export type Plan = z.infer<typeof planSchema>;

export const adminPlanSchema = planSchema.extend({
  isActive: z.boolean(),
  archivedAt: time.nullable(),
  activeSubscribers: z.number().int(),
  createdAt: time,
  updatedAt: time,
});
export type AdminPlan = z.infer<typeof adminPlanSchema>;

export const featureUsage = z.object({
  feature: z.string(),
  label: z.string(),
  limit: z.number().int().nullable().describe('null = unlimited.'),
  used: z.number().int().describe('storageMb: MB used.'),
  resetsAt: time.nullable().describe('Monthly limits: the 1st of next month (UTC).'),
});

export const mySubscriptionSchema = z.object({
  plan: planSchema.nullable(),
  subscription: z
    .object({
      id: z.string().uuid(),
      startsAt: time,
      validUntil: time.nullable().describe('null = one-time plan, no end.'),
      pricePaise: z.string().describe('The plan price when bought.'),
      paidPaise: z.string(),
    })
    .nullable()
    .describe('null = on the FREE plan.'),
  usage: z.array(featureUsage),
});

// --- Coupons --------------------------------------------------------------------------------------

const code = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{3,32}$/, 'Use 3–32 letters, digits, - or _.');

const couponFields = {
  code,
  kind: z.enum(['percent', 'fixed']),
  value: z.number().int().min(1).max(100_000_000).describe('percent: 1–100; fixed: paise.'),
  maxDiscountPaise: paise.min(1).nullable().optional(),
  validFrom: time.nullable().optional(),
  validTo: time.nullable().optional(),
  totalLimit: z.number().int().min(1).max(1_000_000).nullable().optional(),
  perUserLimit: z.number().int().min(1).max(1000).nullable().optional(),
  planIds: z.array(z.string().uuid()).min(1).max(100).nullable().optional(),
  isActive: z.boolean().optional(),
  assignedToUserId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe('The advocate this coupon is given to; null = nobody.'),
};

const couponRules = (
  v: { kind?: string; value?: number; validFrom?: string | null; validTo?: string | null },
  ctx: z.RefinementCtx,
) => {
  if (v.kind === 'percent' && v.value !== undefined && v.value > 100) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'A percent coupon is 1–100.' });
  }
  if (v.validFrom && v.validTo && Date.parse(v.validFrom) >= Date.parse(v.validTo)) {
    ctx.addIssue({ code: 'custom', path: ['validTo'], message: 'Must be after validFrom.' });
  }
};

export const createCouponBody = exactObject(couponFields).superRefine(couponRules);
export type CreateCouponBody = z.infer<typeof createCouponBody>;

export const updateCouponBody = exactObject(
  {
    value: couponFields.value.optional(),
    maxDiscountPaise: couponFields.maxDiscountPaise,
    validFrom: couponFields.validFrom,
    validTo: couponFields.validTo,
    totalLimit: couponFields.totalLimit,
    perUserLimit: couponFields.perUserLimit,
    planIds: couponFields.planIds,
    isActive: couponFields.isActive,
    assignedToUserId: couponFields.assignedToUserId,
  },
  { atLeastOne: true },
).superRefine(couponRules);
export type UpdateCouponBody = z.infer<typeof updateCouponBody>;

export const couponSchema = z.object({
  id: z.string().uuid(),
  code: z.string(),
  kind: z.enum(['percent', 'fixed']),
  value: z.number().int(),
  maxDiscountPaise: z.string().nullable(),
  validFrom: time.nullable(),
  validTo: time.nullable(),
  totalLimit: z.number().int().nullable(),
  perUserLimit: z.number().int().nullable(),
  planIds: z.array(z.string().uuid()).nullable().describe('null = all plans.'),
  isActive: z.boolean(),
  usedCount: z.number().int().describe('Successful uses (paid, or granted by a 100% coupon).'),
  remainingUses: z.number().int().nullable().describe('totalLimit − usedCount; null = unlimited.'),
  totalDiscountGivenPaise: z.string(),
  lastUsedAt: time.nullable(),
  assignedTo: z
    .object({ id: z.string().uuid(), name: z.string(), enrolmentNo: z.string().nullable() })
    .nullable(),
  createdAt: time,
  updatedAt: time,
});
export type Coupon = z.infer<typeof couponSchema>;

const boolQuery = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true')
  .optional();

export const adminCouponsQuery = z
  .object({
    assignedTo: z.string().uuid().optional(),
    assigned: boolQuery,
    active: boolQuery,
    q: z.string().trim().min(1).max(32).optional().describe('Part of the code, case ignored.'),
    sort: z.enum(['newest', 'most_used']).default('newest'),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type AdminCouponsQuery = z.infer<typeof adminCouponsQuery>;

export const adminRedemptionsQuery = z
  .object({
    assignedTo: z.string().uuid().optional().describe('All coupons given to this advocate.'),
    couponId: z.string().uuid().optional(),
    from: time.optional().describe('usedAt ≥ from'),
    to: time.optional().describe('usedAt < to'),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type AdminRedemptionsQuery = z.infer<typeof adminRedemptionsQuery>;
export const couponRedemptionsQuery = adminRedemptionsQuery.omit({
  assignedTo: true,
  couponId: true,
});
export type CouponRedemptionsQuery = z.infer<typeof couponRedemptionsQuery>;

export const redemptionSchema = z.object({
  id: z.string().uuid(),
  couponId: z.string().uuid(),
  couponCode: z.string(),
  user: z.object({
    id: z.string().uuid(),
    name: z.string(),
    role: z.enum(['client', 'advocate']),
    phone: z.string().nullable().describe('Masked: ******1234'),
    email: z.string().nullable().describe('Masked: a***@example.com'),
  }),
  plan: z.object({ id: z.string().uuid(), name: z.string() }),
  orderId: z.string().uuid(),
  originalPaise: z.string(),
  discountPaise: z.string(),
  finalPaise: z.string(),
  paymentStatus: z.enum(['granted', 'refunded', 'paid']).describe('refunded = still counted.'),
  usedAt: time,
});
export type Redemption = z.infer<typeof redemptionSchema>;
export const redemptionSummarySchema = z.object({
  couponsGiven: z.number().int(),
  totalRedemptions: z.number().int(),
  uniqueUsers: z.number().int(),
  totalDiscountGivenPaise: z.string(),
});

export const couponCheckBody = exactObject({ code: z.string().trim().min(1).max(32) });
export type CouponCheckBody = z.infer<typeof couponCheckBody>;

export const quoteSchema = z.object({
  planId: z.string().uuid(),
  couponCode: z.string().nullable(),
  originalPaise: z.string(),
  discountPaise: z.string(),
  finalPaise: z.string(),
  currency: z.literal('INR'),
});
export type Quote = z.infer<typeof quoteSchema>;

// --- Orders ---------------------------------------------------------------------------------------

export const createOrderBody = exactObject({
  planId: z.string().uuid(),
  couponCode: z.string().trim().min(1).max(32).optional(),
});
export type CreateOrderBody = z.infer<typeof createOrderBody>;

export const orderSchema = z.object({
  id: z.string().uuid(),
  planId: z.string().uuid(),
  planName: z.string(),
  status: z.enum(ORDER_STATUSES),
  pricePaise: z.string(),
  discountPaise: z.string(),
  amountPaise: z.string(),
  currency: z.literal('INR'),
  couponCode: z.string().nullable(),
  provider: z.enum(['none', 'razorpay']),
  expiresAt: time,
  paidAt: time.nullable(),
  grantedAt: time.nullable(),
  refundedAt: time.nullable(),
  createdAt: time,
});
export type Order = z.infer<typeof orderSchema>;

export const checkoutSchema = z.object({
  provider: z.literal('razorpay'),
  keyId: z.string().describe('Razorpay key id (public). Pass to Razorpay Checkout as `key`.'),
  orderId: z.string().describe('Razorpay order id. Pass as `order_id`.'),
  amountPaise: z.string(),
  currency: z.literal('INR'),
  name: z.string(),
  description: z.string(),
});

export const createOrderResult = z.object({
  order: orderSchema,
  checkout: checkoutSchema
    .nullable()
    .describe('null when nothing is to be paid (100% coupon: already granted).'),
});

export const verifyBody = exactObject({
  razorpayOrderId: z.string().min(1).max(100),
  razorpayPaymentId: z.string().min(1).max(100),
  razorpaySignature: z.string().regex(/^[0-9a-f]{64}$/, 'Must be the 64-character signature.'),
});
export type VerifyBody = z.infer<typeof verifyBody>;

export const PAYMENT_PROVIDERS = ['razorpay', 'coupon-100'] as const;
export const adminPaymentsQuery = z
  .object({
    status: z.enum(ORDER_STATUSES).optional(),
    userId: z.string().uuid().optional(),
    from: time.optional().describe('createdAt ≥ from (UTC ISO; show IST in the panel)'),
    to: time.optional().describe('createdAt < to (UTC ISO)'),
    planId: z.string().uuid().optional(),
    couponId: z.string().uuid().optional(),
    couponCode: z.string().trim().min(1).max(32).optional().describe('Exact code, any case.'),
    q: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe('Buyer name or email (part), or phone digits.'),
    audience: z.enum(['client', 'advocate']).optional().describe('Buyer role.'),
    provider: z
      .enum(PAYMENT_PROVIDERS)
      .optional()
      .describe('razorpay = paid online; coupon-100 = nothing to pay (granted without Razorpay).'),
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type AdminPaymentsQuery = z.infer<typeof adminPaymentsQuery>;

export const ledgerRowSchema = z.object({
  id: z.string().uuid(),
  kind: z.string(),
  amountPaise: z.string(),
  currency: z.literal('INR'),
  provider: z.string(),
  providerRef: z.string().nullable().describe('Razorpay payment / refund id.'),
  createdAt: time,
});

const maskedRzp = (what: string) =>
  z.string().nullable().describe(`Razorpay ${what} id, masked to the last 6: ****abc123.`);
export const adminOrderSchema = orderSchema.extend({
  userId: z.string().uuid(),
  providerOrderId: maskedRzp('order'),
  providerPaymentId: maskedRzp('payment'),
  providerRefundId: maskedRzp('refund'),
  failedAt: time.nullable(),
  paidVia: z
    .enum(['razorpay', 'coupon-100', 'none'])
    .describe('coupon-100 = nothing to pay (100% coupon); none = free plan without coupon.'),
  originalPaise: z.string().describe('= pricePaise (plan price when ordered).'),
  finalPaise: z.string().describe('= amountPaise (what was to be paid).'),
  user: z.object({
    id: z.string().uuid(),
    name: z.string(),
    role: z.string(),
    phone: z.string().nullable().describe('Masked: ******1234'),
    email: z.string().nullable().describe('Masked: a***@example.com'),
  }),
  plan: z.object({
    id: z.string().uuid(),
    name: z.string(),
    period: z.string(),
    audience: z.string(),
    pricePaise: z.string().describe('Price snapshot at order time.'),
  }),
  coupon: z
    .object({ id: z.string().uuid().nullable(), code: z.string(), discountPaise: z.string() })
    .nullable(),
  subscription: z
    .object({
      id: z.string().uuid(),
      status: z.enum(['active', 'expired', 'refunded']),
      active: z.boolean().describe('status active and not past validUntil.'),
      validFrom: time,
      validUntil: time.nullable().describe('null = one-time plan, no end.'),
      endedAt: time.nullable(),
    })
    .nullable()
    .describe('The plan this order granted; null when nothing was granted.'),
  refund: z
    .object({
      refundedAt: time,
      refundId: maskedRzp('refund'),
      amountPaise: z.string(),
      reason: z.string().nullable().describe('Admin reason; null for a dashboard refund.'),
    })
    .nullable(),
  ledger: z.array(ledgerRowSchema).optional().describe('Detail only. Read-only.'),
});
export type AdminOrder = z.infer<typeof adminOrderSchema>;

export const paymentsSummarySchema = z.object({
  orders: z.number().int().describe('All orders matching the filter (all pages).'),
  byStatus: z.record(z.enum(ORDER_STATUSES), z.number().int()),
  successful: z.number().int().describe('Paid at some point: paid + granted + refunded.'),
  grossPaise: z.string().describe('Sum of original prices of successful orders.'),
  discountPaise: z.string().describe('Sum of coupon discounts of successful orders.'),
  collectedPaise: z.string().describe('gross − discount.'),
  refundedPaise: z.string(),
  netPaise: z.string().describe('collected − refunded.'),
});

export const userSubscriptionsQuery = z
  .object({
    cursor: z.string().max(500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
export type UserSubscriptionsQuery = z.infer<typeof userSubscriptionsQuery>;
export const userParams = idParam;
export const userSubscriptionSchema = z.object({
  id: z.string().uuid(),
  plan: z.object({
    id: z.string().uuid(),
    name: z.string(),
    period: z.string(),
    audience: z.string(),
  }),
  status: z.enum(['active', 'expired', 'refunded']),
  active: z.boolean(),
  validFrom: time,
  validUntil: time.nullable(),
  endedAt: time.nullable(),
  pricePaise: z.string(),
  paidPaise: z.string(),
  source: z.object({
    orderId: z.string().uuid(),
    orderStatus: z.enum(ORDER_STATUSES),
    couponCode: z.string().nullable(),
    paidVia: z.enum(['razorpay', 'coupon-100', 'none']),
  }),
});
export type UserSubscription = z.infer<typeof userSubscriptionSchema>;

export const refundBody = exactObject({ reason: z.string().trim().min(3).max(300) });
export type RefundBody = z.infer<typeof refundBody>;
