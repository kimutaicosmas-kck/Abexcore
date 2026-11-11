export type PaymentVoidFields = {
  voidedAt?: Date | string | null;
  isReconciled?: boolean;
  statementLine?: { id: string } | null;
  mpesaTransaction?: { id: string } | null;
};

export function paymentVoidBlockedReason(payment: PaymentVoidFields): string | null {
  if (payment.voidedAt) {
    return 'This payment has already been voided.';
  }
  if (payment.isReconciled) {
    return 'Bank-reconciled payments must be unreconciled before voiding.';
  }
  if (payment.statementLine) {
    return 'Unmatch the bank statement line before voiding this payment.';
  }
  if (payment.mpesaTransaction) {
    return 'Unlink the M-Pesa transaction before voiding this payment.';
  }
  return null;
}

export function isPaymentVoidable(payment: PaymentVoidFields): boolean {
  return paymentVoidBlockedReason(payment) === null;
}
