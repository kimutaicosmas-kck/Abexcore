import { useState, useEffect } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Plus,
  ShoppingCart,
  FileText,
  Receipt,
  AlertTriangle,
  ChevronRight,
  Download,
  Target,
  Pencil,
  XCircle,
  Truck,
  CircleCheck,
  DollarSign,
  Layers,
  UserRound,
  FileSpreadsheet,
} from 'lucide-react';
import { operationsApi } from '../services/api';
import { downloadFile } from '../utils/download';
import {
  PageHeader,
  Table,
  Badge,
  Button,
  Input,
  Select,
  StatCard,
  StatGrid,
  Card,
  Alert,
  EmptyState,
  DataPanel,
  TablePagination,
  formatCurrency,
  formatDate,
  getStatusBadge,
  PageToolbar,
  ConfirmDialog,
  getApiErrorMessage,
  PanelFilters,
  ActionChip,
  ActionChipLink,
} from '../components/ui';
import { Modal } from '../components/ui/Modal';
import { SalesOrderForm } from '../components/forms/SalesOrderForm';
import { SalesOrderEditForm } from '../components/forms/SalesOrderEditForm';
import { SalesOrderReassignForm } from '../components/forms/SalesOrderReassignForm';
import { QuotationForm } from '../components/forms/QuotationForm';
import { useAuth } from '../contexts/AuthContext';
import { canManageSalesTargets, isSalesBookOwner } from '../utils/salesTargets';
import {
  formatMonthLabel,
  isSalesOrderReassignableToday,
  monthBounds,
  previousMonthInput,
  toLocalDateInput,
  toMonthInput,
} from '../utils/salesDate';
import { SalesOrder, SalesQuotation, SalesStats } from '../types';
import {
  SalesOrderPeriod,
  SalesOrderPeriodSelect,
} from '../components/sales/SalesPeriodSelect';

const COMPANY_TABS = ['Sales Orders', 'Quotations'];
const MY_BOOK_TABS = ['My Orders', 'Quotations'];

const ORDER_STATUS_OPTIONS = [
  { value: '', label: 'All statuses' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'CONFIRMED', label: 'Confirmed' },
  { value: 'IN_PRODUCTION', label: 'In Production' },
  { value: 'READY', label: 'Ready' },
  { value: 'PARTIALLY_DELIVERED', label: 'Partially Delivered' },
  { value: 'DISPATCHED', label: 'Dispatched' },
  { value: 'DELIVERED', label: 'Delivered' },
  { value: 'COMPLETED', label: 'Completed' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

const QUOTE_STATUS_OPTIONS = [
  { value: '', label: 'All statuses' },
  { value: 'DRAFT', label: 'Draft' },
  { value: 'PENDING', label: 'Pending' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

const EDITABLE_ORDER_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'IN_PRODUCTION',
  'READY',
  'PARTIALLY_DELIVERED',
  'DISPATCHED',
];

const CANCELLABLE_ORDER_STATUSES = ['PENDING', 'CONFIRMED', 'IN_PRODUCTION', 'READY'];

const NEXT_STATUS: Record<string, { status: string; label: string }> = {
  PENDING: { status: 'CONFIRMED', label: 'Confirm' },
  DISPATCHED: { status: 'COMPLETED', label: 'Complete' },
  DELIVERED: { status: 'COMPLETED', label: 'Complete' },
};

function todayDateInput(date = new Date()) {
  return toLocalDateInput(date);
}

function canCancelOrder(status: string, isSalesOfficer: boolean): boolean {
  if (!CANCELLABLE_ORDER_STATUSES.includes(status)) return false;
  if (isSalesOfficer) return ['PENDING', 'CONFIRMED'].includes(status);
  return true;
}

function getNextOrderAction(
  status: string,
  isSalesOfficer: boolean
): { status: string; label: string } | null {
  if (isSalesOfficer && status === 'CONFIRMED') return null;
  if (!isSalesOfficer && status === 'CONFIRMED') {
    return { status: 'READY', label: 'Mark Ready for Delivery' };
  }
  const next = NEXT_STATUS[status];
  if (!next) return null;
  if (status === 'CONFIRMED') return null;
  return next;
}

export function SalesPage() {
  const queryClient = useQueryClient();
  const { hasPermission, isSalesOfficer, user } = useAuth();
  const myBook = isSalesBookOwner(user?.role?.name);
  const tabs = myBook ? MY_BOOK_TABS : COMPANY_TABS;
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const orderIdFromUrl = searchParams.get('orderId');
  const [activeTab, setActiveTab] = useState(0);
  const [orderPage, setOrderPage] = useState(1);
  const [quotePage, setQuotePage] = useState(1);
  const [orderSearch, setOrderSearch] = useState('');
  const [quoteSearch, setQuoteSearch] = useState('');
  const [orderStatus, setOrderStatus] = useState('');
  const [orderSalesPersonId, setOrderSalesPersonId] = useState('');
  const [quoteStatus, setQuoteStatus] = useState('');
  const [orderDate, setOrderDate] = useState(() => todayDateInput());
  const [orderFrom, setOrderFrom] = useState('');
  const [orderTo, setOrderTo] = useState('');
  const [orderPeriod, setOrderPeriod] = useState<SalesOrderPeriod>('today');
  const [orderModalOpen, setOrderModalOpen] = useState(false);
  const [quotationModalOpen, setQuotationModalOpen] = useState(false);
  const [editingQuotationId, setEditingQuotationId] = useState<string | undefined>();
  const [editingPendingQuoteId, setEditingPendingQuoteId] = useState<string | undefined>();
  const [selectedOrder, setSelectedOrder] = useState<SalesOrder | null>(null);
  const [selectedQuote, setSelectedQuote] = useState<SalesQuotation | null>(null);
  const [orderDetailOpen, setOrderDetailOpen] = useState(false);
  const [quoteDetailOpen, setQuoteDetailOpen] = useState(false);
  const [statusFeedback, setStatusFeedback] = useState<{ text: string; variant: 'error' | 'info' } | null>(null);
  const [quoteFeedback, setQuoteFeedback] = useState<{ text: string; variant: 'error' | 'info' } | null>(null);
  const [pendingStatusChange, setPendingStatusChange] = useState<{ id: string; status: string; label: string } | null>(null);
  const [pendingDraftDiscard, setPendingDraftDiscard] = useState<{ id: string; label: string } | null>(null);
  const [orderEditMode, setOrderEditMode] = useState(false);
  const [orderReassignOpen, setOrderReassignOpen] = useState(false);
  const [selectedDeliveryOrderIds, setSelectedDeliveryOrderIds] = useState<string[]>([]);

  const canCreate = hasPermission('sales:create');
  const canUpdate = hasPermission('sales:update');
  const canEditQuotation = (quote: SalesQuotation) =>
    (canCreate || canUpdate)
    && quote.status === 'PENDING'
    && !(quote.salesOrders?.length);

  const openQuotationModal = (
    mode: 'new' | 'continue' | 'edit',
    id?: string
  ) => {
    setEditingQuotationId(undefined);
    setEditingPendingQuoteId(undefined);
    if (mode === 'continue' && id) setEditingQuotationId(id);
    if (mode === 'edit' && id) setEditingPendingQuoteId(id);
    setQuotationModalOpen(true);
  };
  const canReassignOrder = (order: SalesOrder) =>
    !myBook
    && (canUpdate || canManageSalesTargets(user?.role?.name, hasPermission))
    && isSalesOrderReassignableToday(order);
  const canReadSales = hasPermission('sales:read');
  const canCreateDelivery = hasPermission('delivery:create');

  const isDeliverableStatus = (status: string) =>
    status === 'READY' || status === 'PARTIALLY_DELIVERED';

  const toggleDeliveryOrder = (orderId: string, checked: boolean) => {
    setSelectedDeliveryOrderIds((prev) => {
      if (checked) return prev.includes(orderId) ? prev : [...prev, orderId];
      return prev.filter((id) => id !== orderId);
    });
  };

  const startBulkDelivery = (orderIds: string[]) => {
    if (orderIds.length === 0) return;
    const unique = [...new Set(orderIds.filter(Boolean))];
    if (unique.length === 0) return;
    setSelectedDeliveryOrderIds([]);
    // Query params survive remounts; router state alone was getting cleared before the modal opened.
    const params = new URLSearchParams({
      create: '1',
      orders: unique.join(','),
    });
    navigate(`/delivery?${params.toString()}`);
  };
  const canViewPerformance = hasPermission('sales_performance:read');
  const canManageTargets = canManageSalesTargets(user?.role?.name, hasPermission);
  const canDownloadInvoice = hasPermission('finance:read');
  const [downloadingInvoiceId, setDownloadingInvoiceId] = useState<string | null>(null);
  const [downloadingQuoteId, setDownloadingQuoteId] = useState<string | null>(null);
  const [downloadingOrderId, setDownloadingOrderId] = useState<string | null>(null);
  const [ordersExporting, setOrdersExporting] = useState<'excel' | 'pdf' | null>(null);

  useEffect(() => {
    if (!orderIdFromUrl) return;

    setActiveTab(0);
    operationsApi
      .getSalesOrder(orderIdFromUrl)
      .then((r) => {
        const order = r.data.data as SalesOrder;
        setStatusFeedback(null);
        setSelectedOrder(order);
        setOrderDetailOpen(true);
      })
      .catch(() => {
        setStatusFeedback({
          text: 'Could not open the sales order from this notification.',
          variant: 'error',
        });
      });
  }, [orderIdFromUrl]);

  const { data: orderDetail, isFetching: orderDetailLoading } = useQuery({
    queryKey: ['sales-order', selectedOrder?.id],
    queryFn: () =>
      operationsApi.getSalesOrder(selectedOrder!.id).then((r) => r.data.data as SalesOrder),
    enabled: orderDetailOpen && !!selectedOrder?.id,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  const activeOrder = orderDetail ?? selectedOrder;

  const { data: stats } = useQuery({
    queryKey: [
      'sales-stats',
      orderDate || 'live',
      orderFrom || '',
      orderTo || '',
      orderSalesPersonId || 'all',
      orderStatus || 'all',
      orderSearch || '',
    ],
    queryFn: () =>
      operationsApi
        .stats({
          date: orderDate || undefined,
          from: orderFrom || undefined,
          to: orderTo || undefined,
          salesPersonId: orderSalesPersonId || undefined,
          status: orderStatus || undefined,
          search: orderSearch || undefined,
        })
        .then((r) => r.data.data as SalesStats),
    enabled: canReadSales,
  });

  const { data: orders, isLoading: ordersLoading } = useQuery({
    queryKey: ['sales-orders', orderPage, orderSearch, orderStatus, orderDate, orderFrom, orderTo, orderSalesPersonId],
    queryFn: () =>
      operationsApi
        .salesOrders({
          page: orderPage,
          limit: 15,
          search: orderSearch || undefined,
          status: orderStatus || undefined,
          date: orderDate || undefined,
          from: orderFrom || undefined,
          to: orderTo || undefined,
          salesPersonId: orderSalesPersonId || undefined,
        })
        .then((r) => r.data),
    enabled: canReadSales && activeTab === 0,
    staleTime: 0,
    refetchOnMount: 'always',
  });

  const { data: salesOfficers = [] } = useQuery({
    queryKey: ['sales-officers'],
    queryFn: () =>
      operationsApi.salesOfficers().then(
        (r) => r.data.data as { id: string; name: string }[]
      ),
    enabled: canReadSales && !myBook,
  });

  const salesPersonFilterOptions = [
    { value: '', label: 'All sales persons' },
    { value: 'unassigned', label: 'No sales person / house' },
    ...salesOfficers.map((o) => ({ value: o.id, label: o.name })),
  ];

  const { data: quotations, isLoading: quotesLoading } = useQuery({
    queryKey: ['quotations', quotePage, quoteSearch, quoteStatus],
    queryFn: () =>
      operationsApi
        .quotations({ page: quotePage, limit: 15, search: quoteSearch || undefined, status: quoteStatus || undefined })
        .then((r) => r.data),
    enabled: canReadSales && activeTab === 1,
  });

  const convertMutation = useMutation({
    mutationFn: (id: string) => operationsApi.convertQuotation(id),
    onSuccess: () => {
      setQuoteFeedback(null);
      queryClient.invalidateQueries({ queryKey: ['quotations'] });
      queryClient.invalidateQueries({ queryKey: ['sales-orders'] });
      queryClient.invalidateQueries({ queryKey: ['sales-stats'] });
      queryClient.invalidateQueries({ queryKey: ['customers'] });
      setQuoteDetailOpen(false);
      setSelectedQuote(null);
    },
    onError: (err) => setQuoteFeedback({ text: getApiErrorMessage(err), variant: 'error' }),
  });

  const discardQuotationMutation = useMutation({
    mutationFn: (id: string) => operationsApi.deleteQuotationDraft(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['quotations'] });
      setQuoteDetailOpen(false);
      setSelectedQuote(null);
      setQuotationModalOpen(false);
      setEditingQuotationId(undefined);
      setPendingDraftDiscard(null);
    },
    onError: (err) => setQuoteFeedback({ text: getApiErrorMessage(err), variant: 'error' }),
  });

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      operationsApi.updateOrderStatus(id, status),
    onSuccess: (res, variables) => {
      const fulfillment = res.data?.fulfillment as { type?: string; shortages?: { productName: string; required: number; available: number }[] } | undefined;
      const newStatus = (res.data?.data as SalesOrder | undefined)?.status;

      if (variables.status === 'CONFIRMED') {
        if (fulfillment?.type === 'stock' || newStatus === 'READY') {
          setStatusFeedback({ text: 'Order confirmed — stock reserved.', variant: 'info' });
        } else {
          const firstShort = fulfillment?.shortages?.[0];
          const detail = firstShort
            ? ` (${firstShort.productName}: need ${firstShort.required}, in stock ${firstShort.available})`
            : '';
          setStatusFeedback({
            text: `Out of stock${detail}. Production notified.`,
            variant: 'info',
          });
        }
      } else if (variables.status === 'READY') {
        setStatusFeedback({ text: 'Order marked ready.', variant: 'info' });
      } else if (variables.status === 'CANCELLED') {
        setStatusFeedback({ text: 'Order cancelled.', variant: 'info' });
      } else {
        setStatusFeedback(null);
      }
      void queryClient.refetchQueries({ queryKey: ['sales-orders'] });
      void queryClient.refetchQueries({ queryKey: ['sales-stats'] });
      void queryClient.refetchQueries({ queryKey: ['sales-order'] });
      if (variables.status === 'CANCELLED') {
        void queryClient.refetchQueries({ queryKey: ['sales-orders-deliverable'] });
      }
    },
    onError: (err) => setStatusFeedback({ text: getApiErrorMessage(err), variant: 'error' }),
  });

  const downloadInvoice = async (invoiceId: string, invoiceNumber: string) => {
    setDownloadingInvoiceId(invoiceId);
    try {
      await downloadFile(`/finance/invoices/${invoiceId}/pdf`, `${invoiceNumber}.pdf`);
    } finally {
      setDownloadingInvoiceId(null);
    }
  };

  const downloadQuotation = async (quoteId: string, quotationNo: string) => {
    setDownloadingQuoteId(quoteId);
    try {
      await downloadFile(operationsApi.quotationPdfPath(quoteId), `${quotationNo}.pdf`);
    } finally {
      setDownloadingQuoteId(null);
    }
  };

  const exportOrdersList = async (format: 'excel' | 'pdf') => {
    setOrdersExporting(format);
    try {
      const params: Record<string, string | undefined> = {
        search: orderSearch || undefined,
        status: orderStatus || undefined,
        salesPersonId: orderSalesPersonId || undefined,
        date: orderDate || undefined,
        from: orderFrom || undefined,
        to: orderTo || undefined,
      };
      const path = format === 'excel' ? '/operations/orders/excel' : '/operations/orders/pdf';
      const suffix = orderFrom ? orderFrom.slice(0, 7).replace('-', '') : orderDate || 'all';
      await downloadFile(path, `sales-orders-${suffix}.${format === 'excel' ? 'xlsx' : 'pdf'}`, params);
    } finally {
      setOrdersExporting(null);
    }
  };

  const downloadSalesOrder = async (orderId: string, orderNumber: string) => {
    setDownloadingOrderId(orderId);
    try {
      await downloadFile(operationsApi.salesOrderPdfPath(orderId), `${orderNumber}.pdf`);
    } finally {
      setDownloadingOrderId(null);
    }
  };

  const goToTab = (index: number) => setActiveTab(index);

  const applyMonthFilter = (monthKey: string, period?: SalesOrderPeriod) => {
    const bounds = monthBounds(monthKey);
    if (!bounds) return;
    setOrderDate('');
    setOrderFrom(bounds.from);
    setOrderTo(bounds.to);
    setOrderPage(1);
    if (period) setOrderPeriod(period);
    else if (monthKey === thisMonthKey) setOrderPeriod('this_month');
    else if (monthKey === lastMonthKey) setOrderPeriod('last_month');
    else setOrderPeriod('month');
  };

  const applyOrderPeriod = (period: SalesOrderPeriod) => {
    setOrderPeriod(period);
    setOrderPage(1);
    switch (period) {
      case 'today':
        setOrderDate(todayStr);
        setOrderFrom('');
        setOrderTo('');
        break;
      case 'this_month':
        applyMonthFilter(thisMonthKey, 'this_month');
        break;
      case 'last_month':
        applyMonthFilter(lastMonthKey, 'last_month');
        break;
      case 'all':
        setOrderDate('');
        setOrderFrom('');
        setOrderTo('');
        break;
      case 'month':
        setOrderDate('');
        if (!orderFrom) applyMonthFilter(thisMonthKey, 'month');
        break;
      case 'day':
        setOrderFrom('');
        setOrderTo('');
        setOrderDate((current) => current || todayStr);
        break;
      default:
        break;
    }
  };

  const applyOrderFilters = (opts: {
    date?: string;
    status?: string;
    from?: string;
    to?: string;
  }) => {
    setActiveTab(0);
    if (opts.date !== undefined) {
      setOrderDate(opts.date);
      if (opts.date) {
        setOrderFrom('');
        setOrderTo('');
        setOrderPeriod(opts.date === todayStr ? 'today' : 'day');
      }
    }
    if (opts.from !== undefined) setOrderFrom(opts.from);
    if (opts.to !== undefined) setOrderTo(opts.to);
    if (opts.from && opts.to) {
      const monthKey = opts.from.slice(0, 7);
      if (monthKey === thisMonthKey && opts.to === todayStr) setOrderPeriod('this_month');
      else if (monthKey === lastMonthKey) setOrderPeriod('last_month');
      else setOrderPeriod('month');
    } else if (opts.date === '') {
      setOrderPeriod('all');
    }
    if (opts.status !== undefined) setOrderStatus(opts.status);
    setOrderPage(1);
  };

  const clearOrderFilters = () => {
    setOrderSearch('');
    setOrderStatus('');
    setOrderSalesPersonId('');
    applyOrderPeriod('today');
  };

  const todayStr = todayDateInput();
  const thisMonthKey = toMonthInput();
  const lastMonthKey = previousMonthInput();
  const selectedMonthKey = orderFrom ? orderFrom.slice(0, 7) : '';
  const isThisMonth = selectedMonthKey === thisMonthKey;
  const isLastMonth = selectedMonthKey === lastMonthKey;
  const hasMonthRange = !!(orderFrom && orderTo && !orderDate);
  const statPrefix = myBook ? 'My ' : '';
  const focusDate = orderDate || (!hasMonthRange ? stats?.focusDate : undefined) || todayStr;
  const isFocusToday = !orderDate || orderDate === todayStr;
  const daySalesTitle = isFocusToday
    ? `${statPrefix}Today's sales`
    : `${statPrefix}Sales · ${formatDate(focusDate)}`;
  const monthLabel = hasMonthRange
    ? formatMonthLabel(selectedMonthKey)
    : 'This month';
  const monthSalesTitle = `${statPrefix}${hasMonthRange && !isThisMonth ? monthLabel : 'This month'} sales`;
  const monthOrdersTitle = `${statPrefix}Orders ${hasMonthRange && !isThisMonth ? `· ${monthLabel}` : 'this month'}`;
  const successfulOrdersTitle = `${statPrefix}Successful orders`;
  const allTimeTitle = `${statPrefix}All-time sales`;

  const openOrderDetail = (order: SalesOrder) => {
    setStatusFeedback(null);
    setOrderEditMode(false);
    setOrderReassignOpen(false);
    setSelectedOrder(order);
    setOrderDetailOpen(true);
  };

  const closeOrderDetail = () => {
    setOrderDetailOpen(false);
    setOrderEditMode(false);
    setOrderReassignOpen(false);
    setSelectedOrder(null);
    setStatusFeedback(null);
    if (orderIdFromUrl) {
      navigate('/sales', { replace: true });
    }
  };

  const openQuoteDetail = (quote: SalesQuotation) => {
    setSelectedQuote(quote);
    setQuoteDetailOpen(true);
  };

  const orderColumns = [
    ...(canCreateDelivery
      ? [
          {
            key: 'select',
            label: '',
            render: (_: unknown, row: Record<string, unknown>) => {
              const status = row.status as string;
              if (!isDeliverableStatus(status)) {
                return <span className="inline-block w-4" />;
              }
              const id = row.id as string;
              const checked = selectedDeliveryOrderIds.includes(id);
              return (
                <input
                  type="checkbox"
                  className="h-4 w-4 rounded border-slate-300 text-primary-600 focus:ring-primary-500"
                  checked={checked}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => toggleDeliveryOrder(id, e.target.checked)}
                  aria-label={`Select ${row.orderNumber as string} for delivery`}
                />
              );
            },
          },
        ]
      : []),
    { key: 'orderNumber', label: 'Order #' },
    {
      key: 'customer',
      label: 'Customer',
      render: (_: unknown, row: Record<string, unknown>) =>
        (row.customer as { name: string })?.name || '-',
    },
    {
      key: 'salesPerson',
      label: 'Sales Person',
      render: (_: unknown, row: Record<string, unknown>) => {
        const person =
          (row.salesPerson as { firstName?: string; lastName?: string } | null | undefined) ||
          null;
        if (person?.firstName || person?.lastName) {
          return `${person.firstName || ''} ${person.lastName || ''}`.trim();
        }
        return <span className="text-slate-400">Unassigned</span>;
      },
    },
    {
      key: 'orderDate',
      label: 'Sale date',
      render: (_val: unknown, row: Record<string, unknown>) =>
        formatDate((row.requiredDate as string) || (row.orderDate as string)),
    },
    {
      key: 'totalAmount',
      label: 'Total',
      render: (val: unknown) => formatCurrency(val as number),
    },
    {
      key: 'status',
      label: 'Status',
      render: (val: unknown) => (
        <Badge variant={getStatusBadge(val as string)}>{(val as string).replace(/_/g, ' ')}</Badge>
      ),
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (_: unknown, row: Record<string, unknown>) => {
        const status = row.status as string;
        const next = getNextOrderAction(status, isSalesOfficer);
        const showCancel = canCancelOrder(status, isSalesOfficer);
        return (
          <div className="flex flex-wrap gap-1 justify-end" onClick={(e) => e.stopPropagation()}>
            <Button
              size="sm"
              variant="secondary"
              loading={downloadingOrderId === row.id}
              onClick={() => void downloadSalesOrder(row.id as string, row.orderNumber as string)}
            >
              <Download className="h-3.5 w-3.5 mr-1" />
              PDF
            </Button>
            {canUpdate && next && (
              <Button
                size="sm"
                loading={statusMutation.isPending}
                disabled={statusMutation.isPending}
                onClick={() =>
                  setPendingStatusChange({ id: row.id as string, status: next.status, label: next.label })
                }
              >
                {next.label}
              </Button>
            )}
            {canUpdate && showCancel && (
              <Button
                size="sm"
                variant="secondary"
                loading={statusMutation.isPending}
                disabled={statusMutation.isPending}
                onClick={() =>
                  setPendingStatusChange({ id: row.id as string, status: 'CANCELLED', label: 'Cancel order' })
                }
              >
                Cancel
              </Button>
            )}
          </div>
        );
      },
    },
  ];

  const quoteColumns = [
    { key: 'quotationNo', label: 'Quote #' },
    {
      key: 'customer',
      label: 'Customer',
      render: (_: unknown, row: Record<string, unknown>) =>
        (row.customer as { name: string })?.name || '-',
    },
    {
      key: 'totalAmount',
      label: 'Amount',
      render: (val: unknown) => formatCurrency(val as number),
    },
    {
      key: 'validUntil',
      label: 'Valid Until',
      render: (val: unknown) => (val ? formatDate(val as string) : '-'),
    },
    {
      key: 'status',
      label: 'Status',
      render: (val: unknown) => (
        <Badge variant={getStatusBadge(val as string)}>{(val as string).replace(/_/g, ' ')}</Badge>
      ),
    },
    {
      key: 'actions',
      label: 'Actions',
      render: (_: unknown, row: Record<string, unknown>) => {
        const status = row.status as string;
        const canConvert =
          canCreate && !['APPROVED', 'CANCELLED', 'REJECTED'].includes(status);
        const isDraft = status === 'DRAFT';
        const canEdit = status === 'PENDING' && (canCreate || canUpdate);
        return (
          <div className="flex flex-wrap items-center gap-1.5 justify-end">
            {isDraft && canCreate && (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={(e) => {
                    e.stopPropagation();
                    openQuotationModal('continue', row.id as string);
                  }}
                >
                  Continue
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={(e) => {
                    e.stopPropagation();
                    setPendingDraftDiscard({
                      id: row.id as string,
                      label: row.quotationNo as string,
                    });
                  }}
                >
                  Discard
                </Button>
              </>
            )}
            {canEdit && (
              <Button
                size="sm"
                variant="secondary"
                onClick={(e) => {
                  e.stopPropagation();
                  openQuotationModal('edit', row.id as string);
                }}
              >
                <Pencil className="h-3.5 w-3.5 mr-1" />
                Edit
              </Button>
            )}
            {!isDraft && (
            <Button
              size="sm"
              variant="secondary"
              loading={downloadingQuoteId === row.id}
              onClick={(e) => {
                e.stopPropagation();
                void downloadQuotation(row.id as string, row.quotationNo as string);
              }}
            >
              <Download className="h-3.5 w-3.5 mr-1" />
              PDF
            </Button>
            )}
            {canConvert && !isDraft && (
              <Button
                size="sm"
                loading={convertMutation.isPending}
                onClick={(e) => {
                  e.stopPropagation();
                  convertMutation.mutate(row.id as string);
                }}
              >
                Convert
              </Button>
            )}
          </div>
        );
      },
    },
  ];

  const toolbarActions =
    activeTab === 0 ? (
      <div className="flex flex-wrap items-center gap-2">
        {canCreateDelivery && selectedDeliveryOrderIds.length > 0 && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => startBulkDelivery(selectedDeliveryOrderIds)}
          >
            <Truck className="h-4 w-4 mr-1.5" />
            Create delivery ({selectedDeliveryOrderIds.length})
          </Button>
        )}
        {canCreate && (
          <Button size="sm" onClick={() => setOrderModalOpen(true)}>
            <Plus className="h-4 w-4 mr-1.5" />
            New Sales Order
          </Button>
        )}
      </div>
    ) : activeTab === 1 && canCreate ? (
      <Button size="sm" onClick={() => openQuotationModal('new')}>
        <Plus className="h-4 w-4 mr-1.5" />
        New Quotation
      </Button>
    ) : undefined;

  return (
    <div className="space-y-4">
      {stats && (
        <StatGrid>
          <StatCard
            title={daySalesTitle}
            value={formatCurrency(stats.todaySales)}
            icon={<DollarSign className="h-5 w-5 text-white" />}
            color="from-emerald-500 to-emerald-700"
            onClick={() =>
              applyOrderFilters(
                hasMonthRange
                  ? { date: '', from: orderFrom, to: orderTo, status: '' }
                  : { date: focusDate, status: '' }
              )
            }
          />
          <StatCard
            title={monthSalesTitle}
            value={formatCurrency(stats.successfulMonthSales ?? 0)}
            icon={<Receipt className="h-5 w-5 text-white" />}
            color="from-sky-500 to-sky-700"
            onClick={() => {
              const bounds = monthBounds(hasMonthRange ? selectedMonthKey : thisMonthKey);
              applyOrderFilters({
                date: '',
                from: bounds?.from || '',
                to: bounds?.to || '',
                status: 'COMPLETED',
              });
            }}
          />
          <StatCard
            title={monthOrdersTitle}
            value={stats.ordersThisMonth}
            icon={<ShoppingCart className="h-5 w-5 text-white" />}
            color="from-indigo-500 to-indigo-700"
            onClick={() => {
              const bounds = monthBounds(hasMonthRange ? selectedMonthKey : thisMonthKey);
              applyOrderFilters({
                date: '',
                from: bounds?.from || '',
                to: bounds?.to || '',
                status: '',
              });
            }}
            className="hidden sm:flex"
          />
          <StatCard
            title={successfulOrdersTitle}
            value={stats.successfulOrders}
            icon={<CircleCheck className="h-5 w-5 text-white" />}
            color="from-teal-500 to-teal-700"
            onClick={() => applyOrderFilters({ date: '', status: 'COMPLETED' })}
          />
          <StatCard
            title={allTimeTitle}
            value={formatCurrency(stats.allTimeSales ?? 0)}
            icon={<Layers className="h-5 w-5 text-white" />}
            color="from-violet-500 to-violet-700"
            onClick={() => applyOrderFilters({ date: '', status: '' })}
          />
        </StatGrid>
      )}

      <PageHeader
        action={
          <>
            {myBook && (
              <ActionChipLink to="/my-sales">
                <Target className="h-3.5 w-3.5 text-primary-600" />
                My dashboard
              </ActionChipLink>
            )}
            {canViewPerformance && (
              <ActionChipLink to="/sales-performance">
                <Target className="h-3.5 w-3.5 text-primary-600" />
                Team performance
              </ActionChipLink>
            )}
            {canManageTargets && (
              <ActionChipLink to="/sales-performance?tab=targets">
                <Target className="h-3.5 w-3.5 text-primary-600" />
                Set targets
              </ActionChipLink>
            )}
            {stats && stats.pendingQuotations > 0 ? (
              <ActionChip onClick={() => goToTab(1)}>
                <FileText className="h-3.5 w-3.5 text-amber-500" />
                {stats.pendingQuotations} pending quotes
              </ActionChip>
            ) : stats && stats.openOrders > 0 ? (
              <ActionChip onClick={() => goToTab(0)}>
                <ShoppingCart className="h-3.5 w-3.5 text-primary-500" />
                {stats.openOrders} open orders
              </ActionChip>
            ) : null}
          </>
        }
      />

      <PageToolbar
        tabs={tabs}
        activeTab={activeTab}
        onTabChange={(tab) => {
          setActiveTab(tab);
          setOrderPage(1);
          setQuotePage(1);
        }}
        actions={toolbarActions}
      />

      {activeTab === 0 && (
        <DataPanel className="min-w-0 max-w-full">
          <PanelFilters
            activeFilters={
              [orderStatus, !myBook ? orderSalesPersonId : '', orderPeriod !== 'today' ? orderPeriod : '']
                .filter(Boolean).length
            }
          >
            <Input
              placeholder={myBook ? 'Search my orders…' : 'Search orders…'}
              className="flex-1 min-w-[200px] max-w-sm"
              value={orderSearch}
              onChange={(e) => { setOrderSearch(e.target.value); setOrderPage(1); }}
            />
            <Select
              options={ORDER_STATUS_OPTIONS}
              value={orderStatus}
              onChange={(e) => { setOrderStatus(e.target.value); setOrderPage(1); }}
              className="w-36"
              aria-label="Status"
            />
            {!myBook && (
              <Select
                options={salesPersonFilterOptions}
                value={orderSalesPersonId}
                onChange={(e) => {
                  setOrderSalesPersonId(e.target.value);
                  setOrderPage(1);
                }}
                className="w-44"
                aria-label="Sales person"
              />
            )}
            <SalesOrderPeriodSelect
              value={orderPeriod}
              onChange={applyOrderPeriod}
              className="w-40"
            />
            {orderPeriod === 'month' && (
              <Input
                type="month"
                aria-label="Sale month"
                value={selectedMonthKey}
                onChange={(e) => applyMonthFilter(e.target.value, 'month')}
                className="w-40"
              />
            )}
            {orderPeriod === 'day' && (
              <Input
                type="date"
                aria-label="Sale date"
                value={orderDate}
                onChange={(e) => {
                  const date = e.target.value;
                  setOrderDate(date);
                  setOrderFrom('');
                  setOrderTo('');
                  setOrderPage(1);
                  setOrderPeriod(date === todayStr ? 'today' : 'day');
                }}
                className="w-40"
              />
            )}
            <Button type="button" variant="secondary" size="sm" onClick={clearOrderFilters}>
              Clear
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={ordersExporting === 'pdf'}
              disabled={ordersLoading || ordersExporting !== null}
              onClick={() => void exportOrdersList('pdf')}
            >
              <FileText className="h-4 w-4 mr-1.5" />
              PDF
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={ordersExporting === 'excel'}
              disabled={ordersLoading || ordersExporting !== null}
              onClick={() => void exportOrdersList('excel')}
            >
              <FileSpreadsheet className="h-4 w-4 mr-1.5" />
              Excel
            </Button>
          </PanelFilters>
          {statusFeedback && (
            <div className="px-4 pt-3">
              <Alert variant={statusFeedback.variant}>{statusFeedback.text}</Alert>
            </div>
          )}
          {canCreateDelivery && (
            <div className="px-4 pt-3 space-y-3">
              {selectedDeliveryOrderIds.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary-200 bg-primary-50 px-3 py-2.5">
                  <p className="text-sm text-primary-900">
                    <strong>{selectedDeliveryOrderIds.length}</strong> order
                    {selectedDeliveryOrderIds.length === 1 ? '' : 's'} selected for one delivery trip.
                  </p>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setSelectedDeliveryOrderIds([])}
                    >
                      Clear
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => startBulkDelivery(selectedDeliveryOrderIds)}
                    >
                      <Truck className="h-4 w-4 mr-1.5" />
                      Create delivery ({selectedDeliveryOrderIds.length})
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
          {(orders?.data?.length || 0) === 0 && !ordersLoading ? (
            <div className="p-6">
              <EmptyState
                title={myBook ? 'No orders in your book yet' : 'No sales orders found'}
                description={
                  orderDate || hasMonthRange
                    ? myBook
                      ? 'No orders for this period. Pick another month or choose All dates.'
                      : 'No sales orders for this period. Pick another month or choose All dates.'
                    : myBook
                      ? 'Create a sales order to get started — it will appear here automatically.'
                      : 'Create a sales order or convert an approved quotation.'
                }
                action={
                  canCreate ? (
                    <Button onClick={() => setOrderModalOpen(true)}>
                      <Plus className="h-4 w-4 mr-2" />
                      New Sales Order
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <Table
              columns={orderColumns}
              data={(orders?.data as SalesOrder[]) || []}
              loading={ordersLoading}
              onRowClick={(row) => openOrderDetail(row as unknown as SalesOrder)}
              embedded
            />
          )}
          <div className="px-4 pb-4">
            <TablePagination pagination={orders?.pagination} page={orderPage} onPageChange={setOrderPage} label="orders" />
          </div>
        </DataPanel>
      )}

      {activeTab === 1 && (
        <DataPanel className="min-w-0 max-w-full">
          <PanelFilters activeFilters={quoteStatus ? 1 : 0}>
            <Input
              placeholder="Search quotations…"
              className="flex-1 min-w-[200px] max-w-sm"
              value={quoteSearch}
              onChange={(e) => { setQuoteSearch(e.target.value); setQuotePage(1); }}
            />
            <Select
              options={QUOTE_STATUS_OPTIONS}
              value={quoteStatus}
              onChange={(e) => { setQuoteStatus(e.target.value); setQuotePage(1); }}
              className="w-40"
              aria-label="Quotation status"
            />
          </PanelFilters>
          {(quotations?.data?.length || 0) === 0 && !quotesLoading ? (
            <div className="p-6">
              <EmptyState
                title="No quotations found"
                description="Create a quotation to send pricing to customers."
                action={
                  canCreate ? (
                    <Button onClick={() => openQuotationModal('new')}>
                      <Plus className="h-4 w-4 mr-2" />
                      New Quotation
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <Table
              columns={quoteColumns}
              data={(quotations?.data as SalesQuotation[]) || []}
              loading={quotesLoading}
              onRowClick={(row) => openQuoteDetail(row as unknown as SalesQuotation)}
              embedded
            />
          )}
          <div className="px-4 pb-4">
            <TablePagination pagination={quotations?.pagination} page={quotePage} onPageChange={setQuotePage} label="quotations" />
          </div>
        </DataPanel>
      )}

      <Modal open={orderModalOpen} onClose={() => setOrderModalOpen(false)} title="New Sales Order" size="xl">
        <SalesOrderForm onSuccess={() => setOrderModalOpen(false)} onCancel={() => setOrderModalOpen(false)} />
      </Modal>

      <Modal
        open={quotationModalOpen}
        onClose={() => {
          setQuotationModalOpen(false);
          setEditingQuotationId(undefined);
          setEditingPendingQuoteId(undefined);
        }}
        title={
          editingPendingQuoteId
            ? 'Edit Quotation'
            : editingQuotationId
              ? 'Continue Quotation'
              : 'New Quotation'
        }
        size="xl"
      >
        <QuotationForm
          key={
            editingPendingQuoteId
              ? `edit-${editingPendingQuoteId}`
              : editingQuotationId
                ? `draft-${editingQuotationId}`
                : 'new'
          }
          draftId={editingPendingQuoteId ? undefined : editingQuotationId}
          editId={editingPendingQuoteId}
          onSuccess={() => {
            setQuotationModalOpen(false);
            setEditingQuotationId(undefined);
            setEditingPendingQuoteId(undefined);
            setQuoteDetailOpen(false);
            setSelectedQuote(null);
          }}
          onCancel={() => {
            setQuotationModalOpen(false);
            setEditingQuotationId(undefined);
            setEditingPendingQuoteId(undefined);
          }}
        />
      </Modal>

      <Modal
        open={orderDetailOpen}
        onClose={closeOrderDetail}
        title={orderEditMode ? 'Adjust Sales Order' : 'Sales Order Details'}
        size="lg"
      >
        {activeOrder && orderEditMode && orderDetail ? (
          <SalesOrderEditForm
            order={orderDetail}
            onSuccess={(updated) => {
              setSelectedOrder(updated);
              setOrderEditMode(false);
              setStatusFeedback({
                text: 'Order updated. The salesperson has been notified of the changes.',
                variant: 'info',
              });
              queryClient.setQueryData(['sales-order', updated.id], updated);
            }}
            onCancel={() => setOrderEditMode(false)}
          />
        ) : activeOrder && orderEditMode && orderDetailLoading ? (
          <p className="py-8 text-center text-sm text-slate-500">Loading order details…</p>
        ) : activeOrder && (
          <div className="space-y-4 text-sm">
            {statusFeedback && <Alert variant={statusFeedback.variant}>{statusFeedback.text}</Alert>}
            <div className="grid grid-cols-2 gap-4">
              <div><p className="text-slate-500">Order #</p><p className="font-semibold">{activeOrder.orderNumber}</p></div>
              <div><p className="text-slate-500">Customer</p><p className="font-semibold">{activeOrder.customer?.name}</p></div>
              <div>
                <p className="text-slate-500">LPO / Customer PO</p>
                <p className="font-semibold">{activeOrder.customerPoNumber || '—'}</p>
              </div>
              <div>
                <p className="text-slate-500">Sales Person</p>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <p className="font-semibold">
                    {(() => {
                      const person = activeOrder.salesPerson || activeOrder.createdBy;
                      return person
                        ? `${person.firstName} ${person.lastName}`.trim()
                        : '—';
                    })()}
                  </p>
                  {canReassignOrder(activeOrder) && (
                    <button
                      type="button"
                      className="text-xs font-medium text-primary-600 hover:text-primary-700 underline-offset-2 hover:underline"
                      onClick={() => setOrderReassignOpen((open) => !open)}
                    >
                      {orderReassignOpen ? 'Hide' : 'Change sales person'}
                    </button>
                  )}
                </div>
              </div>
              <div>
                <p className="text-slate-500">Sale date</p>
                <p className="font-semibold">
                  {formatDate((activeOrder as { requiredDate?: string }).requiredDate || activeOrder.orderDate)}
                </p>
              </div>
              <div><p className="text-slate-500">Status</p><Badge variant={getStatusBadge(activeOrder.status)}>{activeOrder.status.replace(/_/g, ' ')}</Badge></div>
              <div><p className="text-slate-500">Total</p><p className="font-semibold text-lg">{formatCurrency(Number(activeOrder.totalAmount))}</p>              </div>
            </div>
            {activeOrder.items?.length > 0 && (
              <Card title={`Line Items (${activeOrder.items.length})`}>
                {activeOrder.items.map((item, index) => {
                  const delivered = item.deliveredQty || 0;
                  const remaining = Math.max(0, item.quantity - delivered);
                  return (
                  <div key={item.id || `${item.productId}-${index}`} className="py-2 border-b border-border/60 last:border-0">
                    <div className="flex justify-between gap-2">
                      <span>{item.product?.name || item.productId}</span>
                      <span>{item.quantity} × {formatCurrency(Number(item.unitPrice))}</span>
                    </div>
                    {(delivered > 0 || activeOrder.status.includes('PARTIAL') || activeOrder.status === 'DISPATCHED') && (
                      <p className="text-xs text-slate-500 mt-1">
                        Delivered {delivered} of {item.quantity}
                        {remaining > 0 ? ` · ${remaining} remaining` : ' · complete'}
                      </p>
                    )}
                  </div>
                  );
                })}
              </Card>
            )}
            {activeOrder.invoices && activeOrder.invoices.length > 0 && (
              <Card title="Invoices">
                {activeOrder.invoices.map((inv) => (
                  <div key={inv.id} className="flex justify-between items-center py-2 border-b border-border/60 last:border-0 gap-2">
                    <span>{inv.invoiceNumber}</span>
                    <div className="flex items-center gap-2 flex-wrap justify-end">
                      <Badge variant={getStatusBadge(inv.status)}>{inv.status}</Badge>
                      <span className="tabular-nums font-medium">{formatCurrency(Number(inv.totalAmount))}</span>
                      {canDownloadInvoice && (
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={downloadingInvoiceId === inv.id}
                          onClick={() => downloadInvoice(inv.id, inv.invoiceNumber)}
                        >
                          <Download className="h-4 w-4 mr-1" />
                          PDF
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
                <p className="text-xs text-slate-500 mt-2">
                  Invoice total is the amount still payable for goods kept after any unpaid returns.
                </p>
              </Card>
            )}
            {activeOrder.deliveries && activeOrder.deliveries.length > 0 && (
              <Card title="Delivery Notes">
                {activeOrder.deliveries.map((dn) => (
                  <div key={dn.id} className="flex justify-between py-2 border-b border-border/60 last:border-0">
                    <span>{dn.deliveryNo}</span>
                    <Badge variant={getStatusBadge(dn.status)}>{dn.status.replace(/_/g, ' ')}</Badge>
                  </div>
                ))}
              </Card>
            )}
            {activeOrder.status === 'DELIVERED' && (
              <Alert variant="info">
                Customer cannot pay or wants goods back? Open the delivered note in Delivery and use
                &quot;Return goods&quot; (full or partial). Stock is restocked, a credit note is issued, and this
                order reopens so you can adjust or cancel remaining lines.
              </Alert>
            )}
            {activeOrder.productionOrders && activeOrder.productionOrders.length > 0 && (
              <Card title="Production Orders">
                {activeOrder.productionOrders.map((po) => (
                  <div key={po.id} className="flex justify-between py-2 border-b border-border/60 last:border-0">
                    <span>{po.orderNumber}</span>
                    <Badge variant={getStatusBadge(po.status)}>{po.status.replace(/_/g, ' ')}</Badge>
                  </div>
                ))}
              </Card>
            )}
            {orderReassignOpen && canReassignOrder(activeOrder) && (
              <SalesOrderReassignForm
                order={activeOrder}
                onSuccess={(updated) => {
                  setSelectedOrder(updated);
                  setOrderReassignOpen(false);
                  setStatusFeedback({
                    text: 'Sales person updated for this order.',
                    variant: 'info',
                  });
                  queryClient.setQueryData(['sales-order', updated.id], updated);
                }}
              />
            )}
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <Button
                variant="secondary"
                loading={downloadingOrderId === activeOrder.id}
                onClick={() => void downloadSalesOrder(activeOrder.id, activeOrder.orderNumber)}
              >
                <Download className="h-4 w-4 mr-2" />
                Export PDF
              </Button>
              {canUpdate
                && EDITABLE_ORDER_STATUSES.includes(activeOrder.status)
                && (!isSalesOfficer || activeOrder.status === 'PENDING') && (
                <Button
                  variant="secondary"
                  loading={orderDetailLoading}
                  disabled={orderDetailLoading}
                  onClick={() => setOrderEditMode(true)}
                >
                  <Pencil className="h-4 w-4 mr-2" />
                  Adjust order
                </Button>
              )}
              {canReassignOrder(activeOrder) && (
                <Button
                  variant="secondary"
                  onClick={() => setOrderReassignOpen((open) => !open)}
                >
                  <UserRound className="h-4 w-4 mr-2" />
                  {orderReassignOpen ? 'Hide reassignment' : 'Change sales person'}
                </Button>
              )}
              {canCreateDelivery
                && (activeOrder.status === 'READY' || activeOrder.status === 'PARTIALLY_DELIVERED') && (
                <Button
                  variant="secondary"
                  onClick={() => startBulkDelivery([activeOrder.id])}
                >
                  <Truck className="h-4 w-4 mr-2" />
                  Create delivery note
                </Button>
              )}
              {canUpdate && canCancelOrder(activeOrder.status, isSalesOfficer) && (
                <Button
                  variant="secondary"
                  loading={statusMutation.isPending}
                  disabled={statusMutation.isPending}
                  onClick={() =>
                    setPendingStatusChange({
                      id: activeOrder.id,
                      status: 'CANCELLED',
                      label: 'Cancel order',
                    })
                  }
                >
                  <XCircle className="h-4 w-4 mr-2" />
                  Cancel order
                </Button>
              )}
              {(() => {
                const nextAction = getNextOrderAction(activeOrder.status, isSalesOfficer);
                if (!canUpdate || !nextAction) return null;
                return (
                  <Button
                    loading={statusMutation.isPending}
                    disabled={statusMutation.isPending}
                    onClick={() =>
                      setPendingStatusChange({
                        id: activeOrder.id,
                        status: nextAction.status,
                        label: nextAction.label,
                      })
                    }
                  >
                    {nextAction.label}
                  </Button>
                );
              })()}
            </div>
          </div>
        )}
      </Modal>

      <Modal open={quoteDetailOpen} onClose={() => { setQuoteDetailOpen(false); setSelectedQuote(null); setQuoteFeedback(null); }} title="Quotation Details" size="lg">
        {selectedQuote && (
          <div className="space-y-4 text-sm">
            {quoteFeedback && <Alert variant={quoteFeedback.variant}>{quoteFeedback.text}</Alert>}
            <div className="grid grid-cols-2 gap-4">
              <div><p className="text-slate-500">Quote #</p><p className="font-semibold">{selectedQuote.quotationNo}</p></div>
              <div><p className="text-slate-500">Customer</p><p className="font-semibold">{selectedQuote.customer?.name}</p></div>
              <div><p className="text-slate-500">Valid Until</p><p className="font-semibold">{selectedQuote.validUntil ? formatDate(selectedQuote.validUntil) : '-'}</p></div>
              <div><p className="text-slate-500">Status</p><Badge variant={getStatusBadge(selectedQuote.status)}>{selectedQuote.status}</Badge></div>
              <div><p className="text-slate-500">Total</p><p className="font-semibold text-lg">{formatCurrency(Number(selectedQuote.totalAmount))}</p></div>
            </div>
            {selectedQuote.items?.length > 0 && (
              <Card title="Line Items">
                {selectedQuote.items.map((item) => (
                  <div key={item.id} className="flex justify-between py-2 border-b border-border/60 last:border-0">
                    <span>{item.product?.name || item.productId}</span>
                    <span>{item.quantity} × {formatCurrency(Number(item.unitPrice))}</span>
                  </div>
                ))}
              </Card>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              {selectedQuote.status === 'DRAFT' && canCreate && (
                <>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      openQuotationModal('continue', selectedQuote.id);
                    }}
                  >
                    Continue
                  </Button>
                  <Button
                    variant="secondary"
                    loading={discardQuotationMutation.isPending}
                    onClick={() =>
                      setPendingDraftDiscard({
                        id: selectedQuote.id,
                        label: selectedQuote.quotationNo,
                      })
                    }
                  >
                    Discard draft
                  </Button>
                </>
              )}
              {selectedQuote.status !== 'DRAFT' && (
              <Button
                variant="secondary"
                loading={downloadingQuoteId === selectedQuote.id}
                onClick={() => void downloadQuotation(selectedQuote.id, selectedQuote.quotationNo)}
              >
                <Download className="h-4 w-4 mr-1.5" />
                Export PDF
              </Button>
              )}
              {canEditQuotation(selectedQuote) && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    openQuotationModal('edit', selectedQuote.id);
                  }}
                >
                  <Pencil className="h-4 w-4 mr-1.5" />
                  Edit quotation
                </Button>
              )}
              {canCreate && !['APPROVED', 'CANCELLED', 'REJECTED', 'DRAFT'].includes(selectedQuote.status) && (
                <Button loading={convertMutation.isPending} onClick={() => convertMutation.mutate(selectedQuote.id)}>
                  Convert to Sales Order
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={!!pendingDraftDiscard}
        title="Discard quotation draft?"
        message={
          pendingDraftDiscard
            ? `Permanently delete draft ${pendingDraftDiscard.label}? This cannot be undone.`
            : ''
        }
        confirmLabel="Discard draft"
        loading={discardQuotationMutation.isPending}
        onCancel={() => setPendingDraftDiscard(null)}
        onConfirm={() => {
          if (!pendingDraftDiscard) return;
          discardQuotationMutation.mutate(pendingDraftDiscard.id);
        }}
      />

      <ConfirmDialog
        open={!!pendingStatusChange}
        title={pendingStatusChange?.status === 'CANCELLED' ? 'Cancel this order?' : 'Change order status?'}
        message={
          pendingStatusChange
            ? pendingStatusChange.status === 'CANCELLED'
              ? 'This will cancel the order and release any reserved stock. This cannot be undone. Continue?'
              : `This will move the order to "${pendingStatusChange.status.replace(/_/g, ' ')}". Continue?`
            : ''
        }
        confirmLabel={pendingStatusChange?.label || 'Confirm'}
        variant={pendingStatusChange?.status === 'CANCELLED' ? 'danger' : 'primary'}
        loading={statusMutation.isPending}
        onCancel={() => setPendingStatusChange(null)}
        onConfirm={() => {
          if (!pendingStatusChange) return;
          statusMutation.mutate(
            { id: pendingStatusChange.id, status: pendingStatusChange.status },
            { onSettled: () => setPendingStatusChange(null) }
          );
        }}
      />
    </div>
  );
}
