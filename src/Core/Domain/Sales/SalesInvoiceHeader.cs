//-----------------------------------------------------------------------
// <copyright file="SalesInvoiceHeader.cs" company="AccountGo">
// Copyright (c) 2015-2026 Marvin Perez and AccountGo contributors.
// SPDX-License-Identifier: AGPL-3.0-only
// <author>Marvin Perez</author>
// <date>1/11/2015 9:48:38 AM</date>
// </copyright>
//-----------------------------------------------------------------------

using Core.Domain.Financials;
using System;
using System.Linq;
using System.Collections.Generic;
using System.ComponentModel.DataAnnotations.Schema;

namespace Core.Domain.Sales
{
    [Table("SalesInvoiceHeader")]
    [PublicIdPrefix("inv")]
    public partial class SalesInvoiceHeader : BaseEntity, ICompanyOwned, IHasPublicId
    {
        public string PublicId { get; set; } = string.Empty;
        public SalesInvoiceHeader()
        {
            SalesInvoiceLines = new HashSet<SalesInvoiceLine>();
            SalesReceipts = new HashSet<SalesReceiptHeader>();
            CustomerAllocations = new HashSet<CustomerAllocation>();
        }

        public int CompanyId { get; set; }

        public int CustomerId { get; set; }
        public int? GeneralLedgerHeaderId { get; set; }
        /// <summary>The entry that reversed the invoice's posting when it was voided.</summary>
        public int? VoidGeneralLedgerHeaderId { get; set; }
        /// <summary>The Accounts Receivable account debited when the invoice was issued.</summary>
        public int? ReceivableAccountId { get; set; }
        public decimal CreditedAmount { get; set; }
        public decimal WrittenOffAmount { get; set; }
        [System.ComponentModel.DataAnnotations.ConcurrencyCheck]
        public long Version { get; set; }
        public string? No { get; set; }
        public DateTime Date { get; set; }
        public decimal ShippingHandlingCharge{ get; set; }
        /// <summary>Null means custom terms: the due date was set by hand.</summary>
        public int? PaymentTermId { get; set; }
        /// <summary>Stored since due dates could be set by hand; null on invoices saved before that (see <see cref="ResolveDueDate"/>).</summary>
        public DateTime? DueDate { get; set; }
        public string? ReferenceNo { get; set; }
        public string? Notes { get; set; }
        /// <summary>
        /// Null: never set (a draft prints the workspace's payment bank or default text; the text is stored when the
        /// invoice is issued). Empty: the user cleared it on purpose, so nothing prints. Otherwise the invoice's own text.
        /// </summary>
        public string? PaymentInstructions { get; set; }
        /// <summary>The seller as printed when the invoice was issued (<see cref="InvoiceSeller"/> JSON); null while a draft.</summary>
        public string? SellerJson { get; set; }
        /// <summary>The customer as printed when the invoice was issued (<see cref="InvoiceBillTo"/> JSON); null while a draft.</summary>
        public string? BillToJson { get; set; }
        public SalesInvoiceStatus? Status { get; set; }
        /// <summary>
        /// How this invoice was created when not through the normal sales UI (#436 I5).
        /// Null for ordinary invoices. Set to <see cref="SalesInvoiceOrigins.StatementOtherIncome"/>
        /// for statement-recorded other income so a later sales-receipt document can find them.
        /// </summary>
        public SalesInvoiceOrigins? Origin { get; set; }
        public virtual Customer Customer { get; set; } = null!;
        public virtual Account? ReceivableAccount { get; set; }
        public virtual GeneralLedgerHeader? GeneralLedgerHeader { get; set; }
        public virtual GeneralLedgerHeader? VoidGeneralLedgerHeader { get; set; }

        public virtual ICollection<SalesInvoiceLine> SalesInvoiceLines { get; set; } = null!;
        [NotMapped]
        public virtual ICollection<SalesReceiptHeader> SalesReceipts { get; set; } = null!;
        public virtual ICollection<CustomerAllocation> CustomerAllocations { get; set; } = null!;
        /// <summary>Records the seller once, when the invoice is first issued; drafts and voided drafts keep following the workspace.</summary>
        public void CaptureSellerIfIssued(Company? company, CompanySetting? setting)
        {
            if (Status is null or SalesInvoiceStatus.Draft or SalesInvoiceStatus.Void || SellerJson != null)
                return;
            SellerJson = InvoiceSeller.FromWorkspace(company, setting).ToJson();
        }

        /// <summary>Records the customer once, when the invoice is first issued; drafts keep following the customer.</summary>
        public void CaptureBillToIfIssued(Party? customerParty, Contact? billToContact = null)
        {
            if (Status is null or SalesInvoiceStatus.Draft or SalesInvoiceStatus.Void || BillToJson != null)
                return;
            BillToJson = InvoiceBillTo.FromParty(customerParty, billToContact).ToJson();
        }

        /// <summary>
        /// Stores the payment instructions as they resolve at issue, so an issued invoice never changes when the workspace's
        /// payment bank or default text changes later. An empty value means the user cleared the field on purpose and is kept.
        /// Call once, when the invoice is first issued.
        /// </summary>
        public void CapturePaymentInstructionsIfIssued(string? resolvedInstructions)
        {
            if (Status is null or SalesInvoiceStatus.Draft or SalesInvoiceStatus.Void)
                return;
            if (PaymentInstructions != null && string.IsNullOrWhiteSpace(PaymentInstructions))
                return;
            if (!string.IsNullOrWhiteSpace(resolvedInstructions))
                PaymentInstructions = resolvedInstructions.Trim();
        }

        /// <summary>
        /// The stored due date, or for invoices saved before due dates were stored, the date they have always shown:
        /// the term's days as calendar days after the invoice date (30 without a term).
        /// </summary>
        public DateTime ResolveDueDate(PaymentTerm? term) =>
            DueDate ?? Date.AddDays(term?.DueAfterDays ?? 30);

        public decimal ComputeTotalTax()
        {
            return SalesInvoiceLines.Sum(line => line.TaxAmount);
        }

        public decimal ComputeTotalDiscount()
        {
            decimal totalDiscount = 0;
            return totalDiscount;
        }

        public decimal TotalAllocated() =>
            Math.Round(CustomerAllocations?.Sum(a => a.Amount) ?? 0, 2, MidpointRounding.AwayFromZero);

        public decimal TotalSettled() =>
            Math.Round(TotalAllocated() + CreditedAmount + WrittenOffAmount, 2, MidpointRounding.AwayFromZero);

        public decimal BalanceDue() =>
            Math.Round(Math.Max(0, GrandTotal() - TotalSettled()), 2, MidpointRounding.AwayFromZero);

        /// <summary>
        /// What was still owed on this invoice at the end of <paramref name="asOf"/>, following ledger dates: the invoice
        /// counts from its own date, receipts from their allocation date, and a void from the date its reversal was posted.
        /// </summary>
        /// <param name="voidDate">The posting date of the void reversal, or null when a voided invoice never reached the ledger.</param>
        /// <param name="creditAndWriteOffSettledAsOf">Net dated credit applications and write-offs (net of reversals) as of <paramref name="asOf"/>.</param>
        public decimal BalanceDueAsOf(DateTime asOf, DateTime? voidDate, decimal creditAndWriteOffSettledAsOf = 0m)
        {
            var day = asOf.Date;
            var allocations = CustomerAllocations ?? new List<CustomerAllocation>();
            if (Date.Date > day)
                return 0;
            if (Status == SalesInvoiceStatus.Draft && allocations.Count == 0 && creditAndWriteOffSettledAsOf == 0m)
                return 0;
            if (Status == SalesInvoiceStatus.Void && (voidDate == null || voidDate.Value.Date <= day))
                return 0;

            var allocated = allocations.Where(a => a.Date.Date <= day).Sum(a => a.Amount);
            return Math.Round(Math.Max(0, GrandTotal() - allocated - creditAndWriteOffSettledAsOf), 2, MidpointRounding.AwayFromZero);
        }

        public bool IsFullPaid() =>
            TotalSettled() >= GrandTotal() - 0.005m;

        public decimal ComputeTotalAmount()
        {
            return SalesInvoiceLines.Sum(line => line.Subtotal);
        }

        public decimal GrandTotal() =>
            Math.Round(ComputeTotalAmount() + ComputeTotalTax() + ShippingHandlingCharge, 2, MidpointRounding.AwayFromZero);

        public bool IsPaid() =>
            Status != SalesInvoiceStatus.Draft
            && Status != SalesInvoiceStatus.Void
            && BalanceDue() <= 0.005m
            && TotalAllocated() > 0m;

        public string DisplayStatus(DateTime dueDate, DateTime today)
        {
            if (Status == SalesInvoiceStatus.Void) return "Void";
            if (Status == SalesInvoiceStatus.Draft) return "Draft";
            var paid = TotalAllocated();
            var settled = TotalSettled();
            var balance = BalanceDue();
            if (paid > 0m && balance <= 0.005m) return "Paid";
            if (settled > 0m && balance <= 0.005m) return "Settled";
            if (paid > 0m) return "Partially Paid";
            if (settled > 0m) return "Partially Settled";
            if (dueDate.Date < today.Date && balance > 0.005m) return "Overdue";
            return "Open";
        }

        public string? SettlementSummary()
        {
            var cash = TotalAllocated();
            if (cash <= 0m && CreditedAmount <= 0m && WrittenOffAmount <= 0m)
                return null;
            return $"Settled: cash {cash:0.00}, credits {CreditedAmount:0.00}, written off {WrittenOffAmount:0.00}";
        }

        public void EnsureEditable()
        {
            if (Status != SalesInvoiceStatus.Draft || GeneralLedgerHeaderId.HasValue)
                throw new InvalidOperationException("Issued invoices can't be edited. Void it and issue a new one.");
        }

        /// <summary>
        /// Refuses an edit that names a line this invoice doesn't have, for example one someone else removed meanwhile.
        /// Id 0 is a new line.
        /// </summary>
        public void EnsureHasLines(System.Collections.Generic.IEnumerable<int> lineIds)
        {
            if (lineIds.Any(id => id != 0 && SalesInvoiceLines.All(line => line.Id != id)))
                throw new InvalidOperationException("A line in this edit is no longer on the invoice. Reload the invoice and try again.");
        }

        public void EnsureCanBeVoided()
        {
            if (Status == SalesInvoiceStatus.Draft)
                throw new InvalidOperationException("Draft invoices cannot be voided. Delete the draft instead.");
            if (IsPaid())
                throw new InvalidOperationException("Cannot void a paid invoice.");
            if (TotalAllocated() > 0 || CreditedAmount > 0 || WrittenOffAmount > 0)
                throw new InvalidOperationException("Cannot void an invoice with recorded payments, credits, or write-offs. Reverse them first.");
            if (Status == SalesInvoiceStatus.Closed || IsFullPaid())
                throw new InvalidOperationException("Cannot void a paid invoice.");
        }

        public void EnsureCanRecordPayment(decimal amount)
        {
            if (amount <= 0)
                throw new InvalidOperationException("Payment amount must be greater than zero.");
            if (Status == SalesInvoiceStatus.Draft)
                throw new InvalidOperationException("Issue the invoice before recording a payment.");
            if (Status == SalesInvoiceStatus.Void)
                throw new InvalidOperationException("Cannot record a payment on a void invoice.");
            if (Status == SalesInvoiceStatus.Closed || IsPaid() || IsFullPaid() || BalanceDue() <= 0.005m)
                throw new InvalidOperationException("Cannot record a payment on an invoice that is already paid.");
            if (amount > BalanceDue() + 0.005m)
                throw new InvalidOperationException($"Payment amount ({amount:0.00}) exceeds balance due ({BalanceDue():0.00}).");
        }

        public void RefreshPaymentStatus()
        {
            if (Status is SalesInvoiceStatus.Draft or SalesInvoiceStatus.Void)
                return;

            Status = BalanceDue() <= 0.005m ? SalesInvoiceStatus.Closed : SalesInvoiceStatus.Open;
        }
    }
}
