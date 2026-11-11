export type PaymentVoidFields = {
  voidedAt?: string | null;
  isReconciled?: boolean;
  statementLine?: { id: string } | null;
  mpesaTransaction?: { id: string } | null;
  voidable?: boolean;
  voidBlockedReason?: string | null;
};

export function paymentVoidBlockedReason(payment: PaymentVoidFields): string | null {
  if (payment.voidBlockedReason) return payment.voidBlockedReason;
  if (payment.voidedAt) {
    return 'This payment has already been voided.';
  }
  if (payment.isReconciled) {
    return 'Bank-reconciled payments must be unreconciled before voiding.';
  }
  if (payment.statementLine) {
    return 'Unmatch the bank statement line before voiding.';
  }
  if (payment.mpesaTransaction) {
    return 'Unlink the M-Pesa transaction before voiding.';
  }
  return null;
}

export function isPaymentVoidable(payment: PaymentVoidFields): boolean {
  if (payment.voidable === false) return false;
  if (payment.voidable === true) return true;
  return paymentVoidBlockedReason(payment) === null;
}
