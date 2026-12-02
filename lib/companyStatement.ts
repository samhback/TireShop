import type { Prisma } from "@prisma/client";

type StatementInvoice = {
  status: string;
  total: { toString(): string } | number;
};

export function statementPaymentSummary(invoices: StatementInvoice[]) {
  return {
    isPaid:
      invoices.length > 0 &&
      invoices.every((invoice) => invoice.status === "paid"),
    balanceDue: invoices.reduce(
      (sum, invoice) =>
        sum + (invoice.status === "paid" ? 0 : Number(invoice.total.toString())),
      0,
    ),
  };
}

// Both payment paths take this lock before changing invoices. This serializes
// payments on one statement so two simultaneous final payments cannot each see
// the other's invoice as unpaid and leave the statement unsynchronized.
export async function lockCompanyStatement(
  tx: Prisma.TransactionClient,
  statementId: number,
) {
  await tx.$queryRaw`SELECT id FROM "company-invoices" WHERE id = ${statementId} FOR UPDATE`;
}

export async function syncCompanyStatementPayment(
  tx: Prisma.TransactionClient,
  statementId: number,
) {
  const invoices = await tx.invoice.findMany({
    where: { companyInvoiceId: statementId },
    select: { status: true, total: true, paidAt: true, paidByUsername: true },
  });

  if (!statementPaymentSummary(invoices).isPaid) return;

  const lastPayment = invoices.reduce<(typeof invoices)[number] | null>(
    (latest, invoice) =>
      invoice.paidAt && (!latest?.paidAt || invoice.paidAt > latest.paidAt)
        ? invoice
        : latest,
    null,
  );

  // Reconcile status only; the individual invoices already have their payment
  // records. Do not invent another payment or a shared payment method.
  await tx.companyInvoice.updateMany({
    where: { id: statementId, status: { not: "paid" } },
    data: {
      status: "paid",
      paidAt: lastPayment?.paidAt ?? null,
      paidByUsername: lastPayment?.paidByUsername ?? null,
    },
  });
}
