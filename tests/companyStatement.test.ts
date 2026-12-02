import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import {
  statementPaymentSummary,
  syncCompanyStatementPayment,
} from "../lib/companyStatement";

test("a historical statement with individually paid invoices is paid with no balance", () => {
  assert.deepEqual(statementPaymentSummary([
    { status: "paid", total: new Prisma.Decimal("20.00") },
    { status: "paid", total: new Prisma.Decimal("20.00") },
  ]), { isPaid: true, balanceDue: 0 });
});

test("a partially paid statement bills only the invoices still outstanding", () => {
  assert.deepEqual(statementPaymentSummary([
    { status: "paid", total: new Prisma.Decimal("619.04") },
    { status: "unpaid", total: new Prisma.Decimal("20.00") },
  ]), { isPaid: false, balanceDue: 20 });
});

test("empty statements are not automatically considered paid", () => {
  assert.deepEqual(statementPaymentSummary([]), { isPaid: false, balanceDue: 0 });
});

type Invoice = {
  status: string;
  total: Prisma.Decimal;
  paidAt: Date | null;
  paidByUsername: string | null;
};

function fixture(invoices: Invoice[]) {
  const statement = {
    id: 84,
    status: "unpaid",
    paidAt: null as Date | null,
    paidByUsername: null as string | null,
    paymentMethod: null,
  };
  const writes: unknown[] = [];
  const tx = {
    invoice: {
      findMany: async ({ where }: { where: { companyInvoiceId: number } }) => {
        assert.equal(where.companyInvoiceId, statement.id);
        return invoices;
      },
    },
    companyInvoice: {
      updateMany: async ({ where, data }: {
        where: { id: number; status: { not: string } };
        data: Partial<typeof statement>;
      }) => {
        if (statement.id !== where.id || statement.status === where.status.not) {
          return { count: 0 };
        }
        writes.push(data);
        Object.assign(statement, data);
        return { count: 1 };
      },
    },
  } as unknown as Prisma.TransactionClient;
  return { tx, statement, writes };
}

test("the last individual payment settles the statement without a second payment", async () => {
  const invoices: Invoice[] = [
    { status: "paid", total: new Prisma.Decimal(20), paidAt: new Date("2026-11-01T10:00:00Z"), paidByUsername: "first" },
    { status: "unpaid", total: new Prisma.Decimal(20), paidAt: null, paidByUsername: null },
  ];
  // This transaction exposes no payment.create: reconciliation must not create
  // receipts for money already recorded against the invoices.
  const { tx, statement, writes } = fixture(invoices);
  await syncCompanyStatementPayment(tx, 84);
  assert.equal(statement.status, "unpaid");
  assert.equal(writes.length, 0);

  invoices[1] = { ...invoices[1], status: "paid", paidAt: new Date("2026-12-01T10:00:00Z"), paidByUsername: "last" };
  await syncCompanyStatementPayment(tx, 84);
  assert.equal(statement.status, "paid");
  assert.deepEqual(statement.paidAt, invoices[1].paidAt);
  assert.equal(statement.paidByUsername, "last");
  assert.equal(statement.paymentMethod, null);

  await syncCompanyStatementPayment(tx, 84);
  assert.equal(writes.length, 1, "retrying does not rewrite payment history");
});

test("reconciliation uses the latest actual payment, regardless of invoice order", async () => {
  const latest = new Date("2026-12-01T10:00:00Z");
  const { tx, statement } = fixture([
    { status: "paid", total: new Prisma.Decimal(20), paidAt: latest, paidByUsername: "last" },
    { status: "paid", total: new Prisma.Decimal(20), paidAt: new Date("2026-11-01T10:00:00Z"), paidByUsername: "first" },
  ]);
  await syncCompanyStatementPayment(tx, 84);
  assert.deepEqual(statement.paidAt, latest);
  assert.equal(statement.paidByUsername, "last");
});

test("historical paid invoices without timestamps do not get invented payment details", async () => {
  const { tx, statement } = fixture([
    { status: "paid", total: new Prisma.Decimal(20), paidAt: null, paidByUsername: null },
  ]);
  await syncCompanyStatementPayment(tx, 84);
  assert.equal(statement.status, "paid");
  assert.equal(statement.paidAt, null);
  assert.equal(statement.paidByUsername, null);
});

test("reconciliation leaves empty statements unchanged", async () => {
  const { tx, statement, writes } = fixture([]);
  await syncCompanyStatementPayment(tx, 84);
  assert.equal(statement.status, "unpaid");
  assert.equal(writes.length, 0);
});
