import { useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { financeApi } from '../../services/api';
import { Button, Input, Select, Alert, formatCurrency } from '../ui';
import { getApiErrorMessage } from '../../utils/apiError';
import { Invoice } from '../../types';
import { FORM_DRAFT_MODULES, useModuleFormDraft } from '../../hooks/useModuleFormDraft';
import { FormDraftNotice } from './FormDraftNotice';
import { CustomerSearchSelect } from './CustomerSearchSelect';

const paymentSchema = z
  .object({
    paymentDate: z.string().min(1, 'Payment date is required'),
    method: z.enum(['CASH', 'BANK_TRANSFER', 'CHEQUE', 'MPESA', 'CARD', 'CREDIT']).optional(),
    reference: z.string().optional(),
    notes: z.string().optional(),
  })
  .refine((data) => data.method !== 'MPESA' || (data.reference && data.reference.length >= 6), {
    message: 'M-Pesa requires a transaction code in Reference',
    path: ['reference'],
  })
  .refine((data) => data.method !== 'CHEQUE' || Boolean(data.reference?.trim()), {
    message: 'Enter the cheque number',
    path: ['reference'],
  });

type PaymentFormData = z.infer<typeof paymentSchema>;

function todayInput() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

const paymentDefaultValues: PaymentFormData = {
  paymentDate: todayInput(),
  method: undefined,
  reference: '',
  notes: '',
};

const paymentMethodOptions = [
  { value: '', label: 'Select method...' },
  { value: 'CASH', label: 'Cash' },
  { value: 'BANK_TRANSFER', label: 'Bank Transfer' },
  { value: 'CHEQUE', label: 'Cheque' },
  { value: 'MPESA', label: 'M-Pesa' },
  { value: 'CARD', label: 'Card' },
  { value: 'CREDIT', label: 'Credit' },
];

function invoiceBalance(inv: Invoice): number {
  if (inv.balanceDue != null) return Number(inv.balanceDue);
  return Math.max(
    0,
    Number(inv.totalAmount) - Number(inv.paidAmount) - Number(inv.creditedAmount || 0)
  );
}

function sortByInvoiceDate(a: Invoice, b: Invoice) {
  const da = a.invoiceDate ? new Date(a.invoiceDate).getTime() : 0;
  const db = b.invoiceDate ? new Date(b.invoiceDate).getTime() : 0;
  return da - db;
}

interface PaymentFormProps {
  onSuccess: () => void;
  onCancel: () => void;
  invoiceId?: string;
}

export function PaymentForm({ onSuccess, onCancel, invoiceId: preselectedId }: PaymentFormProps) {
  const queryClient = useQueryClient();
  const [customerId, setCustomerId] = useState('');
  const [invoiceSearch, setInvoiceSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selected, setSelected] = useState<Record<string, number>>({});
  const [receivedAmount, setReceivedAmount] = useState<string>('');

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(invoiceSearch.trim()), 250);
    return () => window.clearTimeout(t);
  }, [invoiceSearch]);

  const { data: invoicesData, isFetching } = useQuery({
    queryKey: ['invoices-for-payment', customerId, debouncedSearch],
    queryFn: () =>
      financeApi
        .invoices({
          page: 1,
          limit: customerId ? 100 : 50,
          type: 'SALES',
          customerId: customerId || undefined,
          search: customerId ? undefined : debouncedSearch || undefined,
        })
        .then((r) => r.data.data as Invoice[]),
  });

  const unpaidInvoices = useMemo(
    () =>
      (invoicesData || [])
        .filter((inv) => {
          if (inv.status === 'DRAFT' || inv.type !== 'SALES') return false;
          return invoiceBalance(inv) > 0.009;
        })
        .sort(sortByInvoiceDate),
    [invoicesData]
  );

  const { data: preselectedInvoice } = useQuery({
    queryKey: ['invoice-for-payment', preselectedId],
    queryFn: () => financeApi.getInvoice(preselectedId!).then((r) => r.data.data as Invoice),
    enabled: Boolean(preselectedId),
  });

  useEffect(() => {
    if (!preselectedInvoice?.customer?.id) return;
    setCustomerId((prev) => prev || preselectedInvoice.customer!.id);
  }, [preselectedInvoice]);

  useEffect(() => {
    if (!preselectedInvoice) return;
    const bal = invoiceBalance(preselectedInvoice);
    if (bal > 0.009) {
      setSelected((prev) =>
        prev[preselectedInvoice.id] != null ? prev : { ...prev, [preselectedInvoice.id]: bal }
      );
    }
  }, [preselectedInvoice]);

  const selectedInvoices = useMemo(() => {
    const byId = new Map<string, Invoice>();
    for (const inv of unpaidInvoices) byId.set(inv.id, inv);
    if (preselectedInvoice) byId.set(preselectedInvoice.id, preselectedInvoice);
    return Object.keys(selected)
      .map((id) => byId.get(id))
      .filter((inv): inv is Invoice => Boolean(inv));
  }, [selected, unpaidInvoices, preselectedInvoice]);

  const anchorCustomerId =
    customerId || selectedInvoices.find((inv) => inv.customer?.id)?.customer?.id;

  const visibleInvoices = useMemo(() => {
    const list = [...unpaidInvoices];
    if (preselectedInvoice && !list.some((i) => i.id === preselectedInvoice.id)) {
      list.unshift(preselectedInvoice);
    }
    let filtered = list;
    if (anchorCustomerId) {
      filtered = list.filter(
        (inv) =>
          !inv.customer?.id ||
          inv.customer.id === anchorCustomerId ||
          selected[inv.id] != null
      );
    }
    if (debouncedSearch && !customerId) {
      const q = debouncedSearch.toLowerCase();
      filtered = filtered.filter(
        (inv) =>
          inv.invoiceNumber.toLowerCase().includes(q) ||
          (inv.customer?.name || '').toLowerCase().includes(q)
      );
    }
    return filtered.sort(sortByInvoiceDate);
  }, [unpaidInvoices, preselectedInvoice, anchorCustomerId, selected, debouncedSearch, customerId]);

  const totalAllocated = Object.values(selected).reduce((sum, n) => sum + Number(n || 0), 0);
  const received = Number(receivedAmount);
  const hasReceived = Number.isFinite(received) && received > 0.009;
  const unallocated = hasReceived ? received - totalAllocated : 0;

  const {
    register,
    handleSubmit,
    watch,
    getValues,
    reset,
    formState: { errors },
  } = useForm<PaymentFormData>({
    resolver: zodResolver(paymentSchema),
    defaultValues: paymentDefaultValues,
  });

  const { draftSavedAt, draftRestored, clearDraft, discardDraft } = useModuleFormDraft({
    moduleKey: FORM_DRAFT_MODULES.payment,
    watch,
    getValues,
    reset,
    defaultValues: paymentDefaultValues,
    isMeaningful: (data) =>
      Boolean(data.method) ||
      Boolean(data.reference?.trim()) ||
      Boolean(data.notes?.trim()) ||
      Object.keys(selected).length > 0 ||
      Boolean(invoiceSearch.trim()) ||
      Boolean(customerId) ||
      Boolean(receivedAmount.trim()),
    getUiState: () => ({
      selected,
      invoiceSearch,
      customerId,
      receivedAmount,
    }),
    onRestoreUi: (ui) => {
      if (ui?.selected && typeof ui.selected === 'object') {
        setSelected(ui.selected as Record<string, number>);
      }
      if (typeof ui?.invoiceSearch === 'string') setInvoiceSearch(ui.invoiceSearch);
      if (typeof ui?.customerId === 'string') setCustomerId(ui.customerId);
      if (typeof ui?.receivedAmount === 'string') setReceivedAmount(ui.receivedAmount);
    },
  });

  const method = watch('method');

  const toggleInvoice = (inv: Invoice) => {
    setSelected((prev) => {
      if (prev[inv.id] != null) {
        const next = { ...prev };
        delete next[inv.id];
        return next;
      }
      if (anchorCustomerId && inv.customer?.id && inv.customer.id !== anchorCustomerId) {
        return prev;
      }
      return { ...prev, [inv.id]: invoiceBalance(inv) };
    });
  };

  const setAllocAmount = (invoiceId: string, value: string, max: number) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
      setSelected((prev) => {
        const next = { ...prev };
        delete next[invoiceId];
        return next;
      });
      return;
    }
    setSelected((prev) => ({ ...prev, [invoiceId]: Math.min(n, max) }));
  };

  const selectAllVisible = () => {
    const next: Record<string, number> = { ...selected };
    for (const inv of visibleInvoices) {
      if (anchorCustomerId && inv.customer?.id && inv.customer.id !== anchorCustomerId) continue;
      next[inv.id] = invoiceBalance(inv);
    }
    setSelected(next);
  };

  const autoAllocateOldestFirst = () => {
    if (!hasReceived) return;
    let remaining = received;
    const next: Record<string, number> = {};
    for (const inv of visibleInvoices) {
      if (remaining <= 0.009) break;
      if (anchorCustomerId && inv.customer?.id && inv.customer.id !== anchorCustomerId) continue;
      const bal = invoiceBalance(inv);
      if (bal <= 0.009) continue;
      const slice = Math.min(bal, remaining);
      next[inv.id] = slice;
      remaining -= slice;
    }
    setSelected(next);
  };

  const handleCustomerChange = (id: string) => {
    setCustomerId(id);
    if (!id) return;
    setSelected((prev) => {
      const next: Record<string, number> = {};
      for (const [invId, amount] of Object.entries(prev)) {
        const inv = unpaidInvoices.find((i) => i.id === invId);
        if (inv?.customer?.id === id) next[invId] = amount;
      }
      return next;
    });
  };

  const mutation = useMutation({
    mutationFn: (data: PaymentFormData) => {
      const allocations = Object.entries(selected)
        .filter(([, amount]) => Number(amount) > 0.009)
        .map(([invoiceId, amount]) => ({ invoiceId, amount: Number(amount) }));
      if (allocations.length === 0) {
        throw new Error('Select at least one invoice and amount');
      }
      return financeApi.payments({
        paymentDate: data.paymentDate,
        method: data.method || undefined,
        reference: data.reference || undefined,
        notes: data.notes || undefined,
        allocations,
      });
    },
    onSuccess: () => {
      void clearDraft();
      queryClient.invalidateQueries({ queryKey: ['invoices'] });
      queryClient.invalidateQueries({ queryKey: ['invoice-detail'] });
      queryClient.invalidateQueries({ queryKey: ['invoices-for-payment'] });
      queryClient.invalidateQueries({ queryKey: ['finance-stats'] });
      queryClient.invalidateQueries({ queryKey: ['finance-overview'] });
      queryClient.invalidateQueries({ queryKey: ['payments'] });
      queryClient.invalidateQueries({ queryKey: ['bank-reconciliation'] });
      queryClient.invalidateQueries({ queryKey: ['customer-balance-summary'] });
      queryClient.invalidateQueries({ queryKey: ['customers'] });
      queryClient.invalidateQueries({ queryKey: ['customer-statement'] });
      onSuccess();
    },
  });

  const requireReceivedMatch =
    hasReceived || method === 'CHEQUE' || Object.keys(selected).length > 1;

  let selectionError: string | null = null;
  if (requireReceivedMatch && !hasReceived) {
    selectionError = 'Enter the total amount received (e.g. cheque face value)';
  } else if (Object.keys(selected).length === 0) {
    selectionError = 'Select one or more invoices and enter an amount on each';
  } else if (totalAllocated <= 0.009) {
    selectionError = 'Enter amounts for the selected invoices';
  } else if (hasReceived && totalAllocated > received + 0.01) {
    selectionError = `Allocated total exceeds amount received (${formatCurrency(received)})`;
  } else if (requireReceivedMatch && hasReceived && Math.abs(totalAllocated - received) > 0.01) {
    selectionError = `Allocated total must equal amount received (${formatCurrency(received)}). Adjust amounts or use Auto-split.`;
  }

  return (
    <form
      onSubmit={handleSubmit((data) => {
        if (selectionError) return;
        mutation.mutate(data);
      })}
      className="space-y-4"
    >
      <FormDraftNotice draftSavedAt={draftSavedAt} draftRestored={draftRestored} onDiscard={discardDraft} />

      <Alert variant="info">
        One receipt (cheque, transfer, M-Pesa, etc.) can clear <strong>several invoices</strong>. Pick the
        customer, enter the <strong>amount received</strong>, then split across invoices below.
      </Alert>

      {mutation.isError && <Alert variant="error">{getApiErrorMessage(mutation.error)}</Alert>}

      <CustomerSearchSelect
        label="Customer *"
        value={customerId}
        onChange={handleCustomerChange}
        salesPersonFilterMode="quotation"
        placeholder="Search customer — then pick their open invoices"
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label="Payment date *"
          type="date"
          {...register('paymentDate')}
          error={errors.paymentDate?.message}
        />
        <Select label="Payment method" options={paymentMethodOptions} {...register('method')} />
        <Input
          label={
            method === 'CHEQUE'
              ? 'Cheque number *'
              : method === 'MPESA'
                ? 'M-Pesa code *'
                : 'Reference'
          }
          placeholder={
            method === 'CHEQUE'
              ? 'Cheque number'
              : method === 'MPESA'
                ? 'e.g. QHK7X2ABCD'
                : 'Bank ref / slip no.'
          }
          {...register('reference')}
          error={errors.reference?.message}
        />
        <Input
          label="Amount received (cheque / transfer total) *"
          type="number"
          step="0.01"
          min={0.01}
          inputMode="decimal"
          placeholder="e.g. 1000000"
          value={receivedAmount}
          onChange={(e) => setReceivedAmount(e.target.value)}
        />
        <Input
          label="Notes (optional)"
          placeholder="e.g. Cheque from Client A — clearing Dec invoices"
          className="sm:col-span-2"
          {...register('notes')}
        />
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-sm font-medium text-slate-700">Allocate to invoices *</label>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="text-xs text-primary-600 hover:underline disabled:opacity-40"
              disabled={!customerId && visibleInvoices.length === 0}
              onClick={selectAllVisible}
            >
              Select all open
            </button>
            <button
              type="button"
              className="text-xs text-primary-600 hover:underline disabled:opacity-40"
              disabled={!hasReceived || visibleInvoices.length === 0}
              onClick={autoAllocateOldestFirst}
            >
              Auto-split (oldest first)
            </button>
          </div>
        </div>

        {!customerId && (
          <div className="relative">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
            <input
              type="search"
              value={invoiceSearch}
              onChange={(e) => setInvoiceSearch(e.target.value)}
              placeholder="Or search invoice # without choosing customer…"
              className="w-full rounded-xl border border-primary-100 bg-white py-2 pl-9 pr-3 text-sm shadow-sm focus:border-primary-400 focus:outline-none focus:ring-2 focus:ring-primary-500/20"
            />
          </div>
        )}

        <div className="max-h-72 overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100 bg-white">
          {!customerId && !debouncedSearch && visibleInvoices.length === 0 ? (
            <p className="px-3 py-4 text-sm text-slate-500">Choose a customer to list their unpaid invoices.</p>
          ) : isFetching && visibleInvoices.length === 0 ? (
            <p className="px-3 py-4 text-sm text-slate-500">Loading invoices…</p>
          ) : visibleInvoices.length === 0 ? (
            <p className="px-3 py-4 text-sm text-slate-500">No unpaid sales invoices found.</p>
          ) : (
            visibleInvoices.map((inv) => {
              const bal = invoiceBalance(inv);
              const checked = selected[inv.id] != null;
              const lockedOut =
                Boolean(anchorCustomerId) &&
                Boolean(inv.customer?.id) &&
                inv.customer!.id !== anchorCustomerId &&
                !checked;
              return (
                <div
                  key={inv.id}
                  className={`flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between ${
                    lockedOut ? 'opacity-40' : ''
                  }`}
                >
                  <label className="flex items-start gap-2 min-w-0 cursor-pointer flex-1">
                    <input
                      type="checkbox"
                      className="mt-1 rounded border-slate-300"
                      checked={checked}
                      disabled={lockedOut}
                      onChange={() => toggleInvoice(inv)}
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-slate-900 truncate">
                        {inv.invoiceNumber}
                      </span>
                      <span className="block text-xs text-slate-500 truncate">
                        {inv.customer?.name || 'Customer'}
                        {inv.invoiceDate ? ` · ${inv.invoiceDate.slice(0, 10)}` : ''}
                        {' · Balance '}
                        {formatCurrency(bal)}
                      </span>
                    </span>
                  </label>
                  {checked && (
                    <div className="flex items-center gap-2 sm:w-44 shrink-0">
                      <input
                        type="number"
                        step="0.01"
                        min={0.01}
                        max={bal}
                        inputMode="decimal"
                        value={selected[inv.id] ?? ''}
                        onChange={(e) => setAllocAmount(inv.id, e.target.value, bal)}
                        className="w-full rounded-lg border border-primary-100 px-2 py-1.5 text-sm tabular-nums"
                        aria-label={`Amount for ${inv.invoiceNumber}`}
                      />
                      <button
                        type="button"
                        className="text-[11px] text-primary-600 whitespace-nowrap hover:underline"
                        onClick={() => setSelected((prev) => ({ ...prev, [inv.id]: bal }))}
                      >
                        Full
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
        {selectionError && <p className="text-sm text-red-600">{selectionError}</p>}
      </div>

      <div className="rounded-xl bg-slate-50 border border-slate-100 px-4 py-3 text-sm space-y-1">
        <div className="flex justify-between gap-3">
          <span className="text-slate-500">
            {Object.keys(selected).filter((id) => (selected[id] || 0) > 0.009).length} invoice(s) · one
            payment record
          </span>
          <span className="font-semibold text-slate-900 tabular-nums">
            Allocated {formatCurrency(totalAllocated)}
          </span>
        </div>
        {hasReceived && (
          <div className="flex justify-between gap-3 text-xs">
            <span className="text-slate-500">Received</span>
            <span className="tabular-nums font-medium">{formatCurrency(received)}</span>
          </div>
        )}
        {hasReceived && Math.abs(unallocated) > 0.01 && (
          <p className="text-xs text-amber-700">
            Unallocated: {formatCurrency(unallocated)} — adjust invoice amounts to match the cheque total.
          </p>
        )}
      </div>

      <div className="flex justify-end gap-3 pt-4 border-t">
        <Button type="button" variant="secondary" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" loading={mutation.isPending} disabled={Boolean(selectionError)}>
          Record payment
        </Button>
      </div>
    </form>
  );
}