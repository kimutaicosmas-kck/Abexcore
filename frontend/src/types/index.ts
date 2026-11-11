export interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  phone?: string;
  avatar?: string;
  roleId: string;
  role: { id: string; name: string; permissions?: { permission: { module: string; action: string } }[] };
  department?: { id: string; name: string };
  branch?: { id: string; name: string; code: string };
  /** When set, overrides role default modules for access control. */
  allowedModules?: string[] | null;
  permissions: string[];
  status: string;
  lastLoginAt?: string;
  createdAt?: string;
  loginHistory?: LoginHistoryEntry[];
  /** Linked HR employee profile (one login ↔ one employee). */
  employee?: {
    id: string;
    employeeNo: string;
    firstName: string;
    lastName: string;
    position?: string;
    isActive: boolean;
  } | null;
}

export interface LoginHistoryEntry {
  id: string;
  ipAddress?: string;
  userAgent?: string;
  success: boolean;
  createdAt: string;
}

export interface UserStats {
  total: number;
  active: number;
  inactive: number;
  suspended: number;
  recentLogins: number;
  byRole: { roleId: string; roleName: string; count: number }[];
}

export interface RoleWithPermissions {
  id: string;
  name: string;
  description?: string;
  isSystem: boolean;
  permissions: { permission: { id: string; module: string; action: string; description?: string } }[];
  _count?: { users: number };
}

export interface AuditLogEntry {
  id: string;
  action: string;
  module: string;
  entityType: string;
  entityId?: string;
  createdAt: string;
  user?: { firstName: string; lastName: string; email: string };
}

export interface AuthResponse {
  user: User;
  accessToken: string;
  refreshToken: string;
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  pagination?: Pagination;
  meta?: {
    superAdminQuota?: {
      scope?: 'company';
      companyId?: string;
      used: number;
      max: number;
      remaining: number;
    };
  };
}

export interface DashboardKPIs {
  salesToday: number;
  salesThisMonth: number;
  ordersInPeriod?: number;
  purchaseOrders: number;
  productionOrders: number;
  ordersAwaitingProduction: number;
  inventoryValue: number;
  rawMaterialValue?: number;
  finishedGoodsValue?: number;
  rawMaterialsLow: number;
  lowStockItems: {
    id: string;
    name: string;
    code: string;
    currentStock: number;
    minLevel: number;
    itemType?: 'RAW_MATERIAL' | 'PRODUCT';
  }[];
  finishedGoods: number;
  monthlyRevenue: number;
  monthlyProfit: number;
  monthlyExpenses: number;
  topSellingProducts: { id: string; name: string; sku: string; quantitySold: number }[];
  recentOrders: { id: string; orderNumber: string; customer: string; total: number; status: string; date: string }[];
  productionStatus: { status: string; count: number }[];
  pendingActions: { type: string; label: string; count: number; path: string }[];
  moduleSnapshots: {
    hr: { attendanceToday: number; pendingLeave: number; activeEmployees: number };
    crm: { openComplaints: number; openOpportunities: number; pipelineValue: number };
    procurement: { pendingRequisitions: number; openRfqs: number; activePurchaseOrders: number };
    finance: { overdueInvoices: number; accountsReceivable: number; monthlyProfit: number };
  };
  lastUpdated: string;
  period?: { from: string; to: string };
}

export interface DashboardCharts {
  days: number;
  salesTrend: { date: string; amount: number }[];
  productCategories: { category: string; count: number }[];
}

export interface SalesPersonRef {
  id: string;
  firstName: string;
  lastName: string;
}

export type CustomerVatStatus = 'VAT' | 'NON_VAT';

export interface Customer {
  id: string;
  code: string;
  name: string;
  type: string;
  email?: string;
  phone?: string;
  address?: string;
  city?: string;
  taxPin?: string;
  /** VAT = taxable invoices; NON_VAT = company invoices at 0% VAT. */
  vatStatus?: CustomerVatStatus;
  creditLimit: number;
  creditUsed: number;
  paymentTerms?: number;
  notes?: string;
  isActive: boolean;
  salesPersonId?: string | null;
  salesPerson?: SalesPersonRef | null;
  contacts?: CustomerContact[];
  _count?: { salesOrders: number; invoices: number; complaints: number; opportunities: number };
}

export interface CustomerContact {
  id: string;
  name: string;
  title?: string;
  email?: string;
  phone?: string;
  isPrimary: boolean;
}

export interface Complaint {
  id: string;
  customerId: string;
  subject: string;
  description: string;
  priority: string;
  status: string;
  resolution?: string;
  resolvedAt?: string;
  createdAt: string;
  customer?: { id: string; name: string; code: string };
}

export interface Opportunity {
  id: string;
  customerId: string;
  title: string;
  value: number;
  stage: string;
  probability: number;
  expectedCloseDate?: string;
  status: string;
  notes?: string;
  createdAt: string;
  customer?: { id: string; name: string; code: string };
}

export interface Warranty {
  id: string;
  customerId: string;
  productId: string;
  serialNumber?: string;
  startDate: string;
  endDate: string;
  notes?: string;
  customer?: { id: string; name: string; code: string };
  product?: { id: string; name: string; sku: string };
}

export interface CrmStats {
  customers: { total: number; active: number; inactive: number };
  complaints: { open: number; resolved: number };
  opportunities: { open: number; pipelineValue: number; won: number };
  warranties: { total: number; expiringSoon: number };
}

export interface ProductCategoryOption {
  id: string;
  name: string;
  sortOrder?: number;
  isActive?: boolean;
  usageCount?: number;
}

export interface CatalogManageItem {
  id: string;
  name: string;
  sortOrder: number;
  isActive: boolean;
  usageCount?: number;
}

export interface Product {
  id: string;
  sku: string;
  barcode?: string;
  name: string;
  categoryId: string;
  category?: { id: string; name: string };
  description?: string;
  imageUrl?: string;
  manufacturingCost: number;
  sellingPrice: number;
  distributorPrice: number;
  retailPrice: number;
  minStockLevel: number;
  isActive: boolean;
  stockLevels?: StockLevel[];
  /** Sum of on-hand qty in finished-goods warehouses (matches Inventory). */
  onHand?: number;
  reservedQty?: number;
  availableQty?: number;
  unitCost?: number;
  inventoryValue?: number;
}

export interface ProductStats {
  total: number;
  active: number;
  inactive: number;
  finishedGoodsQty: number;
  byCategory: { categoryId: string; category: string; count: number }[];
}

export interface InventoryStats {
  materialsCount: number;
  rawMaterialsInStock?: number;
  finishedGoodsInStock?: number;
  lowMaterialStockCount?: number;
  warehouses: number;
  lowStockCount: number;
  inventoryValue: number;
  rawMaterialValue?: number;
  finishedGoodsValue?: number;
  transfersToday: number;
}

export interface ProcurementStats {
  pendingRequisitions: number;
  openRfqs: number;
  activePurchaseOrders: number;
  activePoValue: number;
  goodsReceiptsMonth: number;
  suppliers: number;
}

export interface GoodsReceipt {
  id: string;
  grnNumber: string;
  receiptDate: string;
  status: string;
  inspectionStatus: string;
  notes?: string;
  supplier?: { name: string };
  purchaseOrder?: { poNumber: string };
  items?: {
    id: string;
    quantity: number;
    unit: string;
    unitCost: number;
    batchNumber?: string;
    rawMaterialId?: string;
  }[];
  inspections?: { id: string; inspectionNo: string; status: string }[];
}

export interface InventoryTransaction {
  id: string;
  type: string;
  quantity: number;
  batchNumber?: string;
  notes?: string;
  referenceType?: string;
  createdAt: string;
  warehouse?: { name: string; code: string };
}

export interface MaterialTypeOption {
  id: string;
  name: string;
  sortOrder?: number;
  isActive?: boolean;
  usageCount?: number;
}

export interface RawMaterial {
  id: string;
  code: string;
  name: string;
  typeId: string;
  materialType?: { id: string; name: string };
  unit: string;
  unitCost: number;
  /** Weighted average from stock levels when available (materials list API). */
  effectiveUnitCost?: number;
  /** Unit weight in kg (optional). */
  weight?: number | null;
  minStockLevel: number;
  supplier?: { id: string; name: string };
  stockLevels?: StockLevel[];
}

export interface Supplier {
  id: string;
  code: string;
  name: string;
  email?: string;
  phone?: string;
  city?: string;
  leadTimeDays: number;
  rating: number;
  isActive: boolean;
}

export interface StockLevel {
  id: string;
  quantity: number;
  unitCost: number;
  batchNumber?: string;
  warehouse: { id: string; name: string; code: string };
  product?: Product;
  rawMaterial?: RawMaterial;
}

export interface SalesOrder {
  id: string;
  orderNumber: string;
  customer: Customer;
  status: string;
  orderDate: string;
  /** Business / sale date used for day filters and invoice dating. */
  requiredDate?: string | null;
  totalAmount: number;
  /** Customer's own PO / LPO number — carried onto the sales invoice. */
  customerPoNumber?: string | null;
  salesPersonId?: string | null;
  salesPerson?: SalesPersonRef | null;
  createdBy?: SalesPersonRef | null;
  items: SalesOrderItem[];
  invoices?: { id: string; invoiceNumber: string; status: string; totalAmount: number }[];
  deliveries?: {
    id: string;
    deliveryNo: string;
    status: string;
    items?: { id?: string; productId: string; quantity: number }[];
  }[];
  productionOrders?: { id: string; orderNumber: string; status: string }[];
}

export interface SalesOrderItem {
  id: string;
  productId: string;
  quantity: number;
  deliveredQty?: number;
  unitPrice: number;
  discount?: number;
  totalPrice: number;
  product: Product;
}

export interface ProductionOrder {
  id: string;
  orderNumber: string;
  productId?: string;
  product: Product;
  quantity: number;
  completedQty: number;
  rejectedQty?: number;
  status: string;
  priority: string;
  estimatedCost?: number;
  actualCost?: number;
  scheduledStart?: string;
  notes?: string;
  machine?: { id: string; name: string };
  consumption?: Array<{
    id: string;
    rawMaterialId: string;
    plannedQty: number;
    actualQty?: number;
    wasteQty?: number;
    unit?: string;
    rawMaterial?: RawMaterial;
  }>;
}

export interface PurchaseOrder {
  id: string;
  poNumber: string;
  supplier: Supplier;
  status: string;
  orderDate: string;
  totalAmount: number;
  items: { id: string; description: string; quantity: number; unitPrice: number }[];
}

export interface InvoiceItem {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate?: number;
  totalPrice: number;
}

export interface Payment {
  id: string;
  paymentNumber: string;
  invoiceId?: string;
  amount: number;
  method?: string;
  reference?: string;
  paymentDate: string;
  createdAt?: string;
  adjustedAt?: string | null;
  voidedAt?: string | null;
  voidReason?: string | null;
  isReconciled?: boolean;
  editable?: boolean;
  editBlockedReason?: string | null;
  voidable?: boolean;
  voidBlockedReason?: string | null;
  /** True when payment date is in the same calendar week as the invoice date. */
  paidSameWeekAsInvoice?: boolean;
  /** True when payment date is in the same calendar month as the invoice date. */
  paidSameMonthAsInvoice?: boolean;
  invoice?: {
    id: string;
    invoiceNumber: string;
    invoiceDate?: string;
    customer?: { name: string };
    supplier?: { name: string };
    salesOrder?: { id: string; orderNumber: string; orderDate: string } | null;
  };
  allocations?: {
    id: string;
    amount: number;
    invoice?: {
      id: string;
      invoiceNumber: string;
      customer?: { name: string };
      supplier?: { name: string };
    };
  }[];
}

export interface Invoice {
  id: string;
  invoiceNumber: string;
  type: string;
  customer?: Customer;
  supplier?: Supplier;
  invoiceDate: string;
  dueDate?: string;
  subtotal?: number;
  taxAmount?: number;
  totalAmount: number;
  paidAmount: number;
  /** Sum of linked credit notes (returns) applied against this sales invoice. */
  creditedAmount?: number;
  /** Remaining amount due after cash paid and credit notes. */
  balanceDue?: number;
  status: string;
  /** Customer's purchase order / LPO number. */
  customerPoNumber?: string | null;
  fiscalStatus?: string;
  etimsControlCode?: string;
  etimsQrCode?: string;
  notes?: string;
  items?: InvoiceItem[];
  payments?: Payment[];
  creditNotes?: {
    id: string;
    invoiceNumber: string;
    totalAmount: number | string;
    status: string;
    notes?: string | null;
    createdAt?: string;
  }[];
  originalInvoiceId?: string | null;
  originalInvoice?: {
    id: string;
    invoiceNumber: string;
    totalAmount: number | string;
    status: string;
    customer?: { id: string; name: string };
  } | null;
  salesOrder?: {
    id: string;
    orderNumber: string;
    customerPoNumber?: string | null;
    salesPersonId?: string | null;
    salesPerson?: SalesPersonRef | null;
    createdBy?: SalesPersonRef | null;
  } | null;
}

export interface Employee {
  id: string;
  employeeNo: string;
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  gender?: 'MALE' | 'FEMALE' | 'UNSPECIFIED';
  position?: string;
  hireDate?: string;
  departmentId?: string;
  userId?: string | null;
  department?: { id?: string; name: string };
  salary: number;
  isActive: boolean;
  /** Linked system login. */
  user?: {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    status: string;
  } | null;
}

export interface LeaveBalanceRow {
  id: string;
  type: string;
  year: number;
  entitledDays: number;
  usedDays: number;
  remainingDays: number;
  notes?: string | null;
}

export interface LeaveBalancesPayload {
  year: number;
  employee: {
    id: string;
    employeeNo: string;
    name: string;
    gender: string;
  };
  balances: LeaveBalanceRow[];
}

export interface StaffOnLeaveRow {
  id: string;
  type: string;
  startDate: string;
  endDate: string;
  days: number;
  reason?: string | null;
  employee: {
    id: string;
    employeeNo: string;
    name: string;
    department?: string | null;
    position?: string | null;
  };
}

export interface Machine {
  id: string;
  code: string;
  name: string;
  type: string;
  status: string;
  capacity?: string;
  location?: string;
}

export interface QualityStats {
  total: number;
  pending: number;
  passed: number;
  failed: number;
  conditional: number;
  passRate: number;
}

export interface QualityInspection {
  id: string;
  inspectionNo: string;
  type: string;
  status: string;
  result?: string;
  defectsFound: number;
  correctiveAction?: string;
  inspectedAt?: string;
  createdAt: string;
  goodsReceipt?: { grnNumber: string; supplier?: { name: string } };
  productionOrder?: { orderNumber: string; product?: { name: string; sku: string } };
  product?: { name: string; sku: string };
}

export interface SalesStats {
  todayOrders: number;
  pendingOrders: number;
  ordersThisMonth: number;
  successfulOrders: number;
  /** Sum of COMPLETED/DELIVERED order totals in the focus month. */
  successfulMonthSales: number;
  monthlyOrderValue: number;
  allTimeOrders: number;
  /** Sum of all sales order totals (all time). */
  allTimeSales: number;
  openOrders: number;
  pipelineValue: number;
  pendingQuotations: number;
  quotationValue: number;
  monthlyRevenue: number;
  todaySales: number;
  /** YYYY-MM-DD day used for day/month KPI windows. */
  focusDate?: string;
}

export interface SalesQuotation {
  id: string;
  quotationNo: string;
  customer?: Customer;
  status: string;
  validUntil?: string;
  totalAmount: number;
  subtotal: number;
  taxAmount: number;
  notes?: string;
  items: SalesOrderItem[];
  salesOrders?: { id: string; orderNumber: string; status: string }[];
}

export interface DeliveryStats {
  pending: number;
  inTransit: number;
  deliveredToday: number;
  deliveredMonth: number;
  activeVehicles: number;
  motorcycles: number;
  trucks: number;
  lorries: number;
}

export type VehicleType = 'MOTORCYCLE' | 'TRUCK' | 'LORRY';

export const VEHICLE_TYPE_OPTIONS = [
  { value: '', label: 'All fleet types' },
  { value: 'MOTORCYCLE', label: 'Motorcycle' },
  { value: 'TRUCK', label: 'Truck' },
  { value: 'LORRY', label: 'Lorry' },
] as const;

export const VEHICLE_TYPE_FORM_OPTIONS = [
  { value: 'MOTORCYCLE', label: 'Motorcycle — small parcels & city runs' },
  { value: 'TRUCK', label: 'Truck — medium loads' },
  { value: 'LORRY', label: 'Lorry — bulk & long haul' },
] as const;

export function vehicleTypeLabel(type: VehicleType | string): string {
  const map: Record<string, string> = {
    MOTORCYCLE: 'Motorcycle',
    TRUCK: 'Truck',
    LORRY: 'Lorry',
  };
  return map[type] || type;
}

export interface Vehicle {
  id: string;
  registration: string;
  type: VehicleType;
  make?: string;
  model?: string;
  capacity?: string;
  isHired?: boolean;
  isActive: boolean;
}

export interface DeliveryNote {
  id: string;
  deliveryNo: string;
  status: string;
  driverId?: string | null;
  deliveryTripId?: string | null;
  stopSequence?: number | null;
  waybillNo?: string | null;
  scheduledDate?: string;
  deliveredAt?: string;
  createdAt?: string;
  proofOfDelivery?: string;
  notes?: string;
  salesOrder: SalesOrder & { customer: Customer };
  vehicle?: Vehicle;
  driver?: { id: string; firstName: string; lastName: string; email: string };
  deliveryTrip?: Pick<DeliveryTrip, 'id' | 'tripNo' | 'status' | 'waybillNo'>;
  items: { id: string; productId: string; quantity: number }[];
  returnableItems?: {
    productId: string;
    deliveryItemId: string;
    quantity: number;
    alreadyReturned: number;
    returnableQty: number;
    productName: string;
    sku?: string;
    unitPrice: number;
  }[];
  salesReturns?: {
    id: string;
    returnNo: string;
    reason: string;
    createdAt: string;
    creditNote?: { id: string; invoiceNumber: string; totalAmount: number | string };
    originalInvoice?: {
      id: string;
      invoiceNumber: string;
      totalAmount: number | string;
      paidAmount?: number | string;
      status?: string;
    };
    items: { productId: string; quantity: number }[];
  }[];
  invoices?: {
    id: string;
    invoiceNumber: string;
    type: string;
    totalAmount: number | string;
    paidAmount: number | string;
    status: string;
  }[];
}

export interface DeliveryTrip {
  id: string;
  tripNo: string;
  status: string;
  waybillNo?: string | null;
  scheduledDate?: string;
  createdAt?: string;
  notes?: string;
  vehicle?: Vehicle;
  driver?: { id: string; firstName: string; lastName: string; email: string };
  stops: DeliveryNote[];
}

export interface Notification {
  id: string;
  type: string;
  title: string;
  message: string;
  link?: string;
  isRead: boolean;
  createdAt: string;
}

export interface CollectionRateSnapshot {
  rate: number;
  collected: number;
  billed: number;
  outstanding: number;
  invoiceCount: number;
  onTimeRate: number;
  onTimeCollected: number;
  periodStart: string;
  periodEnd: string;
  label: string;
}

export interface FinanceStats {
  totalSales: number;
  totalPurchases: number;
  accountsReceivable: number;
  accountsPayable: number;
  /** Cash collected this month (by payment date). */
  paymentsReceived: number;
  /** All-time customer collections on sales invoices. */
  allCollections: number;
  overdueInvoices: number;
  monthlyRevenue: number;
  journalEntries: number;
  /** Due-cohort collection rate for the current month. */
  collectionRate?: CollectionRateSnapshot;
}

export interface FinanceOverview {
  arAging: {
    buckets: {
      current: { amount: number; count: number };
      days1_30: { amount: number; count: number };
      days31_60: { amount: number; count: number };
      days61_90: { amount: number; count: number };
      days90Plus: { amount: number; count: number };
    };
    totalOutstanding: number;
    topOverdue: {
      id: string;
      invoiceNumber: string;
      customerName: string;
      balance: number;
      daysPastDue: number;
      bucket: string;
    }[];
  };
  cashFlow: {
    days: number;
    trend: { date: string; inflow: number; outflow: number; net: number }[];
    totalInflow: number;
    totalOutflow: number;
    net: number;
  };
  collectionRate?: CollectionRateSnapshot;
  collectionTrend?: CollectionRateSnapshot[];
}

export interface HrStats {
  totalEmployees: number;
  activeEmployees: number;
  pendingLeave: number;
  unpaidPayroll: number;
  payrollDue: number;
  attendanceToday: number;
  pendingAdvances?: number;
  activeAdvances?: number;
  advancesOutstanding?: number;
}

export type SalaryAdvanceStatus =
  | 'PENDING'
  | 'ACTIVE'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'WRITTEN_OFF';

export type SalaryAdvanceRepaymentMethod =
  | 'PAYROLL'
  | 'CASH'
  | 'BANK_TRANSFER'
  | 'MPESA'
  | 'MANUAL';

export interface SalaryAdvanceRepayment {
  id: string;
  amount: number;
  method: SalaryAdvanceRepaymentMethod;
  isApplied: boolean;
  paidAt?: string | null;
  notes?: string | null;
  createdAt?: string;
  recordedBy?: { id: string; firstName: string; lastName: string } | null;
  payrollRecord?: {
    id: string;
    periodStart: string;
    periodEnd: string;
    isPaid: boolean;
  } | null;
}

export interface SalaryAdvance {
  id: string;
  advanceNo: string;
  employeeId: string;
  amount: number;
  monthlyDeduction: number;
  remainingBalance: number;
  totalRepaid: number;
  installments: number;
  reason?: string | null;
  notes?: string | null;
  status: SalaryAdvanceStatus;
  deductionStartDate: string;
  requestedAt?: string;
  approvedAt?: string | null;
  rejectedAt?: string | null;
  rejectionReason?: string | null;
  disbursedAt?: string | null;
  cancelledAt?: string | null;
  cancelReason?: string | null;
  employee: {
    id: string;
    employeeNo: string;
    firstName: string;
    lastName: string;
    salary: number;
    isActive: boolean;
  };
  createdBy?: { id: string; firstName: string; lastName: string } | null;
  approvedBy?: { id: string; firstName: string; lastName: string } | null;
  repayments?: SalaryAdvanceRepayment[];
  schedule?: { dueDate: string; amount: number }[];
}

export interface SalaryAdvanceStats {
  pendingApproval: number;
  activeAdvances: number;
  completedAdvances: number;
  outstandingBalance: number;
  recoveredThisMonth: number;
}

export interface MaintenanceStats {
  totalMachines: number;
  operational: number;
  openRequests: number;
  completedMonth: number;
  overdueRequests: number;
}

export interface ReportsOverview {
  totalSales: number;
  totalPurchases: number;
  completedProduction: number;
  totalCustomers: number;
  totalSuppliers: number;
  purchaseOrdersMonth: number;
  purchaseValueMonth: number;
  productionOutputMonth: number;
  unpaidInvoices: number;
  qualityPassed: number;
  qualityFailed: number;
  topCustomers: { id: string; name: string; code: string; orderCount: number }[];
}

export interface SalesOfficerOption {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface SalesByPersonSummary {
  invoiceCount: number;
  totalSales: number;
  totalPaid: number;
  outstanding: number;
  bySalesPerson: {
    id: string;
    name: string;
    invoiceCount: number;
    totalSales: number;
    totalPaid: number;
  }[];
}

export interface SalesByPersonRow {
  id: string;
  invoiceNumber: string;
  orderNumber: string;
  orderId: string | null;
  invoiceDate: string;
  customerId: string | null;
  customerName: string;
  customerCode: string;
  salesPersonId: string | null;
  salesPersonName: string;
  totalAmount: number;
  paidAmount: number;
  balance: number;
  status: string;
}

export interface SalesByPersonReport {
  summary: SalesByPersonSummary;
  rows: SalesByPersonRow[];
  pagination: Pagination;
}

export interface ProductsSoldRow {
  productId: string;
  sku: string;
  name: string;
  category: string;
  qtySold: number;
  onHand: number;
  reservedQty: number;
  availableQty: number;
  minStockLevel: number;
  needsRestock: boolean;
  suggestedRestockQty: number;
}

export interface ProductsSoldReport {
  period: { startDate: string | null; endDate: string | null };
  summary: {
    productCount: number;
    totalQtySold: number;
    needsRestockCount: number;
  };
  rows: ProductsSoldRow[];
  pagination: Pagination;
}

export interface SalesPerformerRow {
  rank: number;
  salesPersonId: string;
  name: string;
  email: string;
  orderCount: number;
  orderValue: number;
  invoiceCount: number;
  invoiced: number;
  collected: number;
    outstanding: number;
    monthlyTarget: number;
  monthInvoiced: number;
  achievementPercent: number | null;
}

export interface SalesTeamPerformance {
  period: { from: string; to: string };
  summary: {
    salesPeople: number;
    orderCount: number;
    orderValue: number;
    invoiceCount: number;
    invoiced: number;
    /** Company-wide invoiced (same rule as Dashboard this-month sales). */
    companyInvoiced?: number;
    /** Invoiced not attributed to any sales officer (house / admin sales). */
    houseInvoiced?: number;
    collected: number;
    outstanding: number;
    avgAchievement: number | null;
  };
  performers: SalesPerformerRow[];
}

export interface MaintenanceRequest {
  id: string;
  type: string;
  description: string;
  status: string;
  scheduledDate?: string;
  completedDate?: string;
  cost: number;
  notes?: string;
  machine: Machine;
}

export interface CompanySettings {
  id: string;
  slug?: string;
  name: string;
  legalName?: string;
  registrationNo?: string;
  taxPin?: string;
  email?: string;
  phone?: string;
  address?: string;
  currency?: string;
  vatRate: number;
  logo?: string | null;
  qualityModuleEnabled?: boolean;
  coopPaybillNumber?: string | null;
  mpesaAccountNumber?: string | null;
  welcomeMessage?: string | null;
  branches?: { id: string; name: string; code: string; city: string }[];
  taxRates?: { id: string; name: string; rate: number; isDefault: boolean }[];
}

export interface WorkspaceSettings {
  id: string;
  slug: string;
  name: string;
  isActive: boolean;
  qualityModuleEnabled: boolean;
  logo?: string | null;
  currency: string;
  vatRate: number;
  userCount: number;
  activeUsers: number;
}

export interface RegisteredCompany {
  id: string;
  slug: string;
  name: string;
  logo?: string | null;
  email?: string | null;
  phone?: string | null;
  /** Super Admin sign-in email (kept in sync when platform owner edits contact email). */
  adminLoginEmail?: string | null;
  isActive: boolean;
  userCount: number;
  createdAt: string;
  enabledModules?: string[] | null;
  qualityModuleEnabled?: boolean;
  brandMode?: 'abexcore' | 'unique' | string | null;
  brandPrimary?: string | null;
  brandAccent?: string | null;
  docPrimaryColor?: string | null;
}

export interface TenantTeamMember {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  status: string;
  lastLoginAt?: string | null;
  role: { name: string };
}

export interface LeaveRequest {
  id: string;
  type: string;
  startDate: string;
  endDate: string;
  reason?: string;
  status: string;
  decisionNote?: string;
  approvedAt?: string;
  employee: { firstName: string; lastName: string; employeeNo: string };
  requestedBy?: { firstName: string; lastName: string } | null;
  approvedBy?: { firstName: string; lastName: string } | null;
}

export interface PayrollRecord {
  id: string;
  periodStart: string;
  periodEnd: string;
  basicSalary?: number;
  allowances?: number;
  paye?: number;
  nssf?: number;
  shif?: number;
  housingLevy?: number;
  advanceDeduction?: number;
  deductions?: number;
  netPay: number;
  isPaid: boolean;
  employee: { firstName: string; lastName: string; employeeNo: string };
}

export interface MySalesPeriodMetrics {
  sales: number;
  invoiced: number;
  paid: number;
  outstanding: number;
  orderCount: number;
  invoicedOrderCount: number;
}

export interface MySalesOverview {
  today: MySalesPeriodMetrics;
  week: MySalesPeriodMetrics;
  month: MySalesPeriodMetrics;
  monthlyTarget: number;
  monthAchievementPercent: number | null;
}

export interface MySalesSummary {
  totalSales: number;
  totalInvoiced: number;
  totalPaid: number;
  outstanding: number;
  invoiceCount: number;
  monthlyTarget: number;
  monthInvoiced?: number;
  achievementPercent: number | null;
  ordersByStatus: { status: string; count: number; value: number }[];
}

export interface MySalesOrderRow {
  id: string;
  orderNumber: string;
  customerName: string;
  customerCode: string;
  orderDate: string;
  status: string;
  totalAmount: number;
  invoicedAmount: number;
  paidAmount: number;
  invoiceCount?: number;
  isOverInvoiced?: boolean;
}

export interface MySalesDashboard {
  salesPerson: { id: string; name: string; email: string };
  period: { from: string; to: string };
  overview: MySalesOverview;
  summary: MySalesSummary;
  orders: MySalesOrderRow[];
  pagination: Pagination;
}

export interface SalesTargetRow {
  salesPersonId: string;
  name: string;
  email: string;
  year: number;
  month: number;
  targetAmount: number;
}

export interface SystemMetrics {
  capturedAt: string;
  scope: 'host' | 'container';
  host: {
    hostname: string;
    platform: string;
    uptimeSeconds: number;
    cpuCount: number;
    cpuModel: string;
    cpuUsagePercent: number | null;
    loadAverage: { load1: number; load5: number; load15: number };
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    freeBytes: number;
    usedPercent: number;
  };
  disk: {
    mount: string;
    totalBytes: number;
    freeBytes: number;
    usedBytes: number;
    usedPercent: number;
  } | null;
  process: {
    pid: number;
    uptimeSeconds: number;
    memory: {
      rssBytes: number;
      heapUsedBytes: number;
      heapTotalBytes: number;
      externalBytes: number;
    };
    clusterWorkers: number;
    workerCrashes: number | null;
  };
  mysql: {
    threadsConnected: number | null;
    maxConnections: number | null;
    threadsRunning: number | null;
    poolLimit: number;
  };
  redis: {
    configured: boolean;
    connected: boolean;
    usedMemoryBytes: number | null;
    usedMemoryPeakBytes: number | null;
    maxMemoryBytes: number | null;
    usedMemoryHuman: string | null;
  };
  queue: {
    configured: boolean;
    connected: boolean;
    waiting: number;
    active: number;
    failed: number;
    recentFailed: {
      id: string;
      name: string;
      failedAt: string;
      error: string;
    }[];
  };
  api: {
    sampleCount: number;
    requestCount: number;
    errorCount: number;
    avgMs: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
  };
  runtime: {
    nodeVersion: string;
    environment: string;
  };
}
