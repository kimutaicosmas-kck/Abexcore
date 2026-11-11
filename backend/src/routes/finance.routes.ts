import { Router, Response } from 'express';
import {
  authenticate,
  authorize,
  AuthRequest,
  authorizeAny,
  requireSalesTargetManager,
  requireSuperAdmin,
} from '../middleware/auth';
import { validate } from '../middleware/validate';
import { asyncHandler, AppError } from '../middleware/errorHandler';
import { auditLog } from '../middleware/auditLog';
import {
  companySettingsSchema,
  financeListQuerySchema,
  paymentListQuerySchema,
  paginationSchema,
  createInvoiceSchema,
  saveInvoiceDraftSchema,
  updateInvoiceItemsSchema,
  createPaymentSchema,
  updatePaymentSchema,
  voidPaymentSchema,
  createJournalEntrySchema,
  salesByPersonQuerySchema,
  productsSoldQuerySchema,
  salesReportQuerySchema,
  inventoryReportQuerySchema,
  summaryReportQuerySchema,
  mySalesQuerySchema,
  salesPerformanceQuerySchema,
  upsertSalesTargetSchema,
  grnIdParamSchema,
  orderIdParamSchema,
} from '../validators/schemas';
import prisma from '../config/database';
import {
  dayRangeFromInput,
  endOfDay,
  generateNumber,
  isSameLocalMonth,
  isSameLocalWeek,
  paymentPeriodRange,
  type PaymentInvoiceTimingPreset,
  type PaymentPeriodPreset,
} from '../utils/date';
import { nextInvoiceNumber } from '../utils/numbering';
import { getParam, getQuery } from '../utils/request';
import { FinanceService, ReportsService } from '../services/admin.service';
import { AccountingService } from '../services/accounting.service';
import { FinanceInvoiceService, FinancePaymentService } from '../services/finance.service';
import { SalesOrderService } from '../services/sales-order.service';
import { getCompanySettings, getVatRate, getCustomerVatRate, calcTax, roundMoney, splitInclusiveAmount } from '../utils/company';
import { injectTenantData, requireTenantId } from '../utils/tenant';
import { syncCustomerCreditUsed } from '../utils/credit';
import { InvoiceMaintenanceService } from '../services/invoice-maintenance.service';
import { BankReconciliationService } from '../services/bank-reconciliation.service';
import { KraEtimsService } from '../services/kra-etims.service';
import { Prisma } from '@prisma/client';

const DATE_PERIODS = new Set<PaymentPeriodPreset>([
  'this_week',
  'last_week',
  'this_month',
  'last_month',
]);

const INVOICE_TIMING_PERIODS = new Set<PaymentInvoiceTimingPreset>([
  'same_week_as_invoice',
  'same_month_as_invoice',
  'this_week_taken_and_paid',
  'this_month_taken_and_paid',
]);

type InvoiceDraftItem = {
  description?: string;
  quantity?: number;
  unitPrice?: number;
  taxRate?: number;
};

async function computeInvoiceDraftTotals(
  type: 'SALES' | 'PURCHASE' | 'CREDIT_NOTE' | 'DEBIT_NOTE',
  customerId: string | undefined,
  items: InvoiceDraftItem[] | undefined
) {
  const lineItems = (items || []).filter((item) => item.description?.trim());
  if (lineItems.length === 0) {
    return { subtotal: 0, taxAmount: 0, totalAmount: 0, vatRate: 0 };
  }

  let vatRate = await getVatRate();
  const isSalesSide = type === 'SALES' || type === 'CREDIT_NOTE';
  if (isSalesSide && customerId) {
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, companyId: requireTenantId(), deletedAt: null },
      select: { vatStatus: true },
    });
    if (customer) vatRate = await getCustomerVatRate(customer);
  }

  const keyedTotal = lineItems.reduce(
    (sum, item) => sum + (item.quantity || 1) * (item.unitPrice || 0),
    0
  );
  const purchaseTax = calcTax(keyedTotal, vatRate);
  return isSalesSide
    ? { ...splitInclusiveAmount(keyedTotal, vatRate), vatRate }
    : {
        subtotal: keyedTotal,
        taxAmount: purchaseTax,
        totalAmount: keyedTotal + purchaseTax,
        vatRate,
      };
}

function mapInvoiceDraftItems(items: InvoiceDraftItem[] | undefined, vatRate: number) {
  return (items || [])
    .filter((item) => item.description?.trim())
    .map((item) => ({
      description: item.description!.trim(),
      quantity: item.quantity || 1,
      unitPrice: roundMoney(item.unitPrice || 0),
      taxRate: item.taxRate ?? vatRate,
      totalPrice: roundMoney((item.quantity || 1) * (item.unitPrice || 0)),
    }));
}

function draftInvoiceNumber(type: 'SALES' | 'PURCHASE' | 'CREDIT_NOTE' | 'DEBIT_NOTE') {
  const prefix =
    type === 'CREDIT_NOTE'
      ? 'DRAFT-CN'
      : type === 'DEBIT_NOTE'
        ? 'DRAFT-DN'
        : type === 'PURCHASE'
          ? 'DRAFT-PINV'
          : 'DRAFT-INV';
  return `${prefix}-${Date.now()}`;
}

/** Payment IDs where payment date aligns with invoice issue date (MySQL YEARWEEK mode 1 = Monday). */
async function paymentIdsByInvoiceTiming(
  companyId: string,
  timing: PaymentInvoiceTimingPreset
): Promise<string[]> {
  let rows: { id: string }[] = [];
  if (timing === 'same_week_as_invoice') {
    rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT p.id AS id
      FROM payments p
      LEFT JOIN invoices i ON i.id = p.invoice_id AND i.company_id = ${companyId}
      LEFT JOIN payment_allocations pa ON pa.payment_id = p.id
      LEFT JOIN invoices ai ON ai.id = pa.invoice_id AND ai.company_id = ${companyId}
      WHERE p.company_id = ${companyId}
        AND (
          (i.id IS NOT NULL AND YEARWEEK(p.payment_date, 1) = YEARWEEK(i.invoice_date, 1))
          OR (ai.id IS NOT NULL AND YEARWEEK(p.payment_date, 1) = YEARWEEK(ai.invoice_date, 1))
        )
    `;
  } else if (timing === 'same_month_as_invoice') {
    rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT p.id AS id
      FROM payments p
      LEFT JOIN invoices i ON i.id = p.invoice_id AND i.company_id = ${companyId}
      LEFT JOIN payment_allocations pa ON pa.payment_id = p.id
      LEFT JOIN invoices ai ON ai.id = pa.invoice_id AND ai.company_id = ${companyId}
      WHERE p.company_id = ${companyId}
        AND (
          (
            i.id IS NOT NULL
        AND YEAR(p.payment_date) = YEAR(i.invoice_date)
        AND MONTH(p.payment_date) = MONTH(i.invoice_date)
          )
          OR (
            ai.id IS NOT NULL
            AND YEAR(p.payment_date) = YEAR(ai.invoice_date)
            AND MONTH(p.payment_date) = MONTH(ai.invoice_date)
          )
        )
    `;
  } else if (timing === 'this_week_taken_and_paid') {
    rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT p.id AS id
      FROM payments p
      LEFT JOIN invoices i ON i.id = p.invoice_id AND i.company_id = ${companyId}
      LEFT JOIN payment_allocations pa ON pa.payment_id = p.id
      LEFT JOIN invoices ai ON ai.id = pa.invoice_id AND ai.company_id = ${companyId}
      WHERE p.company_id = ${companyId}
        AND YEARWEEK(p.payment_date, 1) = YEARWEEK(CURDATE(), 1)
        AND (
          (i.id IS NOT NULL AND YEARWEEK(i.invoice_date, 1) = YEARWEEK(CURDATE(), 1))
          OR (ai.id IS NOT NULL AND YEARWEEK(ai.invoice_date, 1) = YEARWEEK(CURDATE(), 1))
        )
    `;
  } else {
    rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT p.id AS id
      FROM payments p
      LEFT JOIN invoices i ON i.id = p.invoice_id AND i.company_id = ${companyId}
      LEFT JOIN payment_allocations pa ON pa.payment_id = p.id
      LEFT JOIN invoices ai ON ai.id = pa.invoice_id AND ai.company_id = ${companyId}
      WHERE p.company_id = ${companyId}
        AND YEAR(p.payment_date) = YEAR(CURDATE())
        AND MONTH(p.payment_date) = MONTH(CURDATE())
        AND (
          (
            i.id IS NOT NULL
        AND YEAR(i.invoice_date) = YEAR(CURDATE())
        AND MONTH(i.invoice_date) = MONTH(CURDATE())
          )
          OR (
            ai.id IS NOT NULL
            AND YEAR(ai.invoice_date) = YEAR(CURDATE())
            AND MONTH(ai.invoice_date) = MONTH(CURDATE())
          )
        )
    `;
  }
  return rows.map((r) => r.id);
}

type PaymentListFilters = {
  search?: string;
  period?: PaymentPeriodPreset | PaymentInvoiceTimingPreset;
  from?: string;
  to?: string;
  method?: string;
};

/** Shared filters for payments list + Excel export. Returns null when filters match nothing. */
async function buildPaymentWhere(
  companyId: string,
  filters: PaymentListFilters
): Promise<Prisma.PaymentWhereInput | null> {
  const { search, period, from, to, method } = filters;
  const where: Prisma.PaymentWhereInput = { companyId };

  if (period && INVOICE_TIMING_PERIODS.has(period as PaymentInvoiceTimingPreset)) {
    const ids = await paymentIdsByInvoiceTiming(companyId, period as PaymentInvoiceTimingPreset);
    if (ids.length === 0) return null;
    where.id = { in: ids };
  } else if (period && DATE_PERIODS.has(period as PaymentPeriodPreset)) {
    where.paymentDate = paymentPeriodRange(period as PaymentPeriodPreset);
  } else if (from || to) {
    const range: Prisma.DateTimeFilter = {};
    if (from) {
      const fromRange = dayRangeFromInput(from);
      if (fromRange) range.gte = fromRange.gte;
    }
    if (to) {
      const toRange = dayRangeFromInput(to);
      if (toRange) range.lte = toRange.lte;
    }
    if (Object.keys(range).length) where.paymentDate = range;
  }

  if (method) {
    where.method = method as Prisma.PaymentWhereInput['method'];
  }

  if (search) {
    where.AND = [
      {
        OR: [
          { paymentNumber: { contains: search } },
          { reference: { contains: search } },
          { bankReference: { contains: search } },
          { invoice: { invoiceNumber: { contains: search } } },
          { invoice: { customer: { name: { contains: search } } } },
          { allocations: { some: { invoice: { invoiceNumber: { contains: search } } } } },
          { allocations: { some: { invoice: { customer: { name: { contains: search } } } } } },
        ],
      },
    ];
  }

  return where;
}

const router = Router();
router.use(authenticate);

router.get(
  '/config',
  authorizeAny('finance:read', 'sales:read', 'settings:read', 'customers:read'),
  asyncHandler(async (_req: AuthRequest, res: Response) => {
    const company = await getCompanySettings(requireTenantId());
    res.json({
      success: true,
      data: company
        ? {
            name: company.name,
            legalName: company.legalName,
            vatRate: Number(company.vatRate),
            currency: company.currency,
            taxPin: company.taxPin,
            email: company.email,
            phone: company.phone,
            address: company.address,
          }
        : { name: 'Company', vatRate: 16, currency: 'KES' },
    });
  })
);

router.get(
  '/stats',
  authorize('finance:read'),
  validate(financeListQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { search, type, status, vatStatus, period, from, to } = getQuery<{
      search?: string;
      type?: string;
      status?: string;
      vatStatus?: 'VAT' | 'NON_VAT';
      period?: 'this_week' | 'last_week' | 'this_month' | 'last_month';
      from?: string;
      to?: string;
    }>(req.query);
    const data = await FinanceService.getStats({ search, type, status, vatStatus, period, from, to });
    res.json({ success: true, data });
  })
);

router.get(
  '/overview',
  authorize('finance:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const days = Math.min(90, Math.max(7, Number(getQuery<{ days?: number }>(req.query).days) || 30));
    const data = await FinanceService.getOverview(days);
    res.json({ success: true, data });
  })
);

router.post(
  '/maintenance/mark-overdue',
  authorize('finance:update'),
  auditLog('finance', 'update', 'invoice'),
  asyncHandler(async (_req: AuthRequest, res: Response) => {
    const marked = await InvoiceMaintenanceService.markOverdueInvoices();
    res.json({ success: true, data: { marked } });
  })
);

// Company Settings
router.get(
  '/company',
  authorize('settings:read'),
  asyncHandler(async (_req: AuthRequest, res: Response) => {
    const company = await getCompanySettings(requireTenantId());
    if (!company) throw new AppError('Company not found', 404);
    res.json({ success: true, data: company });
  })
);

router.put(
  '/company',
  authorize('settings:update'),
  validate(companySettingsSchema),
  auditLog('settings', 'update', 'company'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const companyId = requireTenantId();
    const company = await prisma.company.update({
      where: { id: companyId },
      data: req.body,
      include: { branches: true, taxRates: true },
    });
    res.json({ success: true, data: company });
  })
);

// Invoices
router.get(
  '/invoices/excel',
  authorize('finance:read'),
  validate(financeListQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const filters = getQuery<{
      search?: string;
      type?: string;
      status?: string;
      vatStatus?: 'VAT' | 'NON_VAT';
      period?: 'this_week' | 'last_week' | 'this_month' | 'last_month';
      from?: string;
      to?: string;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const excel = await ExportService.generateInvoicesListExcel(filters);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="invoices.xlsx"');
    res.send(excel);
  })
);

router.get(
  '/invoices/pdf',
  authorize('finance:read'),
  validate(financeListQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const filters = getQuery<{
      search?: string;
      type?: string;
      status?: string;
      vatStatus?: 'VAT' | 'NON_VAT';
      period?: 'this_week' | 'last_week' | 'this_month' | 'last_month';
      from?: string;
      to?: string;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const pdf = await ExportService.generateInvoicesListPDF(filters);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="invoices.pdf"');
    res.send(pdf);
  })
);

router.get(
  '/invoices/:id/pdf',
  authorize('finance:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { ExportService } = await import('../services/export.service');
    const invoice = await ExportService.getInvoice(getParam(req.params.id));
    const pdf = await ExportService.generateInvoicePDF(invoice);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${invoice.invoiceNumber}.pdf"`);
    res.send(pdf);
  })
);

router.get(
  '/invoices/:id/excel',
  authorize('finance:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { ExportService } = await import('../services/export.service');
    const invoice = await ExportService.getInvoice(getParam(req.params.id));
    const excel = await ExportService.generateInvoiceExcel(invoice);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${invoice.invoiceNumber}.xlsx"`);
    res.send(excel);
  })
);

router.get(
  '/invoices',
  authorize('finance:read'),
  validate(financeListQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    await InvoiceMaintenanceService.markOverdueInvoices();

    const { page, limit, search, customerId, type, status, vatStatus, period, from, to, cursor } =
      getQuery<{
      page: number;
      limit: number;
      search?: string;
        customerId?: string;
      type?: string;
      status?: string;
        vatStatus?: 'VAT' | 'NON_VAT';
        period?: 'this_week' | 'last_week' | 'this_month' | 'last_month';
        from?: string;
        to?: string;
      cursor?: string;
    }>(req.query);

    const { buildInvoiceListWhere } = await import('../utils/invoiceListWhere');
    const where = buildInvoiceListWhere({
      search,
      customerId,
      type,
      status,
      vatStatus,
      period,
      from,
      to,
    });

    const invoiceInclude = {
      customer: true,
      supplier: true,
      items: true,
      payments: true,
      creditNotes: {
        where: { type: 'CREDIT_NOTE' },
        select: {
          id: true,
          invoiceNumber: true,
          totalAmount: true,
          status: true,
          notes: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' as const },
      },
      originalInvoice: {
        select: {
          id: true,
          invoiceNumber: true,
          totalAmount: true,
          status: true,
        },
      },
      salesOrder: {
        select: {
          id: true,
          orderNumber: true,
          salesPersonId: true,
          salesPerson: { select: { id: true, firstName: true, lastName: true } },
          createdBy: { select: { id: true, firstName: true, lastName: true } },
        },
      },
    } as const;

    if (cursor) {
      const { buildCursorResult } = await import('../utils/cursorPagination');
      const rows = await prisma.invoice.findMany({
        where,
        take: limit + 1,
        cursor: { id: cursor },
        skip: 1,
        include: invoiceInclude,
        orderBy: { createdAt: 'desc' },
      });
      const pageResult = buildCursorResult(rows, limit);
      const { enrichInvoicesWithBalances } = await import('../utils/invoiceBalance');
      const data = await enrichInvoicesWithBalances(prisma, pageResult.data);
      res.json({
        success: true,
        data,
        pagination: {
          limit: pageResult.limit,
          nextCursor: pageResult.nextCursor,
          prevCursor: pageResult.prevCursor,
          hasMore: pageResult.hasMore,
        },
      });
      return;
    }

    const skip = (page - 1) * limit;

    const [rows, total] = await Promise.all([
      prisma.invoice.findMany({
        where,
        skip,
        take: limit,
        include: invoiceInclude,
        orderBy: { createdAt: 'desc' },
      }),
      prisma.invoice.count({ where }),
    ]);

    const { enrichInvoicesWithBalances } = await import('../utils/invoiceBalance');
    const data = await enrichInvoicesWithBalances(prisma, rows);

    res.json({
      success: true,
      data,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  })
);

router.get(
  '/invoices/:id',
  authorize('finance:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const data = await prisma.invoice.findUnique({
      where: { id: getParam(req.params.id) },
      include: {
        customer: true,
        supplier: true,
        items: true,
        payments: true,
        paymentAllocations: {
          include: {
            payment: true,
          },
          orderBy: { createdAt: 'desc' },
        },
        creditNotes: {
          where: { type: 'CREDIT_NOTE' },
          select: {
            id: true,
            invoiceNumber: true,
            totalAmount: true,
            status: true,
            notes: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        },
        originalInvoice: {
          select: {
            id: true,
            invoiceNumber: true,
            totalAmount: true,
            status: true,
            customer: { select: { id: true, name: true } },
          },
        },
        salesOrder: {
          select: {
            id: true,
            orderNumber: true,
            salesPersonId: true,
            salesPerson: { select: { id: true, firstName: true, lastName: true } },
            createdBy: { select: { id: true, firstName: true, lastName: true } },
          },
        },
      },
    });
    if (!data) throw new AppError('Invoice not found', 404);
    const { creditedAmountForInvoice, withInvoiceBalances } = await import('../utils/invoiceBalance');
    const credited = data.type === 'SALES' ? await creditedAmountForInvoice(prisma, data.id) : 0;

    const directIds = new Set(data.payments.map((p) => p.id));
    const fromAllocations = data.paymentAllocations
      .filter((a) => !directIds.has(a.paymentId))
      .map((a) => ({
        ...a.payment,
        amount: a.amount,
      }));
    const payments = [...data.payments, ...fromAllocations].sort(
      (a, b) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime()
    );

    const { paymentAllocations: _ignored, ...rest } = data;
    res.json({
      success: true,
      data: withInvoiceBalances({ ...rest, payments }, credited, data.creditNotes),
    });
  })
);

router.post(
  '/invoices/draft',
  authorize('finance:create'),
  validate(saveInvoiceDraftSchema),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const {
      type = 'SALES',
      customerId,
      supplierId,
      originalInvoiceId,
      dueDate,
      customerPoNumber,
      notes,
      items,
    } = req.body as {
      type?: 'SALES' | 'PURCHASE' | 'CREDIT_NOTE' | 'DEBIT_NOTE';
      customerId?: string;
      supplierId?: string;
      originalInvoiceId?: string;
      dueDate?: string;
      customerPoNumber?: string;
      notes?: string;
      items?: InvoiceDraftItem[];
    };

    const isSalesSide = type === 'SALES' || type === 'CREDIT_NOTE';
    if (isSalesSide && customerId) {
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, companyId: requireTenantId(), deletedAt: null },
        select: { id: true },
      });
      if (!customer) throw new AppError('Customer not found', 404);
    }
    if (!isSalesSide && supplierId) {
      const supplier = await prisma.supplier.findFirst({
        where: { id: supplierId, companyId: requireTenantId(), deletedAt: null },
        select: { id: true },
      });
      if (!supplier) throw new AppError('Supplier not found', 404);
    }

    const totals = await computeInvoiceDraftTotals(type, customerId, items);
    const mappedItems = mapInvoiceDraftItems(items, totals.vatRate);

    const invoice = await prisma.invoice.create({
      data: injectTenantData({
        invoiceNumber: draftInvoiceNumber(type),
        type,
        customerId: isSalesSide ? customerId : undefined,
        supplierId: !isSalesSide ? supplierId : undefined,
        originalInvoiceId: type === 'CREDIT_NOTE' ? originalInvoiceId : undefined,
        dueDate: dueDate ? new Date(dueDate) : undefined,
        customerPoNumber: type === 'SALES' ? customerPoNumber : undefined,
        notes,
        status: 'DRAFT',
        fiscalStatus: 'NOT_REQUIRED',
        subtotal: totals.subtotal,
        taxAmount: totals.taxAmount,
        totalAmount: totals.totalAmount,
        createdById: req.user!.id,
        ...(mappedItems.length > 0 ? { items: { create: mappedItems } } : {}),
      }),
      include: { customer: true, supplier: true, items: true },
    });

    res.status(201).json({ success: true, data: invoice });
  })
);

router.patch(
  '/invoices/:id/draft',
  authorize('finance:create'),
  validate(saveInvoiceDraftSchema),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const id = getParam(req.params.id);
    const existing = await prisma.invoice.findUnique({ where: { id } });
    if (!existing) throw new AppError('Invoice not found', 404);
    if (existing.status !== 'DRAFT') {
      throw new AppError('Only draft invoices can be updated this way', 400);
    }

    const {
      type = existing.type,
      customerId,
      supplierId,
      originalInvoiceId,
      dueDate,
      customerPoNumber,
      notes,
      items,
    } = req.body as {
      type?: 'SALES' | 'PURCHASE' | 'CREDIT_NOTE' | 'DEBIT_NOTE';
      customerId?: string;
      supplierId?: string;
      originalInvoiceId?: string;
      dueDate?: string;
      customerPoNumber?: string;
      notes?: string;
      items?: InvoiceDraftItem[];
    };

    const isSalesSide = type === 'SALES' || type === 'CREDIT_NOTE';
    if (isSalesSide && customerId) {
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, companyId: requireTenantId(), deletedAt: null },
        select: { id: true },
      });
      if (!customer) throw new AppError('Customer not found', 404);
    }
    if (!isSalesSide && supplierId) {
      const supplier = await prisma.supplier.findFirst({
        where: { id: supplierId, companyId: requireTenantId(), deletedAt: null },
        select: { id: true },
      });
      if (!supplier) throw new AppError('Supplier not found', 404);
    }

    const totals = await computeInvoiceDraftTotals(type, customerId, items);
    const mappedItems = mapInvoiceDraftItems(items, totals.vatRate);

    const invoice = await prisma.$transaction(async (tx) => {
      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
      return tx.invoice.update({
        where: { id },
        data: {
          type,
          customerId: isSalesSide ? customerId ?? null : null,
          supplierId: !isSalesSide ? supplierId ?? null : null,
          originalInvoiceId: type === 'CREDIT_NOTE' ? originalInvoiceId ?? null : null,
          dueDate: dueDate ? new Date(dueDate) : null,
          customerPoNumber: type === 'SALES' ? customerPoNumber ?? null : null,
          notes,
          subtotal: totals.subtotal,
          taxAmount: totals.taxAmount,
          totalAmount: totals.totalAmount,
          ...(mappedItems.length > 0 ? { items: { create: mappedItems } } : {}),
        },
        include: { customer: true, supplier: true, items: true },
      });
    });

    res.json({ success: true, data: invoice });
  })
);

router.patch(
  '/invoices/:id/items',
  requireSuperAdmin,
  authorize('finance:update'),
  validate(updateInvoiceItemsSchema),
  auditLog('finance', 'update', 'invoice'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const id = getParam(req.params.id);
    const { items, adjustmentReason } = req.body as {
      items: { id?: string; description: string; quantity: number; unitPrice: number }[];
      adjustmentReason: string;
    };

    const invoice = await prisma.$transaction(async (tx) =>
      FinanceInvoiceService.updateInvoiceItems(tx, id, items, adjustmentReason)
    );

    const { creditedAmountForInvoice, withInvoiceBalances } = await import('../utils/invoiceBalance');
    const credited =
      invoice.type === 'SALES' ? await creditedAmountForInvoice(prisma, invoice.id) : 0;

    res.json({
      success: true,
      data: withInvoiceBalances(invoice, credited),
    });
  })
);

router.delete(
  '/invoices/:id/draft',
  authorize('finance:create'),
  auditLog('finance', 'delete', 'invoice'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const id = getParam(req.params.id);
    const existing = await prisma.invoice.findUnique({
      where: { id },
      include: {
        payments: { select: { id: true }, take: 1 },
        paymentAllocations: { select: { id: true }, take: 1 },
      },
    });
    if (!existing) throw new AppError('Invoice not found', 404);
    if (existing.status !== 'DRAFT') {
      throw new AppError('Only draft invoices can be discarded', 400);
    }
    if (existing.payments.length > 0 || existing.paymentAllocations.length > 0) {
      throw new AppError('Cannot discard an invoice that has payments recorded', 400);
    }

    await prisma.$transaction(async (tx) => {
      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
      await tx.invoice.delete({ where: { id } });
    });

    res.json({ success: true });
  })
);

router.post(
  '/invoices/:id/finalize',
  authorize('finance:create'),
  validate(createInvoiceSchema),
  auditLog('finance', 'create', 'invoice'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const id = getParam(req.params.id);
    const existing = await prisma.invoice.findUnique({ where: { id } });
    if (!existing) throw new AppError('Invoice not found', 404);
    if (existing.status !== 'DRAFT') {
      throw new AppError('Only draft invoices can be finalized', 400);
    }

    const {
      type,
      customerId,
      supplierId,
      salesOrderId,
      purchaseOrderId,
      originalInvoiceId,
      dueDate,
      customerPoNumber,
      items,
      notes,
    } = req.body;

    let vatRate = await getVatRate();
    if ((type === 'SALES' || type === 'CREDIT_NOTE') && customerId) {
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, companyId: requireTenantId(), deletedAt: null },
        select: { vatStatus: true },
      });
      if (!customer) throw new AppError('Customer not found', 404);
      vatRate = await getCustomerVatRate(customer);
    }

    const keyedTotal = items.reduce(
      (sum: number, item: { quantity: number; unitPrice: number }) =>
        sum + item.quantity * item.unitPrice,
      0
    );
    const isSalesSide = type === 'SALES' || type === 'CREDIT_NOTE';
    const purchaseTax = calcTax(keyedTotal, vatRate);
    const { subtotal, taxAmount, totalAmount } = isSalesSide
      ? splitInclusiveAmount(keyedTotal, vatRate)
      : {
          subtotal: keyedTotal,
          taxAmount: purchaseTax,
          totalAmount: keyedTotal + purchaseTax,
        };

    const invoice = await prisma.$transaction(async (tx) => {
      if (type === 'CREDIT_NOTE' && originalInvoiceId) {
        await FinanceInvoiceService.validateCreditNoteOriginalInvoice(tx, {
          originalInvoiceId,
          customerId,
          creditTotal: totalAmount,
          companyId: requireTenantId(),
          excludeCreditNoteId: id,
        });
      }

      let resolvedCustomerPo = customerPoNumber as string | undefined;
      let salesInvoiceDate: Date | undefined;
      if (type === 'SALES' && salesOrderId) {
        const order = await tx.salesOrder.findUnique({
          where: { id: salesOrderId },
          include: { items: { include: { product: true } } },
        });
        if (!order) throw new AppError('Sales order not found', 404);
        if (!resolvedCustomerPo && order.customerPoNumber) {
          resolvedCustomerPo = order.customerPoNumber;
        }
        const { resolveSalesBusinessDate } = await import('../utils/salesDate');
        salesInvoiceDate = resolveSalesBusinessDate(order);
        await SalesOrderService.validateOrderLinesForInvoicing(
          tx,
          order.items.map((item) => ({
            productId: item.productId,
            quantity: item.quantity,
            product: item.product,
          }))
        );
      }

      const invoiceNumber = await nextInvoiceNumber(
        tx,
        FinanceInvoiceService.invoiceNumberPrefix(type)
      );
      await tx.invoiceItem.deleteMany({ where: { invoiceId: id } });
      const inv = await tx.invoice.update({
        where: { id },
        data: {
          invoiceNumber,
          type,
          customerId,
          supplierId,
          salesOrderId,
          purchaseOrderId,
          originalInvoiceId: type === 'CREDIT_NOTE' ? originalInvoiceId : null,
          customerPoNumber: type === 'SALES' ? resolvedCustomerPo : undefined,
          ...(salesInvoiceDate ? { invoiceDate: salesInvoiceDate } : {}),
          dueDate: dueDate
            ? new Date(dueDate)
            : salesInvoiceDate
              ? new Date(salesInvoiceDate.getTime() + 30 * 24 * 60 * 60 * 1000)
              : undefined,
          fiscalStatus: type === 'SALES' ? 'PENDING' : 'NOT_REQUIRED',
          subtotal,
          taxAmount,
          totalAmount,
          status: 'UNPAID',
          createdById: existing.createdById ?? req.user!.id,
          notes,
          items: {
            create: items.map((item: { description: string; quantity: number; unitPrice: number }) => ({
              ...item,
              unitPrice: roundMoney(item.unitPrice),
              taxRate: vatRate,
              totalPrice: roundMoney(item.quantity * item.unitPrice),
            })),
          },
        },
        include: { customer: true, supplier: true, items: true },
      });

      if (type === 'SALES') {
        await AccountingService.postSalesInvoice(tx, {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          subtotal: Number(inv.subtotal),
          taxAmount: Number(inv.taxAmount),
          totalAmount: Number(inv.totalAmount),
        });
        if (customerId) await syncCustomerCreditUsed(customerId, tx);
      }

      if (type === 'CREDIT_NOTE') {
        await AccountingService.postCreditNote(tx, {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          subtotal: Number(inv.subtotal),
          taxAmount: Number(inv.taxAmount),
          totalAmount: Number(inv.totalAmount),
        });
        if (originalInvoiceId) {
          await FinanceInvoiceService.applyManualCreditNote(tx, {
            creditNoteId: inv.id,
            originalInvoiceId,
            creditTotal: Number(inv.totalAmount),
          });
        }
        if (customerId) await syncCustomerCreditUsed(customerId, tx);
      }

      if (type === 'PURCHASE') {
        await AccountingService.postPurchaseInvoice(tx, {
          invoiceNumber: inv.invoiceNumber,
          subtotal: Number(inv.subtotal),
          taxAmount: Number(inv.taxAmount),
          totalAmount: Number(inv.totalAmount),
        });
      }

      return inv;
    });

    res.json({ success: true, data: invoice });
  })
);

router.post(
  '/invoices',
  authorize('finance:create'),
  validate(createInvoiceSchema),
  auditLog('finance', 'create', 'invoice'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const {
      type,
      customerId,
      supplierId,
      salesOrderId,
      purchaseOrderId,
      originalInvoiceId,
      dueDate,
      customerPoNumber,
      items,
      notes,
    } = req.body;

    let vatRate = await getVatRate();
    if ((type === 'SALES' || type === 'CREDIT_NOTE') && customerId) {
      const customer = await prisma.customer.findFirst({
        where: { id: customerId, companyId: requireTenantId(), deletedAt: null },
        select: { vatStatus: true },
      });
      if (!customer) throw new AppError('Customer not found', 404);
      vatRate = await getCustomerVatRate(customer);
    }

    const keyedTotal = items.reduce(
      (sum: number, item: { quantity: number; unitPrice: number }) =>
        sum + item.quantity * item.unitPrice,
      0
    );
    // Sales/credit notes: keyed prices include VAT. Purchases: VAT added on top of cost.
    const isSalesSide = type === 'SALES' || type === 'CREDIT_NOTE';
    const purchaseTax = calcTax(keyedTotal, vatRate);
    const { subtotal, taxAmount, totalAmount } = isSalesSide
      ? splitInclusiveAmount(keyedTotal, vatRate)
      : {
          subtotal: keyedTotal,
          taxAmount: purchaseTax,
          totalAmount: keyedTotal + purchaseTax,
        };

    const invoice = await prisma.$transaction(async (tx) => {
      if (type === 'CREDIT_NOTE' && originalInvoiceId) {
        await FinanceInvoiceService.validateCreditNoteOriginalInvoice(tx, {
          originalInvoiceId,
          customerId,
          creditTotal: totalAmount,
          companyId: requireTenantId(),
        });
      }

      let resolvedCustomerPo = customerPoNumber as string | undefined;
      let salesInvoiceDate: Date | undefined;
      if (type === 'SALES' && salesOrderId) {
        const order = await tx.salesOrder.findUnique({
          where: { id: salesOrderId },
          include: { items: { include: { product: true } } },
        });
        if (!order) throw new AppError('Sales order not found', 404);
        if (!resolvedCustomerPo && order.customerPoNumber) {
          resolvedCustomerPo = order.customerPoNumber;
        }
        const { resolveSalesBusinessDate } = await import('../utils/salesDate');
        salesInvoiceDate = resolveSalesBusinessDate(order);
        await SalesOrderService.validateOrderLinesForInvoicing(
          tx,
          order.items.map((item) => ({
            productId: item.productId,
            quantity: item.quantity,
            product: item.product,
          }))
        );
      }

      const invoiceNumber = await nextInvoiceNumber(
        tx,
        FinanceInvoiceService.invoiceNumberPrefix(type)
      );
      const inv = await tx.invoice.create({
        data: injectTenantData({
          invoiceNumber,
          type,
          customerId,
          supplierId,
          salesOrderId,
          purchaseOrderId,
          originalInvoiceId: type === 'CREDIT_NOTE' ? originalInvoiceId : undefined,
          customerPoNumber: type === 'SALES' ? resolvedCustomerPo : undefined,
          ...(salesInvoiceDate ? { invoiceDate: salesInvoiceDate } : {}),
          dueDate: dueDate
            ? new Date(dueDate)
            : salesInvoiceDate
              ? new Date(salesInvoiceDate.getTime() + 30 * 24 * 60 * 60 * 1000)
              : undefined,
          fiscalStatus: type === 'SALES' ? 'PENDING' : 'NOT_REQUIRED',
          subtotal,
          taxAmount,
          totalAmount,
          createdById: req.user!.id,
          notes,
          items: {
            create: items.map((item: { description: string; quantity: number; unitPrice: number }) => ({
              ...item,
              unitPrice: roundMoney(item.unitPrice),
              taxRate: vatRate,
              totalPrice: roundMoney(item.quantity * item.unitPrice),
            })),
          },
        }),
        include: { customer: true, supplier: true, items: true },
      });

      if (type === 'SALES') {
        await AccountingService.postSalesInvoice(tx, {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          subtotal: Number(inv.subtotal),
          taxAmount: Number(inv.taxAmount),
          totalAmount: Number(inv.totalAmount),
        });
        if (customerId) await syncCustomerCreditUsed(customerId, tx);
      }

      if (type === 'CREDIT_NOTE') {
        await AccountingService.postCreditNote(tx, {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          subtotal: Number(inv.subtotal),
          taxAmount: Number(inv.taxAmount),
          totalAmount: Number(inv.totalAmount),
        });
        if (originalInvoiceId) {
          await FinanceInvoiceService.applyManualCreditNote(tx, {
            creditNoteId: inv.id,
            originalInvoiceId,
            creditTotal: Number(inv.totalAmount),
          });
        }
        if (customerId) await syncCustomerCreditUsed(customerId, tx);
      }

      if (type === 'PURCHASE') {
        await AccountingService.postPurchaseInvoice(tx, {
          invoiceNumber: inv.invoiceNumber,
          subtotal: Number(inv.subtotal),
          taxAmount: Number(inv.taxAmount),
          totalAmount: Number(inv.totalAmount),
        });
      }

      return inv;
    });

    res.status(201).json({ success: true, data: invoice });
  })
);

router.post(
  '/invoices/from-grn/:grnId',
  authorize('finance:create'),
  validate(grnIdParamSchema, 'params'),
  auditLog('finance', 'create', 'invoice'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const grnId = getParam(req.params.grnId);
    const existing = await prisma.invoice.findFirst({
      where: { goodsReceiptId: grnId, type: 'PURCHASE' },
    });
    if (existing) throw new AppError('Purchase invoice already exists for this goods receipt', 409);

    const invoice = await prisma.$transaction(async (tx) =>
      FinanceInvoiceService.createPurchaseInvoiceFromGrn(tx, grnId)
    );

    res.status(201).json({ success: true, data: invoice });
  })
);

router.post(
  '/invoices/from-order/:orderId',
  authorize('finance:create'),
  validate(orderIdParamSchema, 'params'),
  auditLog('finance', 'create', 'invoice'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const orderId = getParam(req.params.orderId);
    const existing = await prisma.invoice.findFirst({
      where: { salesOrderId: orderId, type: 'SALES', deliveryNoteId: null },
    });
    if (existing) throw new AppError('Invoice already exists for this order', 409);

    const invoice = await prisma.$transaction(async (tx) =>
      FinanceInvoiceService.createSalesInvoiceFromOrder(tx, orderId)
    );

    res.status(201).json({ success: true, data: invoice });
  })
);

router.post(
  '/payments',
  authorize('finance:create'),
  validate(createPaymentSchema),
  auditLog('finance', 'create', 'payment'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { invoiceId, amount, method, reference, notes, paymentDate, allocations } = req.body;

    const payment = await prisma.$transaction(async (tx) =>
      FinancePaymentService.recordPayment(tx, {
        invoiceId,
        amount: amount != null ? Number(amount) : undefined,
        method,
        reference,
        notes,
        paymentDate,
        allocations,
      })
    );

    res.status(201).json({ success: true, data: payment });
  })
);

router.get(
  '/payments',
  authorize('finance:read'),
  validate(paymentListQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { page, limit, search, period, from, to, method } = getQuery<{
      page: number;
      limit: number;
      search?: string;
      period?: PaymentPeriodPreset | PaymentInvoiceTimingPreset;
      from?: string;
      to?: string;
      method?: string;
    }>(req.query);
    const skip = (page - 1) * limit;
    const companyId = requireTenantId();
    const where = await buildPaymentWhere(companyId, { search, period, from, to, method });

    if (!where) {
      res.json({
        success: true,
        data: [],
        pagination: { page, limit, total: 0, totalPages: 0 },
        filters: { period: period || null, from: from || null, to: to || null, method: method || null },
      });
      return;
    }

    const [rows, total] = await Promise.all([
      prisma.payment.findMany({
        where,
        skip,
        take: limit,
        include: {
          invoice: {
            select: {
              id: true,
              invoiceNumber: true,
              invoiceDate: true,
              customer: { select: { name: true } },
              supplier: { select: { name: true } },
              salesOrder: {
                select: { id: true, orderNumber: true, orderDate: true },
              },
            },
          },
          allocations: {
            include: {
              invoice: {
                select: {
                  id: true,
                  invoiceNumber: true,
                  customer: { select: { name: true } },
                  supplier: { select: { name: true } },
                },
              },
            },
          },
          statementLine: { select: { id: true } },
          mpesaTransaction: { select: { id: true } },
        },
        orderBy: { paymentDate: 'desc' },
      }),
      prisma.payment.count({ where }),
    ]);

    const { isPaymentEditable } = await import('../utils/paymentEdit');
    const { isPaymentVoidable, paymentVoidBlockedReason } = await import('../utils/paymentVoid');
    const data = rows.map((p) => {
      const invoiceDate = p.invoice?.invoiceDate ? new Date(p.invoice.invoiceDate) : null;
      const paidOn = new Date(p.paymentDate);
      const paidSameWeekAsInvoice = !!(invoiceDate && isSameLocalWeek(paidOn, invoiceDate));
      const paidSameMonthAsInvoice = !!(invoiceDate && isSameLocalMonth(paidOn, invoiceDate));
      return {
        ...p,
        paidSameWeekAsInvoice,
        paidSameMonthAsInvoice,
        editable:
          isPaymentEditable(p) && !p.statementLine && !p.mpesaTransaction,
        voidable: isPaymentVoidable(p),
        voidBlockedReason: paymentVoidBlockedReason(p),
      };
    });

    res.json({
      success: true,
      data,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      filters: { period: period || null, from: from || null, to: to || null, method: method || null },
    });
  })
);

router.get(
  '/payments/excel',
  authorize('finance:read'),
  validate(paymentListQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { search, period, from, to, method } = getQuery<{
      search?: string;
      period?: PaymentPeriodPreset | PaymentInvoiceTimingPreset;
      from?: string;
      to?: string;
      method?: string;
    }>(req.query);
    const companyId = requireTenantId();
    const where = await buildPaymentWhere(companyId, { search, period, from, to, method });

    const rows = where
      ? await prisma.payment.findMany({
          where,
          take: 5000,
          include: {
            invoice: {
              select: {
                invoiceNumber: true,
                invoiceDate: true,
                customer: { select: { name: true } },
                supplier: { select: { name: true } },
                salesOrder: { select: { orderNumber: true } },
              },
            },
          },
          orderBy: { paymentDate: 'desc' },
        })
      : [];

    const exportRows = rows.map((p) => {
      const invoiceDate = p.invoice?.invoiceDate ? new Date(p.invoice.invoiceDate) : null;
      const paidOn = new Date(p.paymentDate);
      return {
        paymentNumber: p.paymentNumber,
        paymentDate: p.paymentDate,
        amount: Number(p.amount),
        method: p.method,
        reference: p.reference,
        bankReference: p.bankReference,
        invoiceNumber: p.invoice?.invoiceNumber || null,
        partyName: p.invoice?.customer?.name || p.invoice?.supplier?.name || null,
        orderNumber: p.invoice?.salesOrder?.orderNumber || null,
        paidSameWeekAsInvoice: !!(invoiceDate && isSameLocalWeek(paidOn, invoiceDate)),
        paidSameMonthAsInvoice: !!(invoiceDate && isSameLocalMonth(paidOn, invoiceDate)),
      };
    });

    const filterParts = [
      period ? `Period: ${period}` : null,
      from || to ? `Dates: ${from || '…'} to ${to || '…'}` : null,
      method ? `Method: ${method}` : null,
      search ? `Search: ${search}` : null,
      `Rows: ${exportRows.length}`,
    ].filter(Boolean);

    const { ExportService } = await import('../services/export.service');
    const excel = await ExportService.generatePaymentsExcel(exportRows, filterParts.join(' · ') || undefined);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="payments.xlsx"');
    res.send(excel);
  })
);

router.get(
  '/accounts',
  authorize('finance:read'),
  asyncHandler(async (_req: AuthRequest, res: Response) => {
    const accounts = await prisma.account.findMany({
      where: { isActive: true },
      include: { children: true },
      orderBy: { code: 'asc' },
    });
    res.json({ success: true, data: accounts });
  })
);

router.get(
  '/notifications',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const notifications = await prisma.notification.findMany({
      where: { userId: req.user!.id, isRead: false },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    res.json({ success: true, data: notifications });
  })
);

router.patch(
  '/notifications/read-all',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const result = await prisma.notification.updateMany({
      where: { userId: req.user!.id, isRead: false },
      data: { isRead: true },
    });
    res.json({ success: true, data: { marked: result.count } });
  })
);

router.patch(
  '/notifications/:id/read',
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const result = await prisma.notification.updateMany({
      where: { id: getParam(req.params.id), userId: req.user!.id },
      data: { isRead: true },
    });
    if (result.count === 0) {
      throw new AppError('Notification not found', 404);
    }
    res.json({ success: true });
  })
);

router.get(
  '/reports/summary',
  authorize('reports:read'),
  validate(summaryReportQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      startDate?: string;
      endDate?: string;
      qualityStatus?: 'ALL' | 'PASSED' | 'FAILED';
    }>(req.query);
    const data = await ReportsService.getSummaryReport(query);
    res.json({ success: true, data });
  })
);

router.get(
  '/reports/sales/excel',
  authorize('reports:read'),
  validate(salesReportQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      startDate?: string;
      endDate?: string;
      salesPersonId?: string;
      status?: string;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const excel = await ExportService.generateSalesReportExcel(query);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="sales-report.xlsx"');
    res.send(excel);
  })
);

router.get(
  '/reports/sales/pdf',
  authorize('reports:read'),
  validate(salesReportQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      startDate?: string;
      endDate?: string;
      salesPersonId?: string;
      status?: string;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const pdf = await ExportService.generateSalesReportPDF(query);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="sales-report.pdf"');
    res.send(pdf);
  })
);

router.get(
  '/reports/sales-by-person/sales-officers',
  authorize('reports:read'),
  asyncHandler(async (_req: AuthRequest, res: Response) => {
    const { SalespersonReportService } = await import('../services/salesperson-report.service');
    const data = await SalespersonReportService.listSalesOfficers();
    res.json({ success: true, data });
  })
);

router.get(
  '/reports/sales-by-person',
  authorize('reports:read'),
  validate(salesByPersonQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      page: number;
      limit: number;
      salesPersonId?: string;
      startDate?: string;
      endDate?: string;
    }>(req.query);
    const { SalespersonReportService } = await import('../services/salesperson-report.service');
    const data = await SalespersonReportService.getReport(query);
    res.json({ success: true, data, pagination: data.pagination });
  })
);

router.get(
  '/reports/sales-by-person/excel',
  authorize('reports:read'),
  validate(salesByPersonQuerySchema.omit({ page: true, limit: true }), 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      salesPersonId?: string;
      startDate?: string;
      endDate?: string;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const excel = await ExportService.generateSalesByPersonExcel(query);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="sales-by-salesperson.xlsx"'
    );
    res.send(excel);
  })
);

router.get(
  '/reports/sales-by-person/pdf',
  authorize('reports:read'),
  validate(salesByPersonQuerySchema.omit({ page: true, limit: true }), 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      salesPersonId?: string;
      startDate?: string;
      endDate?: string;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const pdf = await ExportService.generateSalesByPersonPDF(query);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="sales-by-salesperson.pdf"');
    res.send(pdf);
  })
);

router.get(
  '/reports/products-sold',
  authorize('reports:read'),
  validate(productsSoldQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      page: number;
      limit: number;
      startDate?: string;
      endDate?: string;
      search?: string;
      productId?: string;
      needsRestockOnly?: boolean;
    }>(req.query);
    const { ProductsSoldReportService } = await import('../services/products-sold-report.service');
    const data = await ProductsSoldReportService.getReport(query);
    res.json({ success: true, data, pagination: data.pagination });
  })
);

router.get(
  '/reports/products-sold/excel',
  authorize('reports:read'),
  validate(productsSoldQuerySchema.omit({ page: true, limit: true }), 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      startDate?: string;
      endDate?: string;
      search?: string;
      productId?: string;
      needsRestockOnly?: boolean;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const excel = await ExportService.generateProductsSoldExcel(query);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="products-sold-statement.xlsx"');
    res.send(excel);
  })
);

router.get(
  '/reports/products-sold/pdf',
  authorize('reports:read'),
  validate(productsSoldQuerySchema.omit({ page: true, limit: true }), 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      startDate?: string;
      endDate?: string;
      search?: string;
      productId?: string;
      needsRestockOnly?: boolean;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const pdf = await ExportService.generateProductsSoldPDF(query);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="products-sold-statement.pdf"');
    res.send(pdf);
  })
);

router.get(
  '/my-sales',
  authorizeAny('sales:read', 'reports:read', 'finance:read'),
  validate(mySalesQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      page: number;
      limit: number;
      salesPersonId?: string;
      from?: string;
      to?: string;
    }>(req.query);

    let salesPersonId = query.salesPersonId || req.user!.id;
    const canViewOthers =
      req.user!.roleName === 'Super Admin' ||
      req.user!.permissions.includes('reports:read') ||
      req.user!.permissions.includes('finance:read');
    if (salesPersonId !== req.user!.id && !canViewOthers) {
      throw new AppError('You can only view your own sales performance', 403);
    }

    const { MySalesService } = await import('../services/my-sales.service');
    const data = await MySalesService.getDashboard({ ...query, salesPersonId });
    res.json({ success: true, data, pagination: data.pagination });
  })
);

router.get(
  '/sales-performance',
  authorize('sales_performance:read'),
  validate(salesPerformanceQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { from, to } = getQuery<{ from?: string; to?: string }>(req.query);
    const { SalesPerformanceService } = await import('../services/sales-performance.service');
    const data = await SalesPerformanceService.getTeamPerformance(from, to);
    res.json({ success: true, data });
  })
);

router.get(
  '/sales-performance/excel',
  authorize('sales_performance:read'),
  validate(salesPerformanceQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { from, to } = getQuery<{ from?: string; to?: string }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const excel = await ExportService.generateSalesPerformanceExcel(from, to);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="sales-performance.xlsx"');
    res.send(excel);
  })
);

router.get(
  '/sales-performance/pdf',
  authorize('sales_performance:read'),
  validate(salesPerformanceQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { from, to } = getQuery<{ from?: string; to?: string }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const pdf = await ExportService.generateSalesPerformancePDF(from, to);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="sales-performance.pdf"');
    res.send(pdf);
  })
);

router.get(
  '/sales-targets',
  authorize('sales:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { year, month } = getQuery<{ year?: number; month?: number }>(req.query);
    const { MySalesService } = await import('../services/my-sales.service');
    const { canManageSalesTargets } = await import('../config/rolePermissions');

    if (
      canManageSalesTargets(req.user!.roleName, req.user!.permissions) ||
      req.user!.permissions.includes('sales_performance:read')
    ) {
      const data = await MySalesService.listTargets(
        year ? Number(year) : undefined,
        month ? Number(month) : undefined
      );
      res.json({ success: true, data });
      return;
    }

    const { isSalesPersonRole } = await import('../config/rolePermissions');
    if (!isSalesPersonRole(req.user!.roleName)) {
      throw new AppError('Sales targets are only available for sales roles', 403);
    }

    const now = new Date();
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
    const y = year ? Number(year) : now.getFullYear();
    const m = month ? Number(month) : now.getMonth() + 1;
    const targetAmount = await MySalesService.getMonthlyTarget(req.user!.id, y, m);
    res.json({
      success: true,
      data: [{
        salesPersonId: req.user!.id,
        name: user ? `${user.firstName} ${user.lastName}`.trim() : req.user!.email,
        email: user?.email || req.user!.email,
        year: y,
        month: m,
        targetAmount,
      }],
    });
  })
);

router.put(
  '/sales-targets',
  requireSalesTargetManager,
  validate(upsertSalesTargetSchema),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { salesPersonId, year, month, targetAmount } = req.body;
    const { MySalesService } = await import('../services/my-sales.service');
    const data = await MySalesService.upsertTarget(salesPersonId, year, month, targetAmount);
    res.json({ success: true, data });
  })
);

router.get(
  '/reports/inventory/excel',
  authorize('reports:read'),
  validate(inventoryReportQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      warehouseId?: string;
      itemType?: 'ALL' | 'PRODUCT' | 'RAW_MATERIAL';
      lowStockOnly?: boolean;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const excel = await ExportService.generateInventoryReportExcel(query);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="inventory-report.xlsx"');
    res.send(excel);
  })
);

router.get(
  '/reports/inventory/pdf',
  authorize('reports:read'),
  validate(inventoryReportQuerySchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      warehouseId?: string;
      itemType?: 'ALL' | 'PRODUCT' | 'RAW_MATERIAL';
      lowStockOnly?: boolean;
    }>(req.query);
    const { ExportService } = await import('../services/export.service');
    const pdf = await ExportService.generateInventoryReportPDF(query);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="inventory-report.pdf"');
    res.send(pdf);
  })
);

const summaryExportHandler =
  (reportType: 'purchase' | 'production' | 'customer' | 'quality', format: 'pdf' | 'excel') =>
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const query = getQuery<{
      startDate?: string;
      endDate?: string;
      qualityStatus?: 'ALL' | 'PASSED' | 'FAILED';
    }>(req.query);
    const summary = await ReportsService.getSummaryReport(query);
    const { ExportService } = await import('../services/export.service');
    const periodLabel = `Period: ${query.startDate || 'start'} to ${query.endDate || 'today'}`;
    if (format === 'pdf') {
      const pdf = await ExportService.generateSummaryReportPDF(reportType, summary, periodLabel);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${reportType}-report.pdf"`);
      res.send(pdf);
    } else {
      const excel = await ExportService.generateSummaryReportExcel(reportType, summary);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${reportType}-report.xlsx"`);
      res.send(excel);
    }
  });

router.get('/reports/purchase/pdf', authorize('reports:read'), validate(summaryReportQuerySchema, 'query'), summaryExportHandler('purchase', 'pdf'));
router.get('/reports/purchase/excel', authorize('reports:read'), validate(summaryReportQuerySchema, 'query'), summaryExportHandler('purchase', 'excel'));
router.get('/reports/production/pdf', authorize('reports:read'), validate(summaryReportQuerySchema, 'query'), summaryExportHandler('production', 'pdf'));
router.get('/reports/production/excel', authorize('reports:read'), validate(summaryReportQuerySchema, 'query'), summaryExportHandler('production', 'excel'));
router.get('/reports/customer/pdf', authorize('reports:read'), validate(summaryReportQuerySchema, 'query'), summaryExportHandler('customer', 'pdf'));
router.get('/reports/customer/excel', authorize('reports:read'), validate(summaryReportQuerySchema, 'query'), summaryExportHandler('customer', 'excel'));
router.get('/reports/quality/pdf', authorize('reports:read'), validate(summaryReportQuerySchema, 'query'), summaryExportHandler('quality', 'pdf'));
router.get('/reports/quality/excel', authorize('reports:read'), validate(summaryReportQuerySchema, 'query'), summaryExportHandler('quality', 'excel'));

router.get(
  '/journal-entries',
  authorize('finance:read'),
  validate(paginationSchema, 'query'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { page, limit, search } = getQuery<{ page: number; limit: number; search?: string }>(
      req.query
    );
    const skip = (page - 1) * limit;

    const where: Prisma.JournalEntryWhereInput = search
      ? {
          OR: [
            { entryNumber: { contains: search } },
            { description: { contains: search } },
            { reference: { contains: search } },
          ],
        }
      : {};

    const [rows, total] = await Promise.all([
      prisma.journalEntry.findMany({
        where,
        skip,
        take: limit,
        include: { lines: { include: { account: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.journalEntry.count({ where }),
    ]);

    const invoiceIds = [
      ...new Set(
        rows
          .filter((row) => row.sourceType === 'INVOICE' && row.sourceId)
          .map((row) => row.sourceId as string)
      ),
    ];
    const invoices = invoiceIds.length
      ? await prisma.invoice.findMany({
          where: { id: { in: invoiceIds }, companyId: requireTenantId() },
          select: {
            id: true,
            invoiceNumber: true,
            type: true,
            totalAmount: true,
            status: true,
            customer: { select: { name: true } },
            supplier: { select: { name: true } },
          },
        })
      : [];
    const invoiceById = new Map(invoices.map((inv) => [inv.id, inv]));

    const data = rows.map((row) => ({
      ...row,
      invoice:
        row.sourceType === 'INVOICE' && row.sourceId
          ? invoiceById.get(row.sourceId) || null
          : null,
    }));

    res.json({
      success: true,
      data,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  })
);

router.post(
  '/journal-entries',
  authorize('finance:create'),
  validate(createJournalEntrySchema),
  auditLog('finance', 'create', 'journal_entry'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { date, description, reference, invoiceId, lines } = req.body;
    const { AccountingService } = await import('../services/accounting.service');
    const companyId = requireTenantId();

    let sourceType = 'MANUAL';
    let sourceId: string | undefined;
    let resolvedReference = reference as string | undefined;

    if (invoiceId) {
      const invoice = await prisma.invoice.findFirst({
        where: { id: invoiceId, companyId },
        select: { id: true, invoiceNumber: true },
      });
      if (!invoice) throw new AppError('Invoice not found', 404);
      sourceType = 'INVOICE';
      sourceId = invoice.id;
      if (!resolvedReference?.trim()) {
        resolvedReference = invoice.invoiceNumber;
      }
    }

    const entry = await prisma.$transaction(async (tx) =>
      AccountingService.createJournalEntry(tx, {
        date: date ? new Date(date) : new Date(),
        description,
        reference: resolvedReference,
        sourceType,
        sourceId,
        lines: lines.map(
          (line: { accountId: string; debit: number; credit: number; description?: string }) => ({
            accountId: line.accountId,
            debit: line.debit,
            credit: line.credit,
            description: line.description,
          })
        ),
      })
    );

    res.status(201).json({ success: true, data: entry });
  })
);

async function loadFinanceModuleReport(req: AuthRequest, reportId: string) {
  const { FinanceModuleReportsService, parseModuleReportQuery } = await import(
    '../services/finance-module-reports.service'
  );
  const opts = parseModuleReportQuery({
    start: typeof req.query.start === 'string' ? req.query.start : undefined,
    end: typeof req.query.end === 'string' ? req.query.end : undefined,
    asOf: typeof req.query.asOf === 'string' ? req.query.asOf : undefined,
    accountCode: typeof req.query.accountCode === 'string' ? req.query.accountCode : undefined,
  });
  return FinanceModuleReportsService.run(reportId, opts);
}

router.get(
  '/reports/module/:reportId',
  authorizeAny('finance:read', 'reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const reportId = getParam(req.params.reportId);
    const data = await loadFinanceModuleReport(req, reportId);
    res.json({ success: true, data });
  })
);

router.get(
  '/reports/module/:reportId/excel',
  authorizeAny('finance:read', 'reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const reportId = getParam(req.params.reportId);
    const data = await loadFinanceModuleReport(req, reportId);
    const { ExportService } = await import('../services/export.service');
    const excel = await ExportService.generateFinanceModuleReportExcel(data);
    const safeName = reportId.replace(/[^a-z0-9-]+/gi, '-');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.xlsx"`);
    res.send(excel);
  })
);

router.get(
  '/reports/module/:reportId/pdf',
  authorizeAny('finance:read', 'reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const reportId = getParam(req.params.reportId);
    const data = await loadFinanceModuleReport(req, reportId);
    const { ExportService } = await import('../services/export.service');
    const pdf = await ExportService.generateFinanceModuleReportPDF(data);
    const safeName = reportId.replace(/[^a-z0-9-]+/gi, '-');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.pdf"`);
    res.send(pdf);
  })
);

router.get(
  '/reports/trial-balance',
  authorize('reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { AccountingService } = await import('../services/accounting.service');
    const asOf = req.query.asOf ? new Date(String(req.query.asOf)) : undefined;
    const data = await AccountingService.getTrialBalance(asOf);
    res.json({ success: true, data });
  })
);

router.get(
  '/reports/general-ledger/:accountCode',
  authorize('reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { AccountingService } = await import('../services/accounting.service');
    const start = req.query.start ? new Date(String(req.query.start)) : undefined;
    const end = req.query.end ? new Date(String(req.query.end)) : undefined;
    const data = await AccountingService.getGeneralLedger(getParam(req.params.accountCode), start, end);
    res.json({ success: true, data });
  })
);

router.get(
  '/reports/profit-loss',
  authorize('reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { FinancialReportsService } = await import('../services/financial-reports.service');
    const start = req.query.start ? new Date(String(req.query.start)) : undefined;
    const end = req.query.end ? new Date(String(req.query.end)) : undefined;
    const data = await FinancialReportsService.getProfitAndLoss(start, end);
    res.json({ success: true, data });
  })
);

router.get(
  '/reports/balance-sheet',
  authorize('reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { FinancialReportsService } = await import('../services/financial-reports.service');
    const asOf = req.query.asOf ? new Date(String(req.query.asOf)) : undefined;
    const data = await FinancialReportsService.getBalanceSheet(asOf);
    res.json({ success: true, data });
  })
);

router.get(
  '/reports/cash-flow',
  authorize('reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { FinancialReportsService } = await import('../services/financial-reports.service');
    const months = req.query.months ? parseInt(String(req.query.months), 10) : 6;
    const data = await FinancialReportsService.getCashFlow(months);
    res.json({ success: true, data });
  })
);

router.get(
  '/reports/vat',
  authorize('reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { FinancialReportsService } = await import('../services/financial-reports.service');
    const start = req.query.start ? new Date(String(req.query.start)) : undefined;
    const end = req.query.end ? new Date(String(req.query.end)) : undefined;
    const data = await FinancialReportsService.getVatReport(start, end);
    res.json({ success: true, data });
  })
);

router.get(
  '/bank-reconciliation',
  authorize('finance:read'),
  asyncHandler(async (_req: AuthRequest, res: Response) => {
    const data = await BankReconciliationService.getReport();
    res.json({ success: true, data });
  })
);

router.post(
  '/bank-statements/import',
  authorize('finance:update'),
  auditLog('finance', 'create', 'bank_statement'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { csvText, pdfBase64, periodStart, periodEnd, openingBalance, closingBalance, bankAccountCode, notes } =
      req.body as {
        csvText?: string;
        pdfBase64?: string;
        periodStart: string;
        periodEnd: string;
        openingBalance?: number;
        closingBalance?: number;
        bankAccountCode?: string;
        notes?: string;
      };

    if ((!csvText && !pdfBase64) || !periodStart || !periodEnd) {
      throw new AppError('Provide csvText or pdfBase64, plus periodStart and periodEnd', 400);
    }

    const statement = await BankReconciliationService.importStatement({
      csvText,
      pdfBase64,
      periodStart: new Date(periodStart),
      periodEnd: new Date(periodEnd),
      openingBalance,
      closingBalance,
      bankAccountCode,
      notes,
    });

    res.status(201).json({ success: true, data: statement });
  })
);

router.post(
  '/bank-reconciliation/auto-match/:statementId',
  authorize('finance:update'),
  auditLog('finance', 'update', 'bank_statement'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const result = await BankReconciliationService.autoMatchPayments(getParam(req.params.statementId));
    res.json({ success: true, data: result });
  })
);

router.post(
  '/invoices/:id/submit-etims',
  authorize('finance:update'),
  auditLog('finance', 'update', 'invoice'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const invoice = await prisma.$transaction(async (tx) =>
      KraEtimsService.submitInvoice(getParam(req.params.id), tx)
    );
    res.json({ success: true, data: invoice });
  })
);

router.get(
  '/reports/vat-itax-export',
  authorize('reports:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const start = req.query.start
      ? new Date(String(req.query.start))
      : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const end = req.query.end ? new Date(String(req.query.end)) : new Date();
    const data = await KraEtimsService.generateVatItaxExport(start, end);
    res.json({ success: true, data });
  })
);

router.post(
  '/kra/validate-pin',
  authorize('finance:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { taxPin } = req.body as { taxPin?: string };
    if (!taxPin) throw new AppError('taxPin is required', 400);
    const data = await KraEtimsService.validatePin(taxPin);
    res.json({ success: true, data });
  })
);

router.get(
  '/payments/:id',
  authorize('finance:read'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const id = getParam(req.params.id);
    const payment = await prisma.payment.findUnique({
      where: { id },
      include: {
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            invoiceDate: true,
            totalAmount: true,
            paidAmount: true,
            status: true,
            type: true,
            customer: { select: { id: true, name: true } },
            supplier: { select: { id: true, name: true } },
          },
        },
        allocations: {
          include: {
            invoice: {
              select: {
                id: true,
                invoiceNumber: true,
                invoiceDate: true,
                totalAmount: true,
                paidAmount: true,
                status: true,
                type: true,
                customer: { select: { id: true, name: true } },
                supplier: { select: { id: true, name: true } },
              },
            },
          },
        },
        statementLine: { select: { id: true } },
        mpesaTransaction: { select: { id: true } },
      },
    });
    if (!payment) throw new AppError('Payment not found', 404);

    const { creditedAmountForInvoice, withInvoiceBalances } = await import('../utils/invoiceBalance');
    const allocationRows =
      payment.allocations.length > 0
        ? payment.allocations
        : payment.invoice
          ? [
              {
                id: payment.id,
                paymentId: payment.id,
                invoiceId: payment.invoice.id,
                amount: payment.amount,
                createdAt: payment.createdAt,
                invoice: payment.invoice,
              },
            ]
          : [];

    const allocations = await Promise.all(
      allocationRows.map(async (row) => {
        const inv = row.invoice;
        const credited =
          inv.type === 'SALES' ? await creditedAmountForInvoice(prisma, inv.id) : 0;
        return {
          ...row,
          invoice: withInvoiceBalances(inv, credited),
        };
      })
    );

    const { isPaymentEditable, paymentEditBlockedReason } = await import('../utils/paymentEdit');
    const { isPaymentVoidable, paymentVoidBlockedReason } = await import('../utils/paymentVoid');
    const editBlockedReason =
      paymentEditBlockedReason(payment) ||
      (payment.statementLine
        ? 'This payment is linked to a bank statement line. Unmatch it before editing.'
        : payment.mpesaTransaction
          ? 'This payment is linked to an M-Pesa transaction and cannot be edited here.'
          : null);

    res.json({
      success: true,
      data: {
        ...payment,
        allocations,
        editable: isPaymentEditable(payment) && !payment.statementLine && !payment.mpesaTransaction,
        editBlockedReason,
        voidable: isPaymentVoidable(payment),
        voidBlockedReason: paymentVoidBlockedReason(payment),
      },
    });
  })
);

router.post(
  '/payments/:id/void',
  authorize('finance:update'),
  validate(voidPaymentSchema),
  auditLog('finance', 'void', 'payment'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const id = getParam(req.params.id);
    const { voidReason } = req.body as { voidReason: string };

    const payment = await prisma.$transaction(async (tx) =>
      FinancePaymentService.voidPayment(tx, id, {
        voidReason,
        voidedById: req.user!.id,
      })
    );

    res.json({ success: true, data: payment, message: 'Payment voided' });
  })
);

router.patch(
  '/payments/:id',
  authorize('finance:update'),
  validate(updatePaymentSchema),
  auditLog('finance', 'update', 'payment'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const id = getParam(req.params.id);
    const { paymentDate, method, reference, notes, adjustmentReason, allocations } = req.body;

    const payment = await prisma.$transaction(async (tx) =>
      FinancePaymentService.updatePayment(tx, id, {
        paymentDate,
        method,
        reference,
        notes,
        adjustmentReason,
        allocations,
      })
    );

    res.json({ success: true, data: payment });
  })
);

router.patch(
  '/payments/:id/reconcile',
  authorize('finance:update'),
  auditLog('finance', 'update', 'payment'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const { bankReference } = req.body;
    const payment = await prisma.payment.update({
      where: { id: getParam(req.params.id) },
      data: {
        isReconciled: true,
        reconciledAt: new Date(),
        bankReference: bankReference || undefined,
        reconciledById: req.user!.id,
      },
    });
    res.json({ success: true, data: payment });
  })
);

router.patch(
  '/payments/:id/unreconcile',
  authorize('finance:update'),
  auditLog('finance', 'update', 'payment'),
  asyncHandler(async (req: AuthRequest, res: Response) => {
    const paymentId = getParam(req.params.id);
    await prisma.$transaction(async (tx) => {
      await tx.bankStatementLine.updateMany({
        where: { matchedPaymentId: paymentId },
        data: { matchStatus: 'UNMATCHED', matchedPaymentId: null },
      });
      await tx.payment.update({
        where: { id: paymentId },
        data: {
          isReconciled: false,
          reconciledAt: null,
          reconciledById: null,
        },
      });
    });
    const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
    res.json({ success: true, data: payment });
  })
);

export default router;
