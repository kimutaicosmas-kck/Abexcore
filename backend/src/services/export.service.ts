import PDFDocument from 'pdfkit';
import ExcelJS from 'exceljs';
import path from 'path';
import fs from 'fs';
import { config } from '../config';
import prisma from '../config/database';
import { AppError } from '../middleware/errorHandler';
import { requireTenantId } from '../utils/tenant';
import { isLowStock } from '../utils/stock';
import {
  DOC_BLUE,
  PAGE_LEFT,
  PAGE_WIDTH,
  resolveCompanyDocHeader,
  drawAmazonStyleHeader,
  drawPartyAndRefs,
  drawInstructionLine,
  drawDocTable,
  drawSignatureBlock,
  drawMoneyTotals,
  ensureDocSpace,
  type CompanyDocHeader,
} from '../utils/documentTemplate';
import {
  isChekimaDocCompany,
  renderChekimaPdf,
  chekimaProductLineLabel,
  type ChekimaDocLine,
  type ChekimaDocInput,
} from '../utils/chekimaDocumentTemplate';
import type {
  CustomerStatementResult,
  CustomerBalanceSummaryResult,
  CustomerAgingReportResult,
  VatCustomerReportResult,
} from './customerStatement.service';
import type { VendorStatementResult } from './vendorStatement.service';

type InvoiceWithRelations = Awaited<ReturnType<typeof ExportService.getInvoice>>;

const LOGO_EXCEL_SIZE = 88;
/** Space below the last table segment for totals, notes, and signature lines. */
const SIGNATURE_BLOCK_H = 72;

function tableClosingHeight(totalLines: number, hasNotes = false): number {
  return totalLines * 14 + 16 + (hasNotes ? 36 : 0) + SIGNATURE_BLOCK_H;
}

function invoiceDocumentPresentation(type: string) {
  if (type === 'CREDIT_NOTE') {
    return {
      headerBadge: 'CREDIT NOTE',
      chekimaTitle: 'Credit Note',
      displayType: 'Credit note',
      numberLabel: 'Credit Note No.',
      instruction: 'The following credit is issued to your account as indicated below.',
      signatureInstruction:
        'This credit note reduces the balance owing on the referenced sales invoice.',
      showPaybill: false,
      excelSubtitle: 'Credit Note',
      worksheetName: 'Credit Note',
    };
  }
  if (type === 'DEBIT_NOTE') {
    return {
      headerBadge: 'DEBIT NOTE',
      chekimaTitle: 'Debit Note',
      displayType: 'Debit note',
      numberLabel: 'Debit Note No.',
      instruction: 'The following additional charge is raised as indicated below.',
      signatureInstruction: 'Please acknowledge receipt of this debit note.',
      showPaybill: false,
      excelSubtitle: 'Debit Note',
      worksheetName: 'Debit Note',
    };
  }
  if (type === 'PURCHASE') {
    return {
      headerBadge: 'PURCHASE INVOICE',
      chekimaTitle: 'Purchase Invoice',
      displayType: 'Purchase invoice',
      numberLabel: 'Invoice No.',
      instruction: 'Please confirm receipt of the following supplies.',
      signatureInstruction: 'Please confirm receipt of the following supplies.',
      showPaybill: false,
      excelSubtitle: 'Purchase Invoice',
      worksheetName: 'Invoice',
    };
  }
  return {
    headerBadge: 'INVOICE',
    chekimaTitle: 'Invoice',
    displayType: 'Sales invoice',
    numberLabel: 'Invoice No.',
    instruction: 'Please receive the following goods in good order and condition',
    signatureInstruction: 'Please receive the following goods in good order and condition.',
    showPaybill: true,
    excelSubtitle: 'Tax Invoice',
    worksheetName: 'Invoice',
  };
}

function money2(n: number) {
  return Number(n || 0).toLocaleString('en-KE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function personName(user?: { firstName?: string | null; lastName?: string | null } | null) {
  if (!user) return undefined;
  const name = `${user.firstName || ''} ${user.lastName || ''}`.trim();
  return name || undefined;
}

function pickPrimaryContact(
  contacts?: { name: string; isPrimary: boolean }[] | null
): string | undefined {
  if (!contacts?.length) return undefined;
  return contacts.find((c) => c.isPrimary)?.name || contacts[0]?.name;
}

function customerAddressLine(customer?: {
  address?: string | null;
  city?: string | null;
} | null) {
  return [customer?.address, customer?.city].filter(Boolean).join(', ') || undefined;
}

function lineDiscountSummary(
  items: { quantity: number | { toNumber?: () => number }; unitPrice: unknown; discount?: unknown; totalPrice: unknown }[]
) {
  let gross = 0;
  let after = 0;
  for (const item of items) {
    const qty = Number(item.quantity);
    const unit = Number(item.unitPrice);
    const total = Number(item.totalPrice);
    gross += qty * unit;
    after += total;
  }
  const discountAmount = Math.max(0, Math.round(gross - after));
  const discountPercent = gross > 0 ? (discountAmount / gross) * 100 : 0;
  return { discountAmount, discountPercent };
}

type DocMoneyLine = { label: string; value: string; bold?: boolean };

function buildCustomerDocMoneyTotals(opts: {
  items: Parameters<typeof lineDiscountSummary>[0];
  subtotal: number;
  taxAmount: number;
  totalAmount: number;
  vatRate: number;
  money: (n: number) => string;
  extra?: DocMoneyLine[];
}): DocMoneyLine[] {
  const { discountAmount, discountPercent } = lineDiscountSummary(opts.items);
  const payable = Number(opts.totalAmount);
  const lines: DocMoneyLine[] = [];
  if (discountAmount >= 1) {
    lines.push({
      label: 'Total Amount',
      value: `KES ${opts.money(payable + discountAmount)}`,
    });
    lines.push({
      label: 'Less Discount',
      value: `${discountPercent.toFixed(2)}% | KES ${opts.money(discountAmount)}`,
    });
    lines.push({ label: 'After Discount', value: `KES ${opts.money(payable)}` });
  } else {
    lines.push({ label: 'Subtotal', value: `KES ${opts.money(Number(opts.subtotal))}` });
  }
  lines.push({
    label: `VAT (${opts.vatRate}%)`,
    value: `KES ${opts.money(Number(opts.taxAmount))}`,
  });
  lines.push({ label: 'Amount Payable', value: `KES ${opts.money(payable)}`, bold: true });
  if (opts.extra?.length) lines.push(...opts.extra);
  return lines;
}

function moneyTotalsLineCount(items: Parameters<typeof lineDiscountSummary>[0], extra = 0): number {
  const { discountAmount } = lineDiscountSummary(items);
  const base = discountAmount >= 1 ? 5 : 3;
  return base + extra;
}

function addExcelCompanyLetterhead(
  workbook: ExcelJS.Workbook,
  sheet: ExcelJS.Worksheet,
  company: CompanyDocHeader,
  title: string,
  mergeToCol = 'G',
  options?: { showPaybill?: boolean }
): number {
  workbook.creator = company.name;
  sheet.mergeCells(`A1:${mergeToCol}1`);
  sheet.getCell('A1').value = title;
  sheet.getCell('A1').font = { bold: true, size: 14, color: { argb: 'FF1E6BB8' } };
  sheet.getCell('A2').value = company.addressLine || '';
  sheet.getCell('A3').value = company.contactLine || '';
  const showPaybill = options?.showPaybill === true && !!company.paybillNumber;
  if (showPaybill) {
    sheet.getCell('A4').value = `Lipa na M-Pesa Paybill: ${company.paybillNumber}${
      company.accountNumber ? ` · Acc: ${company.accountNumber}` : ''
    }`;
    sheet.getCell('A5').value = `Generated: ${new Date().toLocaleString('en-KE')}`;
  } else {
    sheet.getCell('A4').value = `Generated: ${new Date().toLocaleString('en-KE')}`;
  }

  if (company.logoPng) {
    const imageId = workbook.addImage({
      buffer: company.logoPng as unknown as ExcelJS.Buffer,
      extension: 'png',
    });
    sheet.addImage(imageId, {
      tl: { col: 0, row: 0 },
      ext: { width: LOGO_EXCEL_SIZE, height: LOGO_EXCEL_SIZE },
    });
    sheet.getRow(1).height = 66;
    sheet.getCell('A1').alignment = { vertical: 'middle', indent: 12 };
  }

  return showPaybill ? 6 : 5;
}

export class ExportService {
  static async getInvoice(id: string) {
    const invoice = await prisma.invoice.findFirst({
      where: { id, companyId: requireTenantId() },
      include: {
        customer: { include: { contacts: { select: { name: true, isPrimary: true } } } },
        supplier: true,
        items: true,
        payments: true,
        createdBy: { select: { firstName: true, lastName: true } },
        salesOrder: {
          include: {
            salesPerson: { select: { firstName: true, lastName: true } },
            createdBy: { select: { firstName: true, lastName: true } },
          },
        },
        originalInvoice: { select: { id: true, invoiceNumber: true } },
      },
    });
    if (!invoice) throw new AppError('Invoice not found', 404);
    return invoice;
  }

  static async generateInvoicePDF(invoice: NonNullable<InvoiceWithRelations>): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(invoice.companyId);
    const { vatRate } = company;
    const presentation = invoiceDocumentPresentation(invoice.type);
    const money = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

    const { creditedAmountForInvoice, computeInvoiceBalanceDue } = await import('../utils/invoiceBalance');
    const credited =
      invoice.type === 'SALES' ? await creditedAmountForInvoice(prisma, invoice.id) : 0;
    const balanceDue = computeInvoiceBalanceDue(invoice, credited);

    if (
      (invoice.type === 'SALES' || invoice.type === 'CREDIT_NOTE') &&
      isChekimaDocCompany(company.slug)
    ) {
      const customer = invoice.customer;
      const preparedBy = personName(
        invoice.createdBy || invoice.salesOrder?.salesPerson || invoice.salesOrder?.createdBy
      );
      const lines: ChekimaDocLine[] = invoice.items.map((item) => ({
        item: item.description,
        qty: money2(Number(item.quantity)),
        rate: money2(Number(item.unitPrice)),
        amount: money2(Number(item.totalPrice)),
      }));
      const chekimaRefs =
        invoice.type === 'CREDIT_NOTE'
          ? [
              { label: 'Date', value: invoice.invoiceDate.toLocaleDateString('en-KE') },
              { label: 'Credit Note No.', value: invoice.invoiceNumber },
              {
                label: 'Original Invoice',
                value: invoice.originalInvoice?.invoiceNumber || '—',
              },
            ]
          : [
              { label: 'Date', value: invoice.invoiceDate.toLocaleDateString('en-KE') },
              { label: 'Invoice No.', value: invoice.invoiceNumber },
              { label: 'Order / LPO', value: invoice.customerPoNumber || '—' },
            ];
      const chekimaDocTitle: ChekimaDocInput['docTitle'] =
        invoice.type === 'CREDIT_NOTE' ? 'Credit Note' : 'Invoice';
      return renderChekimaPdf({
        company,
        docTitle: chekimaDocTitle,
        docNo: invoice.invoiceNumber,
        docDate: invoice.invoiceDate,
        customerName: customer?.name || '-',
        customerAddress: customerAddressLine(customer),
        customerPhone: customer?.phone || undefined,
        customerEmail: customer?.email || undefined,
        contactPerson: pickPrimaryContact(customer?.contacts),
        description: invoice.notes?.trim() || undefined,
        lines,
        taxAmount: Number(invoice.taxAmount),
        totalAmount: Number(invoice.totalAmount),
        paidAmount: Number(invoice.paidAmount),
        balanceDue: invoice.type === 'CREDIT_NOTE' ? Number(invoice.totalAmount) : balanceDue,
        vatRate,
        preparedBy,
        authorizedBy: preparedBy,
        refs: chekimaRefs,
      });
    }

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const party = invoice.customer || invoice.supplier;
      const location = [
        party && 'address' in party ? party.address : null,
        party && 'city' in party ? party.city : null,
      ]
        .filter(Boolean)
        .join(', ');
      const phone =
        party && 'phone' in party && party.phone ? `Tel: ${party.phone}` : null;
      const partyAddress = [location, phone].filter(Boolean).join(', ');

      let y = drawAmazonStyleHeader(doc, company, presentation.headerBadge, {
        showPaybill: presentation.showPaybill,
      });
      const refRows =
        invoice.type === 'CREDIT_NOTE'
          ? [
              { label: 'Date', value: invoice.invoiceDate.toLocaleDateString('en-KE') },
              { label: presentation.numberLabel, value: invoice.invoiceNumber },
              {
                label: 'Original Invoice',
                value: invoice.originalInvoice?.invoiceNumber || '—',
              },
            ]
          : [
              { label: 'Date', value: invoice.invoiceDate.toLocaleDateString('en-KE') },
              { label: presentation.numberLabel, value: invoice.invoiceNumber },
              {
                label: invoice.type === 'SALES' ? 'Order / LPO' : 'Due date',
                value:
                  invoice.type === 'SALES'
                    ? invoice.customerPoNumber || '—'
                    : invoice.dueDate
                      ? invoice.dueDate.toLocaleDateString('en-KE')
                      : '—',
              },
            ];
      y = drawPartyAndRefs(doc, y, party?.name || 'N/A', partyAddress, refRows);

      y = drawInstructionLine(doc, y, presentation.instruction);

      const rows = invoice.items.map((item) => ({
        qty: String(Number(item.quantity)),
        description: item.description,
        unit: money(Number(item.unitPrice)),
        total: money(Number(item.totalPrice)),
      }));

      const isCreditNote = invoice.type === 'CREDIT_NOTE';
      const totalLines = isCreditNote ? 3 : credited > 0.009 ? 6 : 5;
      const closingH = tableClosingHeight(totalLines, Boolean(invoice.notes));
      y = drawDocTable(
        doc,
        y,
        [
          { key: 'qty', label: 'Qty', width: 50, align: 'center' },
          { key: 'description', label: 'Description', width: 265 },
          { key: 'unit', label: 'Unit Price', width: 92, align: 'right' },
          { key: 'total', label: 'Amount', width: 92, align: 'right' },
        ],
        rows,
        {
          minBodyRows: 3,
          footerLeft: 'E.& O.E',
          footerCenter: `No. ${invoice.invoiceNumber}`,
          closingBlockHeight: closingH,
        }
      );

      y = ensureDocSpace(doc, y, closingH);
      y = drawMoneyTotals(
        doc,
        y,
        isCreditNote
          ? [
              { label: 'Subtotal', value: `KES ${money(Number(invoice.subtotal))}` },
              { label: `VAT (${vatRate}%)`, value: `KES ${money(Number(invoice.taxAmount))}` },
              {
                label: 'Credit amount',
                value: `KES ${money(Number(invoice.totalAmount))}`,
                bold: true,
              },
            ]
          : [
              { label: 'Subtotal', value: `KES ${money(Number(invoice.subtotal))}` },
              { label: `VAT (${vatRate}%)`, value: `KES ${money(Number(invoice.taxAmount))}` },
              { label: 'Total', value: `KES ${money(Number(invoice.totalAmount))}`, bold: true },
              { label: 'Paid', value: `KES ${money(Number(invoice.paidAmount))}` },
              ...(credited > 0.009
                ? [{ label: 'Credited (returns)', value: `KES ${money(credited)}` }]
                : []),
              {
                label: 'Balance due',
                value: `KES ${money(balanceDue)}`,
                bold: true,
              },
            ]
      );

      if (invoice.notes) {
        doc.font('Helvetica').fontSize(8).fillColor(company.primaryColor || DOC_BLUE).text(`Notes: ${invoice.notes}`, PAGE_LEFT, y, {
          width: PAGE_WIDTH,
          lineBreak: true,
        });
        y = doc.y + 10;
      }

      drawSignatureBlock(doc, y + 8, {
        instruction: presentation.signatureInstruction,
        confirmLabel: 'Confirmed by:',
        receiveLabel: 'Received by:',
      });

      doc.end();
    });
  }

  static async getSalesQuotation(id: string) {
    const quotation = await prisma.salesQuotation.findFirst({
      where: { id, companyId: requireTenantId() },
      include: {
        customer: { include: { contacts: { select: { name: true, isPrimary: true } } } },
        items: { include: { product: { select: { id: true, name: true, sku: true } } } },
        createdBy: { select: { firstName: true, lastName: true } },
      },
    });
    if (!quotation) throw new AppError('Quotation not found', 404);
    return quotation;
  }

  static async generateQuotationPDF(
    quotation: NonNullable<Awaited<ReturnType<typeof ExportService.getSalesQuotation>>>
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(quotation.companyId);
    const { vatRate } = company;
    const money = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

    if (isChekimaDocCompany(company.slug)) {
      const customer = quotation.customer;
      const preparedBy = personName(quotation.createdBy);
      const { discountAmount, discountPercent } = lineDiscountSummary(quotation.items);
      const lines: ChekimaDocLine[] = quotation.items.map((item) => {
        const product = item.product;
        return {
          item: chekimaProductLineLabel(product),
          qty: money2(Number(item.quantity)),
          rate: money2(Number(item.unitPrice)),
          amount: money2(Number(item.totalPrice)),
        };
      });
      return renderChekimaPdf({
        company,
        docTitle: 'Quotation',
        docNo: quotation.quotationNo,
        docDate: quotation.createdAt,
        customerName: customer?.name || '-',
        customerAddress: customerAddressLine(customer),
        customerPhone: customer?.phone || undefined,
        customerEmail: customer?.email || undefined,
        contactPerson: pickPrimaryContact(customer?.contacts),
        description: quotation.notes?.trim() || undefined,
        lines,
        taxAmount: Number(quotation.taxAmount),
        totalAmount: Number(quotation.totalAmount),
        discountAmount,
        discountPercent,
        vatRate,
        preparedBy,
        authorizedBy: preparedBy,
        refs: [
          {
            label: 'Date',
            value: quotation.createdAt
              ? quotation.createdAt.toLocaleDateString('en-KE')
              : new Date().toLocaleDateString('en-KE'),
          },
          { label: 'Quote No.', value: quotation.quotationNo },
          {
            label: 'Valid until',
            value: quotation.validUntil
              ? quotation.validUntil.toLocaleDateString('en-KE')
              : '—',
          },
        ],
        terms: quotation.validUntil
          ? `Prices valid until ${quotation.validUntil.toLocaleDateString('en-KE')} unless withdrawn earlier.`
          : undefined,
      });
    }

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const customer = quotation.customer;
      const partyAddress = [customer?.address, customer?.city, customer?.phone]
        .filter(Boolean)
        .join(', ');

      let y = drawAmazonStyleHeader(doc, company, 'QUOTATION', { showPaybill: true });
      y = drawPartyAndRefs(doc, y, customer?.name || 'N/A', partyAddress, [
        {
          label: 'Date',
          value: quotation.createdAt
            ? quotation.createdAt.toLocaleDateString('en-KE')
            : new Date().toLocaleDateString('en-KE'),
        },
        { label: 'Quote No.', value: quotation.quotationNo },
        {
          label: 'Valid until',
          value: quotation.validUntil
            ? quotation.validUntil.toLocaleDateString('en-KE')
            : '—',
        },
      ]);

      y = drawInstructionLine(
        doc,
        y,
        'We are pleased to quote the following goods and prices'
      );

      const rows = quotation.items.map((item) => {
        const product = item.product;
        const description = product
          ? [product.sku, product.name].filter(Boolean).join(' — ')
          : 'Item';
        return {
          qty: String(Number(item.quantity)),
          description,
          unit: money(Number(item.unitPrice)),
          total: money(Number(item.totalPrice)),
        };
      });

      const closingH = tableClosingHeight(
        moneyTotalsLineCount(quotation.items),
        Boolean(quotation.notes)
      );
      y = drawDocTable(
        doc,
        y,
        [
          { key: 'qty', label: 'Qty', width: 50, align: 'center' },
          { key: 'description', label: 'Description', width: 265 },
          { key: 'unit', label: 'Unit Price', width: 92, align: 'right' },
          { key: 'total', label: 'Amount', width: 92, align: 'right' },
        ],
        rows,
        {
          minBodyRows: 3,
          footerLeft: 'E.& O.E',
          footerCenter: `No. ${quotation.quotationNo}`,
          closingBlockHeight: closingH,
        }
      );

      y = ensureDocSpace(doc, y, closingH);
      y = drawMoneyTotals(
        doc,
        y,
        buildCustomerDocMoneyTotals({
          items: quotation.items,
          subtotal: Number(quotation.subtotal),
          taxAmount: Number(quotation.taxAmount),
          totalAmount: Number(quotation.totalAmount),
          vatRate,
          money,
        })
      );

      if (quotation.notes) {
        doc.font('Helvetica').fontSize(8).fillColor(company.primaryColor || DOC_BLUE).text(`Notes: ${quotation.notes}`, PAGE_LEFT, y, {
          width: PAGE_WIDTH,
        });
        y = doc.y + 10;
      }

      drawSignatureBlock(doc, y + 8, {
        instruction: 'Prices are valid until the date shown above unless withdrawn earlier.',
        confirmLabel: 'Prepared by:',
        receiveLabel: 'Accepted by:',
      });

      doc.end();
    });
  }

  static async getSalesOrder(id: string) {
    const order = await prisma.salesOrder.findFirst({
      where: { id, companyId: requireTenantId() },
      include: {
        customer: { include: { contacts: { select: { name: true, isPrimary: true } } } },
        items: { include: { product: { select: { id: true, name: true, sku: true } } } },
        salesPerson: { select: { firstName: true, lastName: true } },
        createdBy: { select: { firstName: true, lastName: true } },
      },
    });
    if (!order) throw new AppError('Sales order not found', 404);
    return order;
  }

  static async generateSalesOrderPDF(
    order: NonNullable<Awaited<ReturnType<typeof ExportService.getSalesOrder>>>
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(order.companyId);
    const { vatRate } = company;
    const money = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    const preparedBy = personName(order.salesPerson || order.createdBy);
    const customer = order.customer;

    if (isChekimaDocCompany(company.slug)) {
      const { discountAmount, discountPercent } = lineDiscountSummary(order.items);
      const lines: ChekimaDocLine[] = order.items.map((item) => {
        const product = item.product;
        return {
          item: chekimaProductLineLabel(product),
          qty: money2(Number(item.quantity)),
          rate: money2(Number(item.unitPrice)),
          amount: money2(Number(item.totalPrice)),
        };
      });
      return renderChekimaPdf({
        company,
        docTitle: 'Sales Order',
        docNo: order.orderNumber,
        docDate: order.orderDate,
        customerName: customer?.name || '-',
        customerAddress: customerAddressLine(customer),
        customerPhone: customer?.phone || undefined,
        customerEmail: customer?.email || undefined,
        contactPerson: pickPrimaryContact(customer?.contacts),
        description: order.notes?.trim() || undefined,
        lines,
        taxAmount: Number(order.taxAmount),
        totalAmount: Number(order.totalAmount),
        discountAmount,
        discountPercent,
        vatRate,
        preparedBy,
        authorizedBy: preparedBy,
        refs: [
          { label: 'Date', value: order.orderDate.toLocaleDateString('en-KE') },
          { label: 'Order No.', value: order.orderNumber },
          { label: 'LPO', value: order.customerPoNumber || '—' },
        ],
      });
    }

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const partyAddress = [customer?.address, customer?.city, customer?.phone]
        .filter(Boolean)
        .join(', ');

      let y = drawAmazonStyleHeader(doc, company, 'SALES ORDER', { showPaybill: true });
      y = drawPartyAndRefs(doc, y, customer?.name || 'N/A', partyAddress, [
        {
          label: 'Date',
          value: order.orderDate.toLocaleDateString('en-KE'),
        },
        { label: 'Order No.', value: order.orderNumber },
        {
          label: 'LPO',
          value: order.customerPoNumber || '—',
        },
      ]);

      y = drawInstructionLine(doc, y, 'Please supply / confirm the following goods');

      const rows = order.items.map((item) => {
        const product = item.product;
        const description = product
          ? [product.sku, product.name].filter(Boolean).join(' — ')
          : 'Item';
        return {
          qty: String(Number(item.quantity)),
          description,
          unit: money(Number(item.unitPrice)),
          total: money(Number(item.totalPrice)),
        };
      });

      const closingH = tableClosingHeight(moneyTotalsLineCount(order.items), Boolean(order.notes));
      y = drawDocTable(
        doc,
        y,
        [
          { key: 'qty', label: 'Qty', width: 50, align: 'center' },
          { key: 'description', label: 'Description', width: 265 },
          { key: 'unit', label: 'Unit Price', width: 92, align: 'right' },
          { key: 'total', label: 'Amount', width: 92, align: 'right' },
        ],
        rows,
        {
          minBodyRows: 3,
          footerLeft: 'E.& O.E',
          footerCenter: `No. ${order.orderNumber}`,
          closingBlockHeight: closingH,
        }
      );

      y = ensureDocSpace(doc, y, closingH);
      y = drawMoneyTotals(
        doc,
        y,
        buildCustomerDocMoneyTotals({
          items: order.items,
          subtotal: Number(order.subtotal),
          taxAmount: Number(order.taxAmount),
          totalAmount: Number(order.totalAmount),
          vatRate,
          money,
        })
      );

      if (order.notes) {
        doc
          .font('Helvetica')
          .fontSize(8)
          .fillColor(company.primaryColor || DOC_BLUE)
          .text(`Notes: ${order.notes}`, PAGE_LEFT, y, { width: PAGE_WIDTH });
        y = doc.y + 10;
      }

      drawSignatureBlock(doc, y + 8, {
        instruction: 'Order confirmed subject to stock and company terms.',
        confirmLabel: 'Prepared by:',
        receiveLabel: 'Accepted by:',
      });

      doc.end();
    });
  }

  static async getDeliveryNote(id: string) {
    const delivery = await prisma.deliveryNote.findFirst({
      where: { id, companyId: requireTenantId() },
      include: {
        salesOrder: {
          include: {
            customer: true,
            salesPerson: { select: { id: true, firstName: true, lastName: true } },
            createdBy: { select: { id: true, firstName: true, lastName: true } },
            items: { include: { product: true } },
          },
        },
        vehicle: true,
        driver: { select: { id: true, firstName: true, lastName: true, phone: true } },
        items: true,
        invoices: { select: { invoiceNumber: true }, take: 1 },
      },
    });
    if (!delivery) throw new AppError('Delivery note not found', 404);
    return delivery;
  }

  static async generateDeliveryNotePDF(
    delivery: NonNullable<Awaited<ReturnType<typeof ExportService.getDeliveryNote>>>
  ): Promise<Buffer> {
    // Always brand from the delivery's tenant — never the platform default / first company.
    const company = await resolveCompanyDocHeader(delivery.companyId);

    const productIds = delivery.items.map((item) => item.productId);
    const products = productIds.length
      ? await prisma.product.findMany({
          where: { id: { in: productIds }, companyId: delivery.companyId },
          select: { id: true, name: true, sku: true },
        })
      : [];
    const productById = new Map(products.map((p) => [p.id, p]));

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const customer = delivery.salesOrder.customer;
      const location = [customer?.address, customer?.city].filter(Boolean).join(', ');
      const partyAddress = [location, customer?.phone ? `Tel: ${customer.phone}` : null]
        .filter(Boolean)
        .join(', ');

      const salesPerson =
        delivery.salesOrder.salesPerson || delivery.salesOrder.createdBy;
      const salesPersonName = salesPerson
        ? `${salesPerson.firstName} ${salesPerson.lastName}`.trim()
        : '';

      let y = drawAmazonStyleHeader(doc, company, 'DELIVERY', { showPaybill: true });
      y = drawPartyAndRefs(doc, y, customer?.name || 'N/A', partyAddress, [
        { label: 'Date', value: delivery.createdAt.toLocaleDateString('en-KE') },
        { label: 'Delivery No.', value: delivery.deliveryNo },
        { label: 'Order No.', value: delivery.salesOrder.orderNumber },
      ]);

      y = drawInstructionLine(
        doc,
        y,
        'Please receive the following goods in good order and condition'
      );

      // Delivery notes are quantity-only — no prices or money totals (invoice carries pricing).
      const rows = delivery.items.map((item) => {
        const product = productById.get(item.productId);
        const orderLine = delivery.salesOrder.items.find((line) => line.productId === item.productId);
        const name = product?.name || orderLine?.product?.name || 'Product';
        const partNo = product?.sku || '';
        return {
          qty: String(item.quantity),
          description: partNo ? `${name} (${partNo})` : name,
        };
      });

      y = drawDocTable(
        doc,
        y,
        [
          { key: 'qty', label: 'Qty', width: 70, align: 'center' },
          { key: 'description', label: 'Description', width: 429 },
        ],
        rows,
        {
          minBodyRows: 12,
          footerLeft: 'E.& O.E',
          footerCenter: `No. ${delivery.deliveryNo}`,
          closingBlockHeight: SIGNATURE_BLOCK_H + (delivery.notes ? 36 : 0) + 24,
        }
      );

      if (delivery.notes) {
        doc.font('Helvetica').fontSize(8).fillColor(company.primaryColor || DOC_BLUE).text(`Notes: ${delivery.notes}`, PAGE_LEFT, y, {
          width: PAGE_WIDTH,
        });
        y = doc.y + 8;
      }

      const driverName = delivery.driver
        ? `${delivery.driver.firstName} ${delivery.driver.lastName}`.trim()
        : '';
      const vehicleLabel = delivery.vehicle
        ? [delivery.vehicle.registration, delivery.vehicle.make, delivery.vehicle.model]
            .filter(Boolean)
            .join(' · ')
        : '';
      if (driverName || vehicleLabel) {
        doc
          .font('Helvetica')
          .fontSize(8)
          .fillColor(DOC_BLUE)
          .text(
            [vehicleLabel ? `Vehicle: ${vehicleLabel}` : null, driverName ? `Driver: ${driverName}` : null]
              .filter(Boolean)
              .join('  ·  '),
            PAGE_LEFT,
            y,
            { width: PAGE_WIDTH }
          );
        y = doc.y + 8;
      }

      y = ensureDocSpace(doc, y + 4, SIGNATURE_BLOCK_H);
      drawSignatureBlock(doc, y, {
        instruction: 'Please receive the following goods in good order and condition.',
        confirmLabel: 'Confirmed by:',
        confirmName: salesPersonName || undefined,
        receiveLabel: 'Received by:',
      });

      doc.end();
    });
  }

  static async getPurchaseOrder(id: string) {
    const po = await prisma.purchaseOrder.findFirst({
      where: { id, companyId: requireTenantId() },
      include: {
        supplier: true,
        items: { orderBy: { description: 'asc' } },
      },
    });
    if (!po) throw new AppError('Purchase order not found', 404);
    return po;
  }

  static async generatePurchaseOrderPDF(
    po: NonNullable<Awaited<ReturnType<typeof ExportService.getPurchaseOrder>>>
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(po.companyId);
    const { vatRate } = company;
    const money = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4' });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const supplier = po.supplier;
      const partyAddress = [supplier?.address, supplier?.city, supplier?.phone]
        .filter(Boolean)
        .join(', ');

      let y = drawAmazonStyleHeader(doc, company, 'PURCHASE ORDER', { showPaybill: false });
      y = drawPartyAndRefs(doc, y, supplier?.name || 'N/A', partyAddress, [
        { label: 'Date', value: po.orderDate.toLocaleDateString('en-KE') },
        { label: 'PO No.', value: po.poNumber },
        {
          label: 'Expected',
          value: po.expectedDate ? po.expectedDate.toLocaleDateString('en-KE') : '—',
        },
      ]);

      y = drawInstructionLine(
        doc,
        y,
        'Please supply the following goods in good order and condition'
      );

      const rows = po.items.map((item) => ({
        qty: `${Number(item.quantity)} ${item.unit || 'pcs'}`.trim(),
        description: item.description,
        unit: money(Number(item.unitPrice)),
        total: money(Number(item.totalPrice)),
      }));

      const closingH = tableClosingHeight(3, Boolean(po.notes));
      y = drawDocTable(
        doc,
        y,
        [
          { key: 'qty', label: 'Qty', width: 70, align: 'center' },
          { key: 'description', label: 'Description', width: 245 },
          { key: 'unit', label: 'Unit Price', width: 92, align: 'right' },
          { key: 'total', label: 'Amount', width: 92, align: 'right' },
        ],
        rows,
        {
          minBodyRows: 3,
          footerLeft: 'E.& O.E',
          footerCenter: `No. ${po.poNumber}`,
          closingBlockHeight: closingH,
        }
      );

      y = ensureDocSpace(doc, y, closingH);
      y = drawMoneyTotals(doc, y, [
        { label: 'Subtotal', value: `KES ${money(Number(po.subtotal))}` },
        { label: `VAT (${vatRate}%)`, value: `KES ${money(Number(po.taxAmount))}` },
        { label: 'Total', value: `KES ${money(Number(po.totalAmount))}`, bold: true },
      ]);

      if (po.notes) {
        doc.font('Helvetica').fontSize(8).fillColor(company.primaryColor || DOC_BLUE).text(`Notes: ${po.notes}`, PAGE_LEFT, y, {
          width: PAGE_WIDTH,
        });
        y = doc.y + 8;
      }

      drawSignatureBlock(doc, y + 8, {
        instruction: 'Please confirm this purchase order and advise delivery schedule.',
        confirmLabel: 'Authorised by:',
        receiveLabel: 'Acknowledged by:',
      });

      doc.end();
    });
  }

  static async generateInvoiceExcel(invoice: NonNullable<InvoiceWithRelations>): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(invoice.companyId);
    const presentation = invoiceDocumentPresentation(invoice.type);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(presentation.worksheetName);
    const startRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — ${presentation.excelSubtitle}`,
      'E',
      { showPaybill: presentation.showPaybill }
    );

    sheet.getCell(`A${startRow}`).value =
      invoice.type === 'CREDIT_NOTE' ? 'Credit note #' : 'Invoice #';
    sheet.getCell(`B${startRow}`).value = invoice.invoiceNumber;
    sheet.getCell(`A${startRow + 1}`).value = 'Date';
    sheet.getCell(`B${startRow + 1}`).value = invoice.invoiceDate;
    sheet.getCell(`A${startRow + 2}`).value = 'Type';
    sheet.getCell(`B${startRow + 2}`).value = presentation.displayType;
    sheet.getCell(`A${startRow + 3}`).value = 'Status';
    sheet.getCell(`B${startRow + 3}`).value = invoice.status;
    sheet.getCell(`A${startRow + 4}`).value = 'LPO / Customer PO';
    sheet.getCell(`B${startRow + 4}`).value = invoice.customerPoNumber || '—';

    const party = invoice.customer || invoice.supplier;
    sheet.getCell(`D${startRow}`).value = invoice.customer ? 'Customer' : 'Supplier';
    sheet.getCell(`E${startRow}`).value = party?.name || '';

    // Jump past meta block before line items
    sheet.getRow(startRow + 5).values = [];
    const headerRow = sheet.addRow(['Description', 'Quantity', 'Unit Price', 'Tax Rate', 'Total']);
    headerRow.font = { bold: true };
    headerRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    });

    for (const item of invoice.items) {
      sheet.addRow([
        item.description,
        Number(item.quantity),
        Number(item.unitPrice),
        Number(item.taxRate),
        Number(item.totalPrice),
      ]);
    }

    sheet.addRow([]);
    sheet.addRow(['', '', '', 'Subtotal', Number(invoice.subtotal)]);
    sheet.addRow(['', '', '', 'VAT', Number(invoice.taxAmount)]);
    sheet.addRow(['', '', '', 'Total', Number(invoice.totalAmount)]);
    sheet.addRow(['', '', '', 'Paid', Number(invoice.paidAmount)]);

    sheet.columns = [
      { width: 35 },
      { width: 12 },
      { width: 15 },
      { width: 12 },
      { width: 15 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateSalesReportExcel(query: {
    startDate?: string;
    endDate?: string;
    salesPersonId?: string;
    status?: string;
  } = {}): Promise<Buffer> {
    const companyId = requireTenantId();
    const company = await resolveCompanyDocHeader(companyId);
    const invoices = await this.fetchSalesInvoicesForReport(query);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sales Report');
    const nextRow = addExcelCompanyLetterhead(workbook, sheet, company, `${company.name} — Sales Report`, 'H');
    if (query.startDate || query.endDate) {
      sheet.getCell(`A${nextRow}`).value =
        `Period: ${query.startDate || 'start'} to ${query.endDate || 'today'}`;
    }

    const headerRow = sheet.addRow([
      'Invoice #',
      'Order #',
      'Sales Person',
      'Customer',
      'Date',
      'Amount',
      'Paid',
      'Status',
    ]);
    headerRow.font = { bold: true };

    let total = 0;
    for (const inv of invoices) {
      total += Number(inv.totalAmount);
      const salesPerson = inv.salesOrder?.createdBy
        ? `${inv.salesOrder.createdBy.firstName} ${inv.salesOrder.createdBy.lastName}`.trim()
        : '';
      sheet.addRow([
        inv.invoiceNumber,
        inv.salesOrder?.orderNumber || '',
        salesPerson,
        inv.customer?.name || '',
        inv.invoiceDate,
        Number(inv.totalAmount),
        Number(inv.paidAmount),
        inv.status,
      ]);
    }

    sheet.addRow([]);
    sheet.addRow(['', '', '', '', 'Total', total, '', '']);

    sheet.columns = [
      { width: 18 },
      { width: 16 },
      { width: 22 },
      { width: 30 },
      { width: 15 },
      { width: 15 },
      { width: 15 },
      { width: 12 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  private static async fetchSalesInvoicesForReport(query: {
    startDate?: string;
    endDate?: string;
    salesPersonId?: string;
    status?: string;
  }) {
    const companyId = requireTenantId();
    const { startOfDay, endOfDay } = await import('../utils/date');
    const { salesPersonOrderFilter } = await import('./my-sales.service');
    const where: Record<string, unknown> = {
      companyId,
      type: 'SALES',
    };
    if (query.status) where.status = query.status;
    if (query.salesPersonId) {
      where.salesOrder = salesPersonOrderFilter(query.salesPersonId);
    }
    if (query.startDate || query.endDate) {
      const invoiceDate: Record<string, Date> = {};
      if (query.startDate) invoiceDate.gte = startOfDay(new Date(query.startDate));
      if (query.endDate) invoiceDate.lte = endOfDay(new Date(query.endDate));
      where.invoiceDate = invoiceDate;
    }
    return prisma.invoice.findMany({
      where,
      include: {
        customer: true,
        salesOrder: {
          include: {
            createdBy: { select: { firstName: true, lastName: true } },
          },
        },
      },
      orderBy: { invoiceDate: 'desc' },
    });
  }

  static async generateSalesReportPDF(query: {
    startDate?: string;
    endDate?: string;
    salesPersonId?: string;
    status?: string;
  } = {}): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const invoices = await this.fetchSalesInvoicesForReport(query);
    const fmt = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    const period =
      query.startDate || query.endDate
        ? `${query.startDate || 'start'} to ${query.endDate || 'today'}`
        : 'All time';
    let total = 0;
    const rows = invoices.map((inv) => {
      total += Number(inv.totalAmount);
      const salesPerson = inv.salesOrder?.createdBy
        ? `${inv.salesOrder.createdBy.firstName} ${inv.salesOrder.createdBy.lastName}`.trim()
        : '';
      return {
        invoice: inv.invoiceNumber,
        order: inv.salesOrder?.orderNumber || '',
        person: salesPerson,
        customer: inv.customer?.name || '',
        date: new Date(inv.invoiceDate).toLocaleDateString('en-KE'),
        amount: fmt(Number(inv.totalAmount)),
        status: inv.status,
      };
    });
    return this.generateTabularReportPDF({
      company,
      docType: 'SALES REPORT',
      title: `${company.name} — Sales Report`,
      subtitle: `Period: ${period}${query.status ? ` · Status: ${query.status}` : ''}`,
      columns: [
        { key: 'invoice', label: 'Invoice', width: 72 },
        { key: 'order', label: 'Order', width: 58 },
        { key: 'person', label: 'Sales Person', width: 88 },
        { key: 'customer', label: 'Customer', width: 110 },
        { key: 'date', label: 'Date', width: 58 },
        { key: 'amount', label: 'Amount', width: 62, align: 'right' as const },
        { key: 'status', label: 'Status', width: 52 },
      ],
      rows,
      footer: `Total sales: KES ${fmt(total)} · ${rows.length} invoices`,
    });
  }

  private static invoiceListVatLabel(invoice: {
    customer?: { vatStatus?: string | null } | null;
    taxAmount?: unknown;
  }): string {
    if (invoice.customer?.vatStatus === 'VAT') return 'VAT';
    if (invoice.customer?.vatStatus === 'NON_VAT') return 'Non-VAT';
    return Number(invoice.taxAmount || 0) > 0 ? 'VAT' : 'Non-VAT';
  }

  private static async fetchInvoicesForListExport(filters: import('../utils/invoiceListWhere').InvoiceListFilters) {
    const { buildInvoiceListWhere } = await import('../utils/invoiceListWhere');
    const where = buildInvoiceListWhere(filters);
    const rows = await prisma.invoice.findMany({
      where,
      take: 5000,
      include: {
        customer: { select: { name: true, code: true, vatStatus: true } },
        supplier: { select: { name: true, code: true } },
        salesOrder: {
          select: {
            orderNumber: true,
            customerPoNumber: true,
            salesPerson: { select: { firstName: true, lastName: true } },
            createdBy: { select: { firstName: true, lastName: true } },
          },
        },
      },
      orderBy: { invoiceDate: 'desc' },
    });
    const { enrichInvoicesWithBalances } = await import('../utils/invoiceBalance');
    return enrichInvoicesWithBalances(prisma, rows);
  }

  static async generateInvoicesListExcel(
    filters: import('../utils/invoiceListWhere').InvoiceListFilters = {}
  ): Promise<Buffer> {
    const { describeInvoiceListFilters } = await import('../utils/invoiceListWhere');
    const company = await resolveCompanyDocHeader(requireTenantId());
    const invoices = await this.fetchInvoicesForListExport(filters);
    const filterLabel = describeInvoiceListFilters(filters);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Invoices');
    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — Invoices`,
      'L'
    );
    if (filterLabel) {
      sheet.getCell(`A${nextRow}`).value = filterLabel;
    }

    const headerRow = sheet.addRow([
      'Document #',
      'Type',
      'Customer / Supplier',
      'VAT',
      'Date',
      'Due',
      'Total (KES)',
      'Paid (KES)',
      'Balance (KES)',
      'Status',
      'LPO',
      'Sales Person',
    ]);
    headerRow.font = { bold: true };

    let totalAmount = 0;
    let totalPaid = 0;
    let totalBalance = 0;
    for (const inv of invoices) {
      const amount = Number(inv.totalAmount) || 0;
      const paid = Number(inv.paidAmount) || 0;
      const balance = Number(inv.balanceDue ?? Math.max(0, amount - paid)) || 0;
      totalAmount += amount;
      totalPaid += paid;
      totalBalance += balance;
      const person = inv.salesOrder?.salesPerson || inv.salesOrder?.createdBy;
      const salesPerson = person ? `${person.firstName || ''} ${person.lastName || ''}`.trim() : '';
      const lpo = inv.customerPoNumber || inv.salesOrder?.customerPoNumber || '';
      sheet.addRow([
        inv.invoiceNumber,
        String(inv.type).replace(/_/g, ' '),
        inv.customer?.name || inv.supplier?.name || '',
        this.invoiceListVatLabel(inv),
        inv.invoiceDate,
        inv.dueDate || '',
        Math.round(amount),
        Math.round(paid),
        Math.round(balance),
        inv.status,
        lpo,
        salesPerson,
      ]);
    }

    sheet.addRow([]);
    sheet.addRow([
      '',
      '',
      '',
      '',
      '',
      'Totals',
      Math.round(totalAmount),
      Math.round(totalPaid),
      Math.round(totalBalance),
      '',
      '',
      `${invoices.length} rows`,
    ]);

    sheet.columns = [
      { width: 18 },
      { width: 14 },
      { width: 28 },
      { width: 10 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 12 },
      { width: 16 },
      { width: 20 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateInvoicesListPDF(
    filters: import('../utils/invoiceListWhere').InvoiceListFilters = {}
  ): Promise<Buffer> {
    const { describeInvoiceListFilters } = await import('../utils/invoiceListWhere');
    const company = await resolveCompanyDocHeader(requireTenantId());
    const invoices = await this.fetchInvoicesForListExport(filters);
    const filterLabel = describeInvoiceListFilters(filters);
    const fmt = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

    let totalAmount = 0;
    let totalBalance = 0;
    const rows = invoices.map((inv) => {
      const amount = Number(inv.totalAmount) || 0;
      const balance = Number(inv.balanceDue ?? Math.max(0, amount - Number(inv.paidAmount || 0))) || 0;
      totalAmount += amount;
      totalBalance += balance;
      return {
        doc: inv.invoiceNumber,
        type: invoiceDocumentPresentation(String(inv.type)).displayType,
        party: inv.customer?.name || inv.supplier?.name || '',
        vat: this.invoiceListVatLabel(inv),
        date: new Date(inv.invoiceDate).toLocaleDateString('en-KE'),
        total: fmt(amount),
        balance: fmt(balance),
        status: inv.status,
      };
    });

    return this.generateTabularReportPDF({
      company,
      docType: 'INVOICE LIST',
      title: `${company.name} — Invoices`,
      subtitle: filterLabel || 'All invoices',
      columns: [
        { key: 'doc', label: 'Document', width: 68 },
        { key: 'type', label: 'Type', width: 52 },
        { key: 'party', label: 'Party', width: 96 },
        { key: 'vat', label: 'VAT', width: 36 },
        { key: 'date', label: 'Date', width: 48 },
        { key: 'total', label: 'Total', width: 52, align: 'right' },
        { key: 'balance', label: 'Balance', width: 52, align: 'right' },
        { key: 'status', label: 'Status', width: 44 },
      ],
      rows,
      footer: `Total: KES ${fmt(totalAmount)} · Balance: KES ${fmt(totalBalance)} · ${rows.length} invoices`,
    });
  }

  static async generatePaymentsExcel(
    rows: Array<{
      paymentNumber: string;
      paymentDate: Date | string;
      amount: number;
      method: string;
      reference?: string | null;
      bankReference?: string | null;
      invoiceNumber?: string | null;
      partyName?: string | null;
      orderNumber?: string | null;
      paidSameWeekAsInvoice?: boolean;
      paidSameMonthAsInvoice?: boolean;
    }>,
    filterLabel?: string
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Payments');
    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — Payments`,
      'K'
    );
    if (filterLabel) {
      sheet.getCell(`A${nextRow}`).value = filterLabel;
    }

    const headerRow = sheet.addRow([
      'Payment #',
      'Payment Date',
      'Amount (KES)',
      'Method',
      'Invoice #',
      'Customer / Supplier',
      'Order #',
      'Reference',
      'Bank Ref',
      'Same week as invoice',
      'Same month as invoice',
    ]);
    headerRow.font = { bold: true };

    let total = 0;
    for (const row of rows) {
      total += Number(row.amount) || 0;
      const paidOn =
        row.paymentDate instanceof Date
          ? row.paymentDate
          : new Date(row.paymentDate);
      sheet.addRow([
        row.paymentNumber,
        Number.isNaN(paidOn.getTime()) ? String(row.paymentDate) : paidOn.toLocaleDateString('en-KE'),
        Math.round(Number(row.amount) || 0),
        (row.method || '').replace(/_/g, ' '),
        row.invoiceNumber || '',
        row.partyName || '',
        row.orderNumber || '',
        row.reference || '',
        row.bankReference || '',
        row.paidSameWeekAsInvoice ? 'Yes' : 'No',
        row.paidSameMonthAsInvoice ? 'Yes' : 'No',
      ]);
    }

    sheet.addRow([]);
    sheet.addRow(['', 'Total', Math.round(total), '', '', '', '', '', '', '', '']);

    sheet.columns = [
      { width: 16 },
      { width: 14 },
      { width: 14 },
      { width: 16 },
      { width: 16 },
      { width: 28 },
      { width: 14 },
      { width: 18 },
      { width: 18 },
      { width: 18 },
      { width: 18 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateSalesByPersonExcel(query: {
    salesPersonId?: string;
    startDate?: string;
    endDate?: string;
  }): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const { SalespersonReportService } = await import('./salesperson-report.service');
    const rows = await SalespersonReportService.getRowsForExport(query);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sales by Salesperson');
    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — Sales by Salesperson`,
      'J'
    );
    if (query.startDate || query.endDate) {
      sheet.getCell(`A${nextRow}`).value =
        `Period: ${query.startDate || 'start'} to ${query.endDate || 'today'}`;
    }

    const headerRow = sheet.addRow([
      'Invoice #',
      'Order #',
      'Date',
      'Sales Person',
      'Customer',
      'Customer Code',
      'Amount (KES)',
      'Paid (KES)',
      'Balance (KES)',
      'Status',
    ]);
    headerRow.font = { bold: true };

    let total = 0;
    let paid = 0;
    for (const row of rows) {
      total += row.totalAmount;
      paid += row.paidAmount;
      sheet.addRow([
        row.invoiceNumber,
        row.orderNumber,
        row.invoiceDate,
        row.salesPersonName,
        row.customerName,
        row.customerCode,
        row.totalAmount,
        row.paidAmount,
        row.balance,
        row.status,
      ]);
    }

    sheet.addRow([]);
    sheet.addRow(['', '', '', '', '', 'Totals', total, paid, total - paid, '']);

    sheet.columns = [
      { width: 18 },
      { width: 16 },
      { width: 14 },
      { width: 22 },
      { width: 28 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 12 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateSalesByPersonPDF(query: {
    salesPersonId?: string;
    startDate?: string;
    endDate?: string;
  }): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const { SalespersonReportService } = await import('./salesperson-report.service');
    const rows = await SalespersonReportService.getRowsForExport(query);
    const fmt = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    let total = 0;
    const tableRows = rows.map((row) => {
      total += row.totalAmount;
      return {
        invoice: row.invoiceNumber,
        date: new Date(row.invoiceDate).toLocaleDateString('en-KE'),
        person: row.salesPersonName,
        customer: row.customerName,
        amount: fmt(row.totalAmount),
        balance: fmt(row.balance),
        status: row.status,
      };
    });
    return this.generateTabularReportPDF({
      company,
      docType: 'SALES BY PERSON',
      title: `${company.name} — Sales by Salesperson`,
      subtitle: `Period: ${query.startDate || 'start'} to ${query.endDate || 'today'}`,
      columns: [
        { key: 'invoice', label: 'Invoice', width: 72 },
        { key: 'date', label: 'Date', width: 58 },
        { key: 'person', label: 'Sales Person', width: 90 },
        { key: 'customer', label: 'Customer', width: 120 },
        { key: 'amount', label: 'Amount', width: 68, align: 'right' as const },
        { key: 'balance', label: 'Balance', width: 68, align: 'right' as const },
        { key: 'status', label: 'Status', width: 54 },
      ],
      rows: tableRows,
      footer: `Total: KES ${fmt(total)} · ${tableRows.length} invoices`,
    });
  }

  private static async fetchSalesOrdersForListExport(
    filters: import('../utils/sales-list-where').SalesOrderListFilters,
    bookOwnerId?: string
  ) {
    const { buildSalesOrdersWhere } = await import('../utils/sales-list-where');
    const where = await buildSalesOrdersWhere({
      ...filters,
      bookOwnerId,
      includeDate: true,
    });
    return prisma.salesOrder.findMany({
      where,
      take: 5000,
      include: {
        customer: { select: { name: true, code: true } },
        salesPerson: { select: { firstName: true, lastName: true } },
        createdBy: { select: { firstName: true, lastName: true } },
      },
      orderBy: [{ requiredDate: 'desc' }, { orderDate: 'desc' }],
    });
  }

  static async generateSalesOrdersListExcel(
    filters: import('../utils/sales-list-where').SalesOrderListFilters = {},
    bookOwnerId?: string
  ): Promise<Buffer> {
    const { describeSalesOrderListFilters } = await import('../utils/sales-list-where');
    const company = await resolveCompanyDocHeader(requireTenantId());
    const orders = await this.fetchSalesOrdersForListExport(filters, bookOwnerId);
    const filterLabel = describeSalesOrderListFilters(filters);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sales Orders');
    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — Sales Orders`,
      'J'
    );
    if (filterLabel) {
      sheet.getCell(`A${nextRow}`).value = filterLabel;
    }

    const headerRow = sheet.addRow([
      'Order #',
      'Sale date',
      'Customer',
      'Sales person',
      'LPO',
      'Total (KES)',
      'Status',
      'Created',
    ]);
    headerRow.font = { bold: true };

    let total = 0;
    for (const order of orders) {
      const amount = Number(order.totalAmount) || 0;
      total += amount;
      const person = order.salesPerson || order.createdBy;
      const salesPerson = person
        ? `${person.firstName || ''} ${person.lastName || ''}`.trim()
        : '';
      const saleDate = order.requiredDate || order.orderDate;
      sheet.addRow([
        order.orderNumber,
        saleDate,
        order.customer?.name || '',
        salesPerson || 'Unassigned',
        order.customerPoNumber || '',
        Math.round(amount),
        order.status,
        order.createdAt,
      ]);
    }

    sheet.addRow([]);
    sheet.addRow(['', '', '', '', 'Totals', Math.round(total), '', `${orders.length} orders`]);

    sheet.columns = [
      { width: 16 },
      { width: 14 },
      { width: 28 },
      { width: 22 },
      { width: 16 },
      { width: 14 },
      { width: 18 },
      { width: 18 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateSalesOrdersListPDF(
    filters: import('../utils/sales-list-where').SalesOrderListFilters = {},
    bookOwnerId?: string
  ): Promise<Buffer> {
    const { describeSalesOrderListFilters } = await import('../utils/sales-list-where');
    const company = await resolveCompanyDocHeader(requireTenantId());
    const orders = await this.fetchSalesOrdersForListExport(filters, bookOwnerId);
    const filterLabel = describeSalesOrderListFilters(filters);
    const fmt = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

    let total = 0;
    const rows = orders.map((order) => {
      const amount = Number(order.totalAmount) || 0;
      total += amount;
      const person = order.salesPerson || order.createdBy;
      const salesPerson = person
        ? `${person.firstName || ''} ${person.lastName || ''}`.trim()
        : 'Unassigned';
      const saleDate = new Date(order.requiredDate || order.orderDate).toLocaleDateString('en-KE');
      return {
        order: order.orderNumber,
        date: saleDate,
        customer: order.customer?.name || '',
        person: salesPerson,
        amount: fmt(amount),
        status: order.status.replace(/_/g, ' '),
      };
    });

    return this.generateTabularReportPDF({
      company,
      docType: 'SALES ORDERS',
      title: `${company.name} — Sales Orders`,
      subtitle: filterLabel || 'All dates',
      columns: [
        { key: 'order', label: 'Order', width: 62 },
        { key: 'date', label: 'Date', width: 58 },
        { key: 'customer', label: 'Customer', width: 110 },
        { key: 'person', label: 'Sales Person', width: 88 },
        { key: 'amount', label: 'Amount', width: 62, align: 'right' as const },
        { key: 'status', label: 'Status', width: 72 },
      ],
      rows,
      footer: `Total: KES ${fmt(total)} · ${rows.length} orders`,
    });
  }

  static async generateSalesPerformanceExcel(from?: string, to?: string): Promise<Buffer> {
    const { SalesPerformanceService } = await import('./sales-performance.service');
    const data = await SalesPerformanceService.getTeamPerformance(from, to);
    const company = await resolveCompanyDocHeader(requireTenantId());
    const periodLabel = `${data.period.from} to ${data.period.to}`;

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sales Performance');
    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — Team Sales Performance`,
      'J'
    );
    sheet.getCell(`A${nextRow}`).value = `Period: ${periodLabel}`;

    sheet.addRow([]);
    sheet.addRow([
      'Team invoiced',
      data.summary.invoiced,
      'Collected',
      data.summary.collected,
      'Outstanding',
      data.summary.outstanding,
    ]);
    sheet.addRow([
      'Company invoiced',
      data.summary.companyInvoiced ?? 0,
      'House / unassigned',
      data.summary.houseInvoiced ?? 0,
      'Salespeople',
      data.summary.salesPeople,
    ]);

    const headerRow = sheet.addRow([
      'Rank',
      'Sales person',
      'Email',
      'Orders',
      'Order value (KES)',
      'Invoiced (KES)',
      'Collected (KES)',
      'Outstanding (KES)',
      'Target (KES)',
      'Achievement %',
    ]);
    headerRow.font = { bold: true };

    for (const person of data.performers) {
      sheet.addRow([
        person.rank,
        person.name,
        person.email,
        person.orderCount,
        Math.round(person.orderValue),
        Math.round(person.invoiced),
        Math.round(person.collected),
        Math.round(person.outstanding),
        person.monthlyTarget > 0 ? Math.round(person.monthlyTarget) : '',
        person.achievementPercent ?? '',
      ]);
    }

    sheet.columns = [
      { width: 8 },
      { width: 24 },
      { width: 28 },
      { width: 10 },
      { width: 16 },
      { width: 16 },
      { width: 16 },
      { width: 16 },
      { width: 14 },
      { width: 14 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateSalesPerformancePDF(from?: string, to?: string): Promise<Buffer> {
    const { SalesPerformanceService } = await import('./sales-performance.service');
    const data = await SalesPerformanceService.getTeamPerformance(from, to);
    const company = await resolveCompanyDocHeader(requireTenantId());
    const periodLabel = `${data.period.from} to ${data.period.to}`;
    const fmt = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

    const rows = data.performers.map((person) => ({
      rank: String(person.rank),
      name: person.name,
      orders: String(person.orderCount),
      invoiced: fmt(person.invoiced),
      collected: fmt(person.collected),
      target:
        person.monthlyTarget > 0
          ? `${fmt(person.monthlyTarget)}${person.achievementPercent != null ? ` (${person.achievementPercent}%)` : ''}`
          : '—',
    }));

    return this.generateTabularReportPDF({
      company,
      docType: 'SALES PERFORMANCE',
      title: `${company.name} — Team Sales Performance`,
      subtitle: `Period: ${periodLabel} · Team invoiced KES ${fmt(data.summary.invoiced)} · Collected KES ${fmt(data.summary.collected)} · Outstanding KES ${fmt(data.summary.outstanding)}`,
      columns: [
        { key: 'rank', label: '#', width: 24 },
        { key: 'name', label: 'Sales Person', width: 100 },
        { key: 'orders', label: 'Orders', width: 44 },
        { key: 'invoiced', label: 'Invoiced', width: 62, align: 'right' as const },
        { key: 'collected', label: 'Collected', width: 62, align: 'right' as const },
        { key: 'target', label: 'Target', width: 72 },
      ],
      rows,
      footer: `${data.summary.salesPeople} salespeople · Company invoiced KES ${fmt(data.summary.companyInvoiced ?? 0)}`,
    });
  }

  static async generateProductsSoldPDF(query: {
    startDate?: string;
    endDate?: string;
    search?: string;
    productId?: string;
    needsRestockOnly?: boolean;
  }): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const { ProductsSoldReportService } = await import('./products-sold-report.service');
    const { period, summary, rows } = await ProductsSoldReportService.getRowsForExport(query);
    const tableRows = rows.map((row) => ({
      sku: row.sku,
      name: row.name,
      category: row.category,
      qtySold: String(row.qtySold),
      available: String(row.availableQty),
      restock: row.needsRestock ? 'Yes' : 'No',
    }));
    return this.generateTabularReportPDF({
      company,
      docType: 'PRODUCTS SOLD',
      title: `${company.name} — Products Sold Statement`,
      subtitle: `Period: ${period.startDate || 'start'} to ${period.endDate || 'today'} · Products: ${summary.productCount} · Qty sold: ${summary.totalQtySold}`,
      columns: [
        { key: 'sku', label: 'Part No.', width: 72 },
        { key: 'name', label: 'Product', width: 130 },
        { key: 'category', label: 'Category', width: 80 },
        { key: 'qtySold', label: 'Qty Sold', width: 58, align: 'right' as const },
        { key: 'available', label: 'Available', width: 62, align: 'right' as const },
        { key: 'restock', label: 'Restock', width: 58 },
      ],
      rows: tableRows,
      footer: `Need restock: ${summary.needsRestockCount} products`,
    });
  }

  static async generateProductsSoldExcel(query: {
    startDate?: string;
    endDate?: string;
    search?: string;
    productId?: string;
    needsRestockOnly?: boolean;
  }): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const { ProductsSoldReportService } = await import('./products-sold-report.service');
    const { period, summary, rows } = await ProductsSoldReportService.getRowsForExport(query);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Products Sold');
    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — Products Sold Statement`,
      'J'
    );
    sheet.getCell(`A${nextRow}`).value = `Period: ${period.startDate || 'start'} to ${period.endDate || 'today'}`;
    sheet.getCell(`A${nextRow + 1}`).value =
      `Products: ${summary.productCount} · Qty sold: ${summary.totalQtySold} · Need restock: ${summary.needsRestockCount}`;

    const headerRow = sheet.addRow([
      'Part No.',
      'Product',
      'Category',
      'Qty Sold',
      'On Hand',
      'Reserved',
      'Available',
      'Min Stock',
      'Needs Restock',
      'Suggested Restock Qty',
    ]);
    headerRow.font = { bold: true };

    for (const row of rows) {
      sheet.addRow([
        row.sku,
        row.name,
        row.category,
        row.qtySold,
        row.onHand,
        row.reservedQty,
        row.availableQty,
        row.minStockLevel,
        row.needsRestock ? 'Yes' : 'No',
        row.suggestedRestockQty,
      ]);
    }

    sheet.columns = [
      { width: 16 },
      { width: 32 },
      { width: 18 },
      { width: 12 },
      { width: 12 },
      { width: 12 },
      { width: 12 },
      { width: 12 },
      { width: 14 },
      { width: 18 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateInventoryReportExcel(query: {
    warehouseId?: string;
    itemType?: 'ALL' | 'PRODUCT' | 'RAW_MATERIAL';
    lowStockOnly?: boolean;
  } = {}): Promise<Buffer> {
    const companyId = requireTenantId();
    const company = await resolveCompanyDocHeader(companyId);
    const stockLevels = await this.fetchInventoryRows(query, companyId);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Inventory Report');
    const nextRow = addExcelCompanyLetterhead(workbook, sheet, company, `${company.name} — Inventory Report`, 'F');
    if (query.warehouseId || query.itemType || query.lowStockOnly) {
      sheet.getCell(`A${nextRow}`).value = [
        query.warehouseId ? 'Filtered warehouse' : null,
        query.itemType && query.itemType !== 'ALL' ? `Type: ${query.itemType}` : null,
        query.lowStockOnly ? 'Low stock only' : null,
      ]
        .filter(Boolean)
        .join(' · ');
    }

    const headerRow = sheet.addRow(['Warehouse', 'Item', 'Type', 'Quantity', 'Unit Cost', 'Value']);
    headerRow.font = { bold: true };

    let totalValue = 0;
    for (const sl of stockLevels) {
      const value = Number(sl.quantity) * Number(sl.unitCost);
      totalValue += value;
      sheet.addRow([
        sl.warehouse.name,
        sl.product?.name || sl.rawMaterial?.name || '',
        sl.product ? 'Finished Good' : 'Raw Material',
        Number(sl.quantity),
        Number(sl.unitCost),
        value,
      ]);
    }

    sheet.addRow([]);
    sheet.addRow(['', '', '', '', 'Total Value', totalValue]);

    sheet.columns = [{ width: 22 }, { width: 30 }, { width: 15 }, { width: 12 }, { width: 12 }, { width: 15 }];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  private static async fetchInventoryRows(
    query: {
      warehouseId?: string;
      itemType?: 'ALL' | 'PRODUCT' | 'RAW_MATERIAL';
      lowStockOnly?: boolean;
    },
    companyId: string
  ) {
    const where: Record<string, unknown> = {
      warehouse: { companyId },
    };
    if (query.warehouseId) where.warehouseId = query.warehouseId;
    if (query.itemType === 'PRODUCT') where.productId = { not: null };
    if (query.itemType === 'RAW_MATERIAL') where.rawMaterialId = { not: null };

    const stockLevels = await prisma.stockLevel.findMany({
      where,
      include: { warehouse: true, product: true, rawMaterial: true },
      orderBy: { updatedAt: 'desc' },
    });

    if (!query.lowStockOnly) return stockLevels;

    return stockLevels.filter((sl) => {
      const min = sl.product?.minStockLevel ?? sl.rawMaterial?.minStockLevel ?? 0;
      return isLowStock(sl.quantity, min);
    });
  }

  static async generateInventoryReportPDF(query: {
    warehouseId?: string;
    itemType?: 'ALL' | 'PRODUCT' | 'RAW_MATERIAL';
    lowStockOnly?: boolean;
  } = {}): Promise<Buffer> {
    const companyId = requireTenantId();
    const company = await resolveCompanyDocHeader(companyId);
    const stockLevels = await this.fetchInventoryRows(query, companyId);
    const fmt = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    let totalValue = 0;
    const rows = stockLevels.map((sl) => {
      const value = Number(sl.quantity) * Number(sl.unitCost);
      totalValue += value;
      return {
        warehouse: sl.warehouse.name,
        item: sl.product?.name || sl.rawMaterial?.name || '',
        type: sl.product ? 'Finished Good' : 'Raw Material',
        qty: String(Number(sl.quantity)),
        value: fmt(value),
      };
    });
    return this.generateTabularReportPDF({
      company,
      docType: 'INVENTORY REPORT',
      title: `${company.name} — Inventory Report`,
      subtitle: [
        query.warehouseId ? 'Filtered warehouse' : 'All warehouses',
        query.itemType && query.itemType !== 'ALL' ? query.itemType.replace('_', ' ') : null,
        query.lowStockOnly ? 'Low stock only' : null,
      ]
        .filter(Boolean)
        .join(' · '),
      columns: [
        { key: 'warehouse', label: 'Warehouse', width: 100 },
        { key: 'item', label: 'Item', width: 150 },
        { key: 'type', label: 'Type', width: 80 },
        { key: 'qty', label: 'Qty', width: 50, align: 'right' as const },
        { key: 'value', label: 'Value (KES)', width: 80, align: 'right' as const },
      ],
      rows,
      footer: `Total inventory value: KES ${fmt(totalValue)} · ${rows.length} items`,
    });
  }

  /** Full product catalogue for sales / customer handouts (Excel). */
  static async generateProductCatalogueExcel(opts?: {
    search?: string;
    category?: string;
    inStockOnly?: boolean;
  }): Promise<Buffer> {
    const companyId = requireTenantId();
    const company = await resolveCompanyDocHeader(companyId);
    const rows = await this.fetchProductCatalogueRows(opts || {});

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Product Catalogue');
    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — Product Catalogue`,
      'H'
    );
    sheet.getCell(`A${nextRow}`).value = `${rows.length} products · Generated ${new Date().toLocaleString('en-KE')}`;

    const headerRow = sheet.addRow([
      'Part No.',
      'Product',
      'Category',
      'Selling Price',
      'Distributor',
      'Retail',
      'On Hand',
      'Available',
      'Min Stock',
      'Status',
    ]);
    headerRow.font = { bold: true };

    for (const row of rows) {
      sheet.addRow([
        row.sku,
        row.name,
        row.category,
        row.sellingPrice,
        row.distributorPrice,
        row.retailPrice,
        row.onHand,
        row.availableQty,
        row.minStockLevel,
        row.isActive ? 'Active' : 'Inactive',
      ]);
    }

    sheet.columns = [
      { width: 16 },
      { width: 32 },
      { width: 18 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 10 },
      { width: 10 },
      { width: 10 },
      { width: 10 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  /** Full product catalogue for sales / customer handouts (PDF). */
  static async generateProductCataloguePDF(opts?: {
    search?: string;
    category?: string;
    inStockOnly?: boolean;
  }): Promise<Buffer> {
    const companyId = requireTenantId();
    const company = await resolveCompanyDocHeader(companyId);
    const rows = await this.fetchProductCatalogueRows(opts || {});
    const fmt = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });

    return this.generateTabularReportPDF({
      company,
      docType: 'PRODUCT CATALOGUE',
      title: `${company.name} — Product Catalogue`,
      subtitle: `${rows.length} products${opts?.inStockOnly ? ' · In stock only' : ''}`,
      columns: [
        { key: 'sku', label: 'Part No.', width: 72 },
        { key: 'name', label: 'Product', width: 130 },
        { key: 'category', label: 'Category', width: 80 },
        { key: 'price', label: 'Price', width: 58, align: 'right' as const },
        { key: 'onHand', label: 'On Hand', width: 52, align: 'right' as const },
        { key: 'available', label: 'Avail.', width: 52, align: 'right' as const },
      ],
      rows: rows.map((row) => ({
        sku: row.sku,
        name: row.name,
        category: row.category,
        price: fmt(row.sellingPrice),
        onHand: String(row.onHand),
        available: String(row.availableQty),
      })),
      footer: 'Min stock is an alert only and does not block sales',
    });
  }

  private static async fetchProductCatalogueRows(opts: {
    search?: string;
    category?: string;
    inStockOnly?: boolean;
  }) {
    const fgWarehouses = await prisma.warehouse.findMany({
      where: { isActive: true, deletedAt: null, type: 'finished_goods' },
      select: { id: true },
    });
    const warehouseIds = fgWarehouses.map((w) => w.id);

    const products = await prisma.product.findMany({
      where: {
        deletedAt: null,
        ...(opts.category ? { categoryId: opts.category } : {}),
        ...(opts.search
          ? {
              OR: [
                { name: { contains: opts.search } },
                { sku: { contains: opts.search } },
                { barcode: { contains: opts.search } },
              ],
            }
          : {}),
      },
      orderBy: { name: 'asc' },
      select: {
        sku: true,
        name: true,
        isActive: true,
        sellingPrice: true,
        distributorPrice: true,
        retailPrice: true,
        minStockLevel: true,
        category: { select: { name: true } },
        stockLevels: {
          where: warehouseIds.length ? { warehouseId: { in: warehouseIds } } : undefined,
          select: { quantity: true, reservedQty: true },
        },
      },
      take: 5000,
    });

    const mapped = products.map((p) => {
      const onHand = p.stockLevels.reduce((s, sl) => s + Number(sl.quantity), 0);
      const reserved = p.stockLevels.reduce((s, sl) => s + Number(sl.reservedQty), 0);
      return {
        sku: p.sku,
        name: p.name,
        category: p.category?.name || '—',
        sellingPrice: Number(p.sellingPrice),
        distributorPrice: Number(p.distributorPrice),
        retailPrice: Number(p.retailPrice),
        onHand,
        availableQty: Math.max(0, onHand - reserved),
        minStockLevel: Number(p.minStockLevel),
        isActive: p.isActive,
      };
    });

    if (opts.inStockOnly) {
      return mapped.filter((row) => row.onHand > 0);
    }
    return mapped;
  }

  static async generateSummaryReportExcel(
    reportType: 'purchase' | 'production' | 'customer' | 'quality',
    summary: Record<string, unknown>
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const workbook = new ExcelJS.Workbook();
    const titles: Record<string, string> = {
      purchase: 'Purchase Report',
      production: 'Production Report',
      customer: 'Customer Report',
      quality: 'Quality Report',
    };
    const sheet = workbook.addWorksheet(titles[reportType]);
    addExcelCompanyLetterhead(workbook, sheet, company, `${company.name} — ${titles[reportType]}`, 'C');
    for (const [key, value] of Object.entries(summary)) {
      if (key === 'topCustomers' && Array.isArray(value)) {
        sheet.addRow(['Top Customers']);
        sheet.addRow(['Name', 'Code', 'Orders']);
        for (const c of value as Array<{ name: string; code: string; orderCount: number }>) {
          sheet.addRow([c.name, c.code, c.orderCount]);
        }
      } else if (typeof value !== 'object') {
        sheet.addRow([key.replace(/([A-Z])/g, ' $1').replace(/^./, (s) => s.toUpperCase()), value]);
      }
    }
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateSummaryReportPDF(
    reportType: 'purchase' | 'production' | 'customer' | 'quality',
    summary: Record<string, unknown>,
    periodLabel?: string
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const titles: Record<string, string> = {
      purchase: 'Purchase Report',
      production: 'Production Report',
      customer: 'Customer Report',
      quality: 'Quality Report',
    };
    const lines: Array<{ label: string; value: string }> = [];
    const push = (label: string, value: unknown) => lines.push({ label, value: String(value ?? '—') });

    if (reportType === 'purchase') {
      push('POs in period', summary.purchaseOrdersMonth);
      push('Purchase value', summary.purchaseValueMonth);
      push('Total purchases (all time)', summary.totalPurchases);
      push('Suppliers', summary.totalSuppliers);
    } else if (reportType === 'production') {
      push('Completed orders', summary.completedProduction);
      push('Output in period', `${summary.productionOutputMonth} units`);
    } else if (reportType === 'customer') {
      push('Active customers', summary.totalCustomers);
      push('Unpaid invoices', summary.unpaidInvoices);
    } else {
      push('Passed inspections', summary.qualityPassed);
      push('Failed inspections', summary.qualityFailed);
    }

    const topCustomers = summary.topCustomers as Array<{ name: string; code: string; orderCount: number }> | undefined;
    const rows = lines.map((line) => ({ metric: line.label, value: line.value }));
    if (reportType === 'customer' && topCustomers?.length) {
      for (const c of topCustomers) {
        rows.push({ metric: `Customer: ${c.name}`, value: `${c.orderCount} orders (${c.code})` });
      }
    }

    return this.generateTabularReportPDF({
      company,
      docType: titles[reportType].toUpperCase(),
      title: `${company.name} — ${titles[reportType]}`,
      subtitle: periodLabel || 'Summary',
      columns: [
        { key: 'metric', label: 'Metric', width: 220 },
        { key: 'value', label: 'Value', width: 240 },
      ],
      rows,
      footer: `Generated ${new Date().toLocaleString('en-KE')}`,
    });
  }

  static generateTabularReportPDF(opts: {
    company: CompanyDocHeader;
    docType: string;
    title: string;
    subtitle?: string;
    columns: Array<{ key: string; label: string; width: number; align?: 'left' | 'right' | 'center' }>;
    rows: Array<Record<string, string>>;
    footer?: string;
  }): Promise<Buffer> {
    const { company, docType, title, subtitle, columns, rows, footer } = opts;
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 48, size: 'A4', bufferPages: true });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      let y = drawAmazonStyleHeader(doc, company, docType);
      doc.font('Helvetica-Bold').fontSize(12).fillColor('#0f172a').text(title, PAGE_LEFT, y);
      y += 18;
      if (subtitle) {
        doc.font('Helvetica').fontSize(9).fillColor('#64748b').text(subtitle, PAGE_LEFT, y);
        y += 16;
      }

      const tableCols = columns.map((c) => ({
        key: c.key,
        label: c.label,
        width: c.width,
        align: c.align,
      }));
      let tableY = y + 8;
      const pageRows = rows.map((row) => {
        const out: Record<string, string> = {};
        for (const col of columns) out[col.key] = row[col.key] || '';
        return out;
      });

      for (let i = 0; i < pageRows.length; i += 28) {
        if (i > 0) {
          doc.addPage();
          tableY = 50;
        }
        const chunk = pageRows.slice(i, i + 28);
        tableY = drawDocTable(
          doc,
          tableY,
          tableCols,
          chunk,
          { minBodyRows: Math.min(chunk.length, 8), footerLeft: footer }
        );
      }

      if (footer && pageRows.length <= 28) {
        doc.font('Helvetica').fontSize(8).fillColor('#64748b').text(footer, PAGE_LEFT, tableY + 8);
      }

      doc.end();
    });
  }

  static ensureReportDir() {
    if (!fs.existsSync(config.reportDir)) {
      fs.mkdirSync(config.reportDir, { recursive: true });
    }
  }

  static saveReport(filename: string, buffer: Buffer): string {
    this.ensureReportDir();
    const filepath = path.join(config.reportDir, filename);
    fs.writeFileSync(filepath, buffer);
    return filepath;
  }

  static async generateCustomerStatementPDF(
    statement: CustomerStatementResult,
    opts?: { documentTitle?: string; partyLabel?: string; footerLabel?: string; showPaybill?: boolean }
  ): Promise<Buffer> {
    const companyId = requireTenantId();
    const company = await resolveCompanyDocHeader(companyId);
    const isOutstanding = statement.mode === 'OUTSTANDING';
    const documentTitle = opts?.documentTitle || 'CUSTOMER STATEMENT';
    const partyLabel = opts?.partyLabel || 'CUSTOMER';
    const footerLabel = opts?.footerLabel || 'Customer statement';
    const showPaybill = opts?.showPaybill !== false;
    const fmt = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    const fmtKes = (n: number) => `KES ${fmt(n)}`;
    const fmtDate = (iso: string | null | undefined) => {
      if (!iso) return '—';
      const d = new Date(iso);
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      return `${dd}/${mm}/${yyyy}`;
    };

    const aging = statement.aging || {
      current: 0,
      days1_30: 0,
      days31_60: 0,
      days61_90: 0,
      days90Plus: 0,
      amountDue: statement.totalDue || 0,
    };
    const days61Plus = aging.days61_90 + aging.days90Plus;
    const asAtLabel = statement.period.from
      ? `${fmtDate(statement.period.from)} – ${fmtDate(statement.period.to)}`
      : `As at ${fmtDate(statement.period.to)}`;

    const LEFT = 48;
    const RIGHT = 547;
    const WIDTH = RIGHT - LEFT;
    const ROW_H = 22;
    const HEADER_H = 26;
    const CONTENT_BOTTOM = 668;

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({
        margin: 48,
        size: 'A4',
        bufferPages: true,
        info: {
          Title: `${documentTitle} — ${statement.customer.name}`,
          Author: company.name,
        },
      });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // —— Stationery letterhead (Amazon-style) ——
      const badgeLabel = documentTitle.includes('VENDOR')
        ? 'VENDOR STMT'
        : documentTitle.includes('OUTSTANDING')
          ? 'OUTSTANDING'
          : 'STATEMENT';
      let y = drawAmazonStyleHeader(doc, company, badgeLabel, { showPaybill });
      const partyAddress = [
        statement.customer.code ? `Code: ${statement.customer.code}` : null,
        statement.customer.address,
        statement.customer.city,
        statement.customer.phone,
      ]
        .filter(Boolean)
        .join(', ');
      y = drawPartyAndRefs(doc, y, statement.customer.name, partyAddress, [
        { label: 'Period', value: asAtLabel },
        { label: partyLabel, value: statement.customer.code || '—' },
        { label: 'Amount due', value: fmtKes(aging.amountDue) },
      ]);
      y = drawInstructionLine(doc, y, 'Account statement — please settle outstanding balances promptly');

      // —— Table ——
      type Col = { key: string; label: string; x: number; w: number; align?: 'left' | 'right' };
      const cols: Col[] = isOutstanding
        ? [
            { key: 'date', label: 'Date', x: LEFT, w: 58 },
            { key: 'ref', label: 'Invoice', x: LEFT + 62, w: 78 },
            { key: 'due', label: 'Due date', x: LEFT + 144, w: 58 },
            { key: 'status', label: 'Status', x: LEFT + 206, w: 58 },
            { key: 'invoiced', label: 'Invoiced', x: LEFT + 268, w: 72, align: 'right' },
            { key: 'paid', label: 'Paid', x: LEFT + 344, w: 68, align: 'right' },
            { key: 'balance', label: 'Balance', x: LEFT + 416, w: WIDTH - 416, align: 'right' },
          ]
        : [
            { key: 'date', label: 'Date', x: LEFT, w: 58 },
            { key: 'type', label: 'Type', x: LEFT + 62, w: 62 },
            { key: 'ref', label: 'Reference', x: LEFT + 128, w: 78 },
            { key: 'desc', label: 'Description', x: LEFT + 210, w: 120 },
            { key: 'debit', label: 'Debit', x: LEFT + 334, w: 54, align: 'right' },
            { key: 'credit', label: 'Credit', x: LEFT + 392, w: 54, align: 'right' },
            { key: 'balance', label: 'Balance', x: LEFT + 450, w: WIDTH - 450, align: 'right' },
          ];

      const drawTableHeader = (top: number) => {
        doc.rect(LEFT, top, WIDTH, HEADER_H).fill(DOC_BLUE);
        doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff');
        for (const c of cols) {
          doc.text(c.label, c.x, top + 8, { width: c.w, align: c.align || 'left' });
        }
        doc
          .rect(LEFT, top, WIDTH, HEADER_H)
          .strokeColor(DOC_BLUE)
          .lineWidth(1)
          .stroke();
        return top + HEADER_H;
      };

      const ensureSpace = (need: number) => {
        if (y + need > CONTENT_BOTTOM) {
          doc.addPage();
          y = 48;
          y = drawTableHeader(y) + 4;
        }
      };

      y = drawTableHeader(y) + 4;

      if (statement.lines.length === 0) {
        ensureSpace(40);
        doc.font('Helvetica').fontSize(10).fillColor('#64748b').text('No transactions for this statement.', LEFT, y + 8, {
          width: WIDTH,
          align: 'center',
        });
        y += 36;
      } else {
        let rowIndex = 0;
        for (const line of statement.lines) {
          ensureSpace(ROW_H + 2);
          if (rowIndex % 2 === 1) {
            doc.rect(LEFT, y - 2, WIDTH, ROW_H).fill('#f8fafc');
          }

          doc.font('Helvetica').fontSize(9).fillColor('#0f172a');
          const cells: Record<string, string> = isOutstanding
            ? {
                date: fmtDate(line.date),
                ref: line.reference,
                due: fmtDate(line.dueDate),
                status: (line.status || '').replace(/_/g, ' '),
                invoiced: fmt(line.invoiceTotal || 0),
                paid: fmt(line.paidAmount || 0),
                balance: fmt(line.balanceDue || line.debit),
              }
            : {
                date: fmtDate(line.date),
                type:
                  line.type === 'PAYMENT'
                    ? line.paymentMethod || 'Payment'
                    : line.type.replace(/_/g, ' '),
                ref: line.reference,
                desc: line.description,
                debit: line.debit ? fmt(line.debit) : '—',
                credit: line.credit ? fmt(line.credit) : '—',
                balance: fmt(line.balance),
              };

          for (const c of cols) {
            doc.text(cells[c.key] || '', c.x, y + 4, {
              width: c.w,
              align: c.align || 'left',
              ellipsis: true,
              lineBreak: false,
              height: ROW_H - 4,
            });
          }

          doc
            .moveTo(LEFT, y + ROW_H - 2)
            .lineTo(RIGHT, y + ROW_H - 2)
            .strokeColor('#e2e8f0')
            .lineWidth(0.5)
            .stroke();

          y += ROW_H;
          rowIndex += 1;
        }
      }

      // —— Aging footer (light, readable) ——
      const agingH = 92;
      if (y + agingH + 36 > CONTENT_BOTTOM) {
        doc.addPage();
        y = 48;
      }
      y += 24;

      doc.font('Helvetica-Bold').fontSize(9).fillColor('#334155').text('Aging summary', LEFT, y);
      y += 16;

      doc.roundedRect(LEFT, y, WIDTH, 68, 4).fillAndStroke('#ffffff', '#cbd5e1');

      const agingCols: { label: string; value: number; emphasize?: boolean }[] = [
        { label: 'Current', value: aging.current },
        { label: '1–30 past due', value: aging.days1_30 },
        { label: '31–60 days past due', value: aging.days31_60 },
        { label: '61–90 days past due', value: days61Plus },
        { label: 'Amount due', value: aging.amountDue, emphasize: true },
      ];
      const colW = WIDTH / agingCols.length;

      agingCols.forEach((col, i) => {
        const x = LEFT + i * colW;
        if (i > 0) {
          doc
            .moveTo(x, y + 10)
            .lineTo(x, y + 58)
            .strokeColor('#e2e8f0')
            .lineWidth(0.75)
            .stroke();
        }
        doc
          .font('Helvetica')
          .fontSize(7.5)
          .fillColor('#64748b')
          .text(col.label, x + 6, y + 14, { width: colW - 12, align: 'center' });
        doc
          .font(col.emphasize ? 'Helvetica-Bold' : 'Helvetica')
          .fontSize(col.emphasize ? 10 : 9)
          .fillColor('#0f172a')
          .text(fmtKes(col.value), x + 4, y + 36, { width: colW - 8, align: 'center' });
      });

      // Page footers
      const range = doc.bufferedPageRange();
      for (let i = 0; i < range.count; i++) {
        doc.switchToPage(i);
        doc
          .font('Helvetica')
          .fontSize(8)
          .fillColor('#94a3b8')
          .text(
            `${company.name}  ·  ${footerLabel}  ·  Page ${i + 1} of ${range.count}`,
            LEFT,
            780,
            { width: WIDTH, align: 'center' }
          );
      }

      doc.end();
    });
  }

  static async generateCustomerStatementExcel(
    statement: CustomerStatementResult,
    opts?: { documentTitle?: string; partyLabel?: string; sheetName?: string; showPaybill?: boolean }
  ): Promise<Buffer> {
    const companyId = requireTenantId();
    const company = await resolveCompanyDocHeader(companyId);
    const isOutstanding = statement.mode === 'OUTSTANDING';
    const documentTitle = opts?.documentTitle || 'CUSTOMER STATEMENT';
    const partyLabel = opts?.partyLabel || 'Customer';
    const sheetName = opts?.sheetName || 'Customer Statement';
    const showPaybill = opts?.showPaybill !== false;
    const aging = statement.aging || {
      current: 0,
      days1_30: 0,
      days31_60: 0,
      days61_90: 0,
      days90Plus: 0,
      amountDue: statement.totalDue || 0,
    };
    const days61Plus = aging.days61_90 + aging.days90Plus;
    const fmtDate = (iso: string | null | undefined) => {
      if (!iso) return '—';
      const d = new Date(iso);
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      return `${dd}/${mm}/${yyyy}`;
    };
    const asAtLabel = statement.period.from
      ? `${fmtDate(statement.period.from)} – ${fmtDate(statement.period.to)}`
      : `As at ${fmtDate(statement.period.to)}`;

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(sheetName);
    const startRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — ${documentTitle}`,
      'G',
      { showPaybill }
    );

    sheet.getCell(`A${startRow}`).value = `${partyLabel}: ${statement.customer.name}`;
    sheet.getCell(`A${startRow}`).font = { bold: true, size: 12 };
    sheet.getCell(`A${startRow + 1}`).value = asAtLabel;
    sheet.getCell(`A${startRow + 2}`).value = `Code: ${statement.customer.code}`;

    if (isOutstanding) {
      const header = sheet.getRow(startRow + 5);
      header.values = ['Date', 'Invoice', 'Due date', 'Status', 'Invoiced', 'Paid', 'Balance'];
      header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      for (const line of statement.lines) {
        sheet.addRow([
          line.date ? new Date(line.date) : null,
          line.reference,
          line.dueDate ? new Date(line.dueDate) : null,
          line.status || '',
          line.invoiceTotal || 0,
          line.paidAmount || 0,
          line.balanceDue || line.debit,
        ]);
      }
    } else {
      const header = sheet.getRow(startRow + 5);
      header.values = ['Date', 'Type', 'Reference', 'Description', 'Debit', 'Credit', 'Balance'];
      header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      for (const line of statement.lines) {
        sheet.addRow([
          line.date ? new Date(line.date) : null,
          line.type === 'PAYMENT' ? line.paymentMethod || 'Payment' : line.type,
          line.reference,
          line.description,
          line.debit || null,
          line.credit || null,
          line.balance,
        ]);
      }
    }

    sheet.addRow([]);
    const agingHeader = sheet.addRow([
      'Current',
      '1–30 past due',
      '31–60 days past due',
      '61–90 days past due',
      'Amount due',
    ]);
    agingHeader.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    agingHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    const agingValues = sheet.addRow([
      aging.current,
      aging.days1_30,
      aging.days31_60,
      days61Plus,
      aging.amountDue,
    ]);
    agingValues.getCell(5).font = { bold: true };

    sheet.columns = [
      { width: 14 },
      { width: 16 },
      { width: 20 },
      { width: 22 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  private static vendorStatementAsCustomerShape(
    statement: VendorStatementResult
  ): CustomerStatementResult {
    return {
      mode: statement.mode,
      customer: {
        id: statement.supplier.id,
        code: statement.supplier.code,
        name: statement.supplier.name,
        vatStatus: 'VAT',
        taxPin: statement.supplier.taxPin,
        email: statement.supplier.email,
        phone: statement.supplier.phone,
        address: statement.supplier.address,
        city: statement.supplier.city,
        creditLimit: null,
        creditUsed: null,
      },
      period: statement.period,
      openingBalance: statement.openingBalance,
      periodDebits: statement.periodDebits,
      periodCredits: statement.periodCredits,
      closingBalance: statement.closingBalance,
      totalDue: statement.totalDue,
      aging: statement.aging,
      lines: statement.lines,
    };
  }

  static async generateVendorStatementPDF(statement: VendorStatementResult): Promise<Buffer> {
    return this.generateCustomerStatementPDF(this.vendorStatementAsCustomerShape(statement), {
      documentTitle: 'VENDOR STATEMENT',
      partyLabel: 'VENDOR',
      footerLabel: 'Vendor statement',
      showPaybill: false,
    });
  }

  static async generateVendorStatementExcel(statement: VendorStatementResult): Promise<Buffer> {
    return this.generateCustomerStatementExcel(this.vendorStatementAsCustomerShape(statement), {
      documentTitle: 'VENDOR STATEMENT',
      partyLabel: 'Vendor',
      sheetName: 'Vendor Statement',
      showPaybill: false,
    });
  }

  static vatCustomerReportTitle(scope: VatCustomerReportResult['vatStatus']) {
    if (scope === 'VAT') return 'VAT Customers Report';
    if (scope === 'NON_VAT') return 'Non-VAT Customers Report';
    return 'VAT & Non-VAT Customers Report';
  }

  static async generateVatCustomerReportPDF(report: VatCustomerReportResult): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const title = this.vatCustomerReportTitle(report.vatStatus);
    const fmt = (n: number) =>
      Math.round(n).toLocaleString('en-KE', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    const includeStatusCol = report.vatStatus === 'ALL';

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 48, size: 'A4', bufferPages: true });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      let yHead = drawAmazonStyleHeader(doc, company, 'VAT REPORT');
      yHead = drawPartyAndRefs(doc, yHead, company.name, company.contactLine, [
        { label: 'Customers', value: String(report.count) },
        { label: 'Invoiced', value: `KES ${fmt(report.totals.invoicedTotal)}` },
        { label: 'Outstanding', value: `KES ${fmt(report.totals.outstanding)}` },
      ]);
      doc.y = drawInstructionLine(
        doc,
        yHead,
        report.vatStatus === 'NON_VAT'
          ? 'Non-VAT customers receive company invoices at 0% VAT.'
          : report.vatStatus === 'ALL'
            ? 'Combined report of VAT-registered and Non-VAT customers.'
            : 'VAT-registered customers and invoice VAT totals.'
      );

      const drawSection = (label: string, customers: VatCustomerReportResult['customers']) => {
        if (report.vatStatus === 'ALL') {
          doc.font('Helvetica-Bold').fontSize(11).fillColor('#0f172a').text(label);
          doc.moveDown(0.3);
        }

        const tableTop = doc.y;
        doc.fontSize(8).fillColor('#fff');
        doc.rect(48, tableTop, 500, 18).fill(DOC_BLUE);
        let x = 52;
        const cols = includeStatusCol
          ? [
              ['Code', 48],
              ['Name', 110],
              ['Status', 48],
              ['Tax PIN', 70],
              ['Inv', 28],
              ['Invoiced', 64],
              ['VAT', 54],
              ['Outstanding', 64],
            ]
          : [
              ['Code', 52],
              ['Name', 130],
              ['Tax PIN', 78],
              ['Inv', 30],
              ['Invoiced', 70],
              ['VAT', 58],
              ['Outstanding', 70],
            ];
        for (const [labelText, w] of cols) {
          doc.fillColor('#fff').text(String(labelText), x, tableTop + 5, { width: Number(w) });
          x += Number(w);
        }

        let y = tableTop + 22;
        doc.fillColor('#0f172a').font('Helvetica').fontSize(8);
        for (const c of customers) {
          if (y > 720) {
            doc.addPage();
            y = 50;
          }
          x = 52;
          const values = includeStatusCol
            ? [
                c.code,
                c.name,
                c.vatStatus === 'NON_VAT' ? 'Non-VAT' : 'VAT',
                c.taxPin || '—',
                String(c.invoiceCount),
                fmt(c.invoicedTotal),
                fmt(c.vatTotal),
                fmt(c.outstanding),
              ]
            : [
                c.code,
                c.name,
                c.taxPin || '—',
                String(c.invoiceCount),
                fmt(c.invoicedTotal),
                fmt(c.vatTotal),
                fmt(c.outstanding),
              ];
          values.forEach((val, i) => {
            doc.text(val, x, y, { width: Number(cols[i][1]) });
            x += Number(cols[i][1]);
          });
          y += 16;
        }
        doc.y = y + 10;
      };

      if (report.vatStatus === 'ALL') {
        drawSection(
          `VAT customers (${report.sections?.VAT.count || 0})`,
          report.customers.filter((c) => c.vatStatus === 'VAT')
        );
        drawSection(
          `Non-VAT customers (${report.sections?.NON_VAT.count || 0})`,
          report.customers.filter((c) => c.vatStatus === 'NON_VAT')
        );
      } else {
        drawSection('', report.customers);
      }

      doc.end();
    });
  }

  static async generateCustomerBalanceSummaryPDF(
    report: CustomerBalanceSummaryResult
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const fmt = (n: number) =>
      n.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const asAt = new Date(report.asOf);
    const asAtLabel = asAt.toLocaleDateString('en-KE', {
      month: 'short',
      day: 'numeric',
      year: '2-digit',
    });

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 48, size: 'A4', bufferPages: true });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageWidth = doc.page.width;
      doc.font('Helvetica-Bold').fontSize(14).fillColor('#0f172a');
      doc.text(company.name.toUpperCase(), 48, 48, { width: pageWidth - 96, align: 'center' });
      doc.moveDown(0.4);
      doc.fontSize(11).text('Customer Balance Summary (Values in Home Currency)', {
        width: pageWidth - 96,
        align: 'center',
      });
      doc.font('Helvetica').fontSize(10).fillColor('#475569');
      doc.text('All Transactions', { width: pageWidth - 96, align: 'center' });
      if (report.salesPersonName) {
        doc.text(`Sales person: ${report.salesPersonName}`, { width: pageWidth - 96, align: 'center' });
      }
      doc.moveDown(0.8);

      const left = 48;
      const right = pageWidth - 48;
      const balanceColWidth = 90;
      const nameWidth = right - left - balanceColWidth - 8;

      doc.font('Helvetica-Bold').fontSize(9).fillColor('#0f172a');
      doc.text('', left, doc.y, { width: nameWidth });
      doc.text(asAtLabel, right - balanceColWidth, doc.y - doc.currentLineHeight(), {
        width: balanceColWidth,
        align: 'right',
      });
      doc.moveDown(0.2);
      doc.moveTo(left, doc.y).lineTo(right, doc.y).strokeColor('#cbd5e1').stroke();
      doc.moveDown(0.4);

      doc.font('Helvetica').fontSize(9).fillColor('#0f172a');
      let y = doc.y;
      for (const row of report.customers) {
        if (y > 740) {
          doc.addPage();
          y = 48;
        }
        const label = row.name.toUpperCase();
        doc.text(label, left, y, { width: nameWidth, lineGap: 1 });
        const lineH = doc.heightOfString(label, { width: nameWidth });
        doc.text(fmt(row.balance), right - balanceColWidth, y, {
          width: balanceColWidth,
          align: 'right',
        });
        y += Math.max(lineH, 14) + 2;
      }

      doc.font('Helvetica-Bold').fontSize(9);
      y += 8;
      if (y > 740) {
        doc.addPage();
        y = 48;
      }
      doc.moveTo(left, y).lineTo(right, y).strokeColor('#cbd5e1').stroke();
      y += 8;
      doc.text('Total', left, y, { width: nameWidth });
      doc.text(fmt(report.totalBalance), right - balanceColWidth, y, {
        width: balanceColWidth,
        align: 'right',
      });

      doc.end();
    });
  }

  static async generateCustomerBalanceSummaryExcel(
    report: CustomerBalanceSummaryResult
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Customer Balances');
    const asAt = new Date(report.asOf).toLocaleDateString('en-KE');

    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — Customer Balance Summary`,
      'B'
    );
    sheet.getCell(`A${nextRow}`).value = 'All Transactions';
    if (report.salesPersonName) {
      sheet.getCell(`A${nextRow + 1}`).value = `Sales person: ${report.salesPersonName}`;
      sheet.getCell(`A${nextRow + 2}`).value = `As at ${asAt}`;
    } else {
      sheet.getCell(`A${nextRow + 1}`).value = `As at ${asAt}`;
    }

    const headerRow = sheet.addRow(['Customer', 'Balance']);
    headerRow.font = { bold: true };
    for (const row of report.customers) {
      sheet.addRow([row.name.toUpperCase(), row.balance]);
    }
    sheet.addRow(['Total', report.totalBalance]).font = { bold: true };
    sheet.getColumn(2).numFmt = '#,##0.00';
    sheet.columns = [{ width: 48 }, { width: 16 }];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateCustomerAgingReportPDF(
    report: CustomerAgingReportResult
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const fmt = (n: number) =>
      n.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const asAtLabel = new Date(report.asOf).toLocaleDateString('en-KE', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });

    const columns = [
      { label: 'Current', key: 'current' as const, width: 58 },
      { label: '1 - 30', key: 'days1_30' as const, width: 58 },
      { label: '31 - 60', key: 'days31_60' as const, width: 58 },
      { label: '61 - 90', key: 'days61_90' as const, width: 58 },
      { label: '> 90', key: 'days90Plus' as const, width: 58 },
      { label: 'TOTAL', key: 'total' as const, width: 68 },
    ];

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 36, size: 'A4', layout: 'landscape', bufferPages: true });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageWidth = doc.page.width;
      const left = 36;
      const right = pageWidth - 36;
      const nameWidth = 170;
      const tableWidth = columns.reduce((sum, col) => sum + col.width, 0);
      const tableLeft = right - tableWidth;

      doc.font('Helvetica-Bold').fontSize(13).fillColor('#0f172a');
      doc.text(company.name.toUpperCase(), left, 36, { width: pageWidth - 72, align: 'center' });
      doc.moveDown(0.3);
      doc.fontSize(11).text('Customer Aging Report (Values in Home Currency)', {
        width: pageWidth - 72,
        align: 'center',
      });
      doc.font('Helvetica').fontSize(9).fillColor('#475569');
      doc.text(`As at ${asAtLabel}`, { width: pageWidth - 72, align: 'center' });
      if (report.salesPersonName) {
        doc.text(`Sales person: ${report.salesPersonName}`, { width: pageWidth - 72, align: 'center' });
      }
      doc.moveDown(0.8);

      const headerY = doc.y;
      doc.font('Helvetica-Bold').fontSize(8).fillColor('#0f172a');
      doc.text('Customer', left, headerY, { width: nameWidth });
      let colX = tableLeft;
      for (const col of columns) {
        doc.text(col.label, colX, headerY, { width: col.width, align: 'right' });
        colX += col.width;
      }
      doc.moveDown(0.2);
      doc.moveTo(left, doc.y).lineTo(right, doc.y).strokeColor('#cbd5e1').stroke();
      doc.moveDown(0.35);

      let y = doc.y;
      doc.font('Helvetica').fontSize(8).fillColor('#0f172a');
      for (const row of report.customers) {
        if (y > 520) {
          doc.addPage({ layout: 'landscape' });
          y = 36;
        }
        doc.text(row.name.toUpperCase(), left, y, { width: nameWidth, lineGap: 0.5 });
        const lineH = doc.heightOfString(row.name.toUpperCase(), { width: nameWidth });
        colX = tableLeft;
        for (const col of columns) {
          doc.text(fmt(row[col.key]), colX, y, { width: col.width, align: 'right' });
          colX += col.width;
        }
        y += Math.max(lineH, 12) + 2;
      }

      y += 6;
      if (y > 520) {
        doc.addPage({ layout: 'landscape' });
        y = 36;
      }
      doc.moveTo(left, y).lineTo(right, y).strokeColor('#cbd5e1').stroke();
      y += 8;
      doc.font('Helvetica-Bold').fontSize(8);
      doc.text('TOTAL', left, y, { width: nameWidth });
      colX = tableLeft;
      for (const col of columns) {
        doc.text(fmt(report.totals[col.key]), colX, y, { width: col.width, align: 'right' });
        colX += col.width;
      }

      doc.end();
    });
  }

  static async generateCustomerAgingReportExcel(
    report: CustomerAgingReportResult
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Customer Aging');
    const asAt = new Date(report.asOf).toLocaleDateString('en-KE');

    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — Customer Aging Report`,
      'H'
    );
    sheet.getCell(`A${nextRow}`).value = `As at ${asAt}`;
    if (report.salesPersonName) {
      sheet.getCell(`A${nextRow + 1}`).value = `Sales person: ${report.salesPersonName}`;
    }

    const headerRow = sheet.addRow([
      'Customer',
      'Current',
      '1 - 30',
      '31 - 60',
      '61 - 90',
      '> 90',
      'TOTAL',
    ]);
    headerRow.font = { bold: true };
    headerRow.alignment = { horizontal: 'center' };
    headerRow.getCell(1).alignment = { horizontal: 'left' };

    for (const row of report.customers) {
      const dataRow = sheet.addRow([
        row.name.toUpperCase(),
        row.current,
        row.days1_30,
        row.days31_60,
        row.days61_90,
        row.days90Plus,
        row.total,
      ]);
      dataRow.getCell(1).alignment = { horizontal: 'left' };
      for (let i = 2; i <= 7; i++) {
        dataRow.getCell(i).numFmt = '#,##0.00';
        dataRow.getCell(i).alignment = { horizontal: 'right' };
      }
    }

    const totalRow = sheet.addRow([
      'TOTAL',
      report.totals.current,
      report.totals.days1_30,
      report.totals.days31_60,
      report.totals.days61_90,
      report.totals.days90Plus,
      report.totals.total,
    ]);
    totalRow.font = { bold: true };
    totalRow.getCell(1).alignment = { horizontal: 'left' };
    for (let i = 2; i <= 7; i++) {
      totalRow.getCell(i).numFmt = '#,##0.00';
      totalRow.getCell(i).alignment = { horizontal: 'right' };
    }

    sheet.columns = [
      { width: 42 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 16 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateVatCustomerReportExcel(report: VatCustomerReportResult): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const title = this.vatCustomerReportTitle(report.vatStatus);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet(
      report.vatStatus === 'ALL' ? 'VAT & Non-VAT' : report.vatStatus === 'VAT' ? 'VAT Customers' : 'Non-VAT Customers'
    );

    const nextRow = addExcelCompanyLetterhead(workbook, sheet, company, `${company.name} — ${title}`, 'I');
    sheet.getCell(`A${nextRow}`).value =
      `Customers: ${report.count} · Invoiced: ${report.totals.invoicedTotal} · VAT: ${report.totals.vatTotal} · Outstanding: ${report.totals.outstanding}`;
    if (report.sections) {
      sheet.getCell(`A${nextRow + 1}`).value =
        `VAT: ${report.sections.VAT.count} customers · Non-VAT: ${report.sections.NON_VAT.count} customers`;
    }

    const header = sheet.addRow([
      'Code',
      'Name',
      'VAT Status',
      'Type',
      'Tax PIN',
      'Invoices',
      'Invoiced (KES)',
      'VAT (KES)',
      'Outstanding (KES)',
    ]);
    header.font = { bold: true };

    for (const c of report.customers) {
      sheet.addRow([
        c.code,
        c.name,
        c.vatStatus === 'NON_VAT' ? 'Non-VAT' : 'VAT',
        c.type,
        c.taxPin || '',
        c.invoiceCount,
        c.invoicedTotal,
        c.vatTotal,
        c.outstanding,
      ]);
    }

    sheet.addRow([]);
    sheet.addRow([
      '',
      '',
      '',
      '',
      'Totals',
      report.count,
      report.totals.invoicedTotal,
      report.totals.vatTotal,
      report.totals.outstanding,
    ]).font = { bold: true };

    if (report.vatStatus === 'ALL' && report.sections) {
      const vatSheet = workbook.addWorksheet('VAT only');
      addExcelCompanyLetterhead(workbook, vatSheet, company, `${company.name} — VAT Customers`, 'I');
      const vatHeader = vatSheet.addRow([
        'Code',
        'Name',
        'Tax PIN',
        'Invoices',
        'Invoiced (KES)',
        'VAT (KES)',
        'Outstanding (KES)',
      ]);
      vatHeader.font = { bold: true };
      for (const c of report.customers.filter((r) => r.vatStatus === 'VAT')) {
        vatSheet.addRow([
          c.code,
          c.name,
          c.taxPin || '',
          c.invoiceCount,
          c.invoicedTotal,
          c.vatTotal,
          c.outstanding,
        ]);
      }

      const nonSheet = workbook.addWorksheet('Non-VAT only');
      addExcelCompanyLetterhead(workbook, nonSheet, company, `${company.name} — Non-VAT Customers`, 'I');
      const nonHeader = nonSheet.addRow([
        'Code',
        'Name',
        'Tax PIN',
        'Invoices',
        'Invoiced (KES)',
        'VAT (KES)',
        'Outstanding (KES)',
      ]);
      nonHeader.font = { bold: true };
      for (const c of report.customers.filter((r) => r.vatStatus === 'NON_VAT')) {
        nonSheet.addRow([
          c.code,
          c.name,
          c.taxPin || '',
          c.invoiceCount,
          c.invoicedTotal,
          c.vatTotal,
          c.outstanding,
        ]);
      }
    }

    sheet.columns = [
      { width: 12 },
      { width: 28 },
      { width: 12 },
      { width: 14 },
      { width: 16 },
      { width: 10 },
      { width: 14 },
      { width: 12 },
      { width: 16 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateLeaveBalancesExcel(
    rows: Array<{
      employeeNo: string;
      name: string;
      department: string;
      gender: string;
      type: string;
      year: number;
      entitled: number;
      used: number;
      remaining: number;
    }>,
    year: number
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Leave balances');
    addExcelCompanyLetterhead(workbook, sheet, company, `${company.name} — Leave balances ${year}`, 'I');
    const header = sheet.addRow([
      'Employee No',
      'Name',
      'Department',
      'Gender',
      'Leave type',
      'Year',
      'Entitled',
      'Used',
      'Remaining',
    ]);
    header.font = { bold: true };
    for (const r of rows) {
      sheet.addRow([
        r.employeeNo,
        r.name,
        r.department,
        r.gender,
        r.type.replace(/_/g, ' '),
        r.year,
        r.entitled,
        r.used,
        r.remaining,
      ]);
    }
    sheet.columns = [
      { width: 14 },
      { width: 24 },
      { width: 18 },
      { width: 12 },
      { width: 16 },
      { width: 8 },
      { width: 10 },
      { width: 10 },
      { width: 12 },
    ];
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateLeaveBalancesPdf(
    rows: Array<{
      employeeNo: string;
      name: string;
      department: string;
      gender: string;
      type: string;
      year: number;
      entitled: number;
      used: number;
      remaining: number;
    }>,
    year: number
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ margin: 40, size: 'A4', layout: 'landscape' });
      const chunks: Buffer[] = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.font('Helvetica-Bold').fontSize(14).fillColor(DOC_BLUE).text(company.name.toUpperCase(), 40, 36);
      doc.font('Helvetica').fontSize(9).fillColor(DOC_BLUE).text(company.contactLine || '', 40, doc.y + 2);
      doc.rect(680, 36, 100, 24).fill(DOC_BLUE);
      doc
        .font('Helvetica-Bold')
        .fontSize(11)
        .fillColor('#ffffff')
        .text('LEAVE', 680, 42, { width: 100, align: 'center' });
      doc
        .font('Helvetica-Bold')
        .fontSize(11)
        .fillColor(DOC_BLUE)
        .text(`Leave balances — ${year}`, 40, 78);
      doc.moveDown(0.6);
      doc.font('Helvetica-Bold').fontSize(9).fillColor('#ffffff');
      const colX = [40, 110, 230, 340, 400, 480, 530, 580, 640];
      const headers = ['Emp No', 'Name', 'Dept', 'Gender', 'Type', 'Year', 'Entitled', 'Used', 'Remaining'];
      const headerY = doc.y;
      doc.rect(40, headerY - 2, 740, 18).fill(DOC_BLUE);
      headers.forEach((h, i) => doc.fillColor('#ffffff').text(h, colX[i], headerY + 2, { width: 70 }));
      doc.moveDown(0.55);
      doc.font('Helvetica').fontSize(9).fillColor('#0f172a');

      for (const r of rows) {
        if (doc.y > 520) {
          doc.addPage();
        }
        const y = doc.y;
        const vals = [
          r.employeeNo,
          r.name,
          r.department,
          r.gender,
          r.type.replace(/_/g, ' '),
          String(r.year),
          String(r.entitled),
          String(r.used),
          String(r.remaining),
        ];
        vals.forEach((v, i) => doc.text(v, colX[i], y, { width: 70, lineBreak: false }));
        doc.moveDown(0.55);
      }
      doc.end();
    });
  }

  static async generateFinanceModuleReportExcel(
    report: import('./finance-module-reports.service').FinanceModuleReportResult
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Report');
    const mergeCol = report.columns.length > 6 ? 'J' : 'G';
    const nextRow = addExcelCompanyLetterhead(
      workbook,
      sheet,
      company,
      `${company.name} — ${report.title}`,
      mergeCol
    );
    let rowIdx = nextRow;
    if (report.period?.asOf) {
      sheet.getCell(`A${rowIdx}`).value = `As of: ${report.period.asOf}`;
      rowIdx += 1;
    } else if (report.period?.start || report.period?.end) {
      sheet.getCell(`A${rowIdx}`).value = `Period: ${report.period.start || '…'} to ${report.period.end || '…'}`;
      rowIdx += 1;
    }
    if (report.notice) {
      sheet.getCell(`A${rowIdx}`).value = report.notice;
      rowIdx += 1;
    }

    const headerRow = sheet.addRow(report.columns.map((c) => c.label));
    headerRow.font = { bold: true };

    for (const dataRow of report.rows) {
      sheet.addRow(
        report.columns.map((col) => {
          const v = dataRow[col.key];
          return v == null ? '' : v;
        })
      );
    }

    if (report.summary && Object.keys(report.summary).length > 0) {
      sheet.addRow([]);
      for (const [key, value] of Object.entries(report.summary)) {
        sheet.addRow([key, value]);
      }
    }

    sheet.columns = report.columns.map(() => ({ width: 18 }));
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  static async generateFinanceModuleReportPDF(
    report: import('./finance-module-reports.service').FinanceModuleReportResult
  ): Promise<Buffer> {
    const company = await resolveCompanyDocHeader(requireTenantId());
    const landscape = report.columns.length > 4;
    const pageWidth = landscape ? 800 : 515;

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({
        margin: 40,
        size: 'A4',
        layout: landscape ? 'landscape' : 'portrait',
      });
      const chunks: Buffer[] = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      doc.font('Helvetica-Bold').fontSize(14).fillColor(DOC_BLUE).text(company.name.toUpperCase(), 40, 36);
      doc.font('Helvetica').fontSize(9).fillColor(DOC_BLUE).text(company.contactLine || '', 40, doc.y + 2);
      doc.moveDown(0.8);
      doc.font('Helvetica-Bold').fontSize(11).fillColor(DOC_BLUE).text(report.title, 40);
      doc.moveDown(0.3);
      doc.font('Helvetica').fontSize(9).fillColor('#475569');
      if (report.period?.asOf) {
        doc.text(`As of ${report.period.asOf}`);
      } else if (report.period?.start || report.period?.end) {
        doc.text(`Period ${report.period.start || '…'} to ${report.period.end || '…'}`);
      }
      if (report.notice) {
        doc.moveDown(0.2);
        doc.text(report.notice);
      }
      doc.moveDown(0.6);

      const colCount = Math.max(report.columns.length, 1);
      const colWidth = Math.floor((pageWidth - 40) / colCount);

      const drawHeader = () => {
        const y = doc.y;
        doc.font('Helvetica-Bold').fontSize(8).fillColor('#ffffff');
        doc.rect(40, y - 2, pageWidth, 16).fill(DOC_BLUE);
        report.columns.forEach((col, i) => {
          doc.text(col.label, 40 + i * colWidth + 4, y + 2, {
            width: colWidth - 8,
            lineBreak: false,
          });
        });
        doc.moveDown(0.65);
      };

      drawHeader();
      doc.font('Helvetica').fontSize(8).fillColor('#0f172a');

      for (const dataRow of report.rows) {
        if (doc.y > (landscape ? 520 : 740)) {
          doc.addPage();
          drawHeader();
        }
        const y = doc.y;
        report.columns.forEach((col, i) => {
          const raw = dataRow[col.key];
          const text = raw == null || raw === '' ? '—' : String(raw);
          doc.text(text, 40 + i * colWidth + 4, y, { width: colWidth - 8, lineBreak: false });
        });
        doc.moveDown(0.55);
      }

      if (report.summary && Object.keys(report.summary).length > 0) {
        doc.moveDown(0.5);
        doc.font('Helvetica-Bold').fontSize(9).fillColor(DOC_BLUE).text('Summary');
        doc.font('Helvetica').fontSize(8).fillColor('#0f172a');
        for (const [key, value] of Object.entries(report.summary)) {
          doc.text(`${key}: ${String(value)}`);
        }
      }

      doc.end();
    });
  }
}
