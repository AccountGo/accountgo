// Copyright (c) 2015-2026 Marvin Perez and AccountGo contributors.
// SPDX-License-Identifier: AGPL-3.0-only

using System.Collections.Generic;
using System.Linq;
using Core.Domain;
using Core.Domain.Sales;

namespace Services.Sales
{
    /// <summary>
    /// Copies a sales invoice request onto the entities. The invoice number and status are set by the caller. Credited and
    /// written-off amounts and the version are never taken from a request: only credits, write-offs and payments change them.
    /// </summary>
    internal static class SalesInvoiceMapping
    {
        public static SalesOrderHeader ToSalesOrder(Dto.Sales.SalesInvoice dto) => new()
        {
            Id = dto.Id,
            CustomerId = dto.CustomerId,
            PaymentTermId = dto.PaymentTermId,
            No = dto.No,
            ReferenceNo = dto.ReferenceNo,
            Date = dto.InvoiceDate,
            Status = SalesOrderStatus.FullyInvoiced,
            ModifiedBy = dto.ModifiedBy
        };

        /// <summary>
        /// Copies the request onto <paramref name="invoice"/>. Lines are matched by id: a match is edited in place, an
        /// unknown line is added, and a line missing from the request is dropped.
        /// </summary>
        public static void Apply(Dto.Sales.SalesInvoice dto, SalesInvoiceHeader invoice)
        {
            invoice.Id = dto.Id;
            invoice.CustomerId = dto.CustomerId;
            invoice.PaymentTermId = dto.PaymentTermId;
            invoice.Date = dto.InvoiceDate;
            invoice.DueDate = dto.DueDate;
            invoice.ReferenceNo = dto.ReferenceNo;
            invoice.Notes = dto.Notes;
            invoice.PaymentInstructions = dto.PaymentInstructions;
            invoice.ShippingHandlingCharge = dto.ShippingHandlingCharge;
            invoice.ModifiedBy = dto.ModifiedBy;

            var lines = dto.SalesInvoiceLines!.Select(line => ToInvoiceLine(line, invoice.SalesInvoiceLines)).ToList();
            invoice.SalesInvoiceLines.Clear();
            foreach (var line in lines)
                invoice.SalesInvoiceLines.Add(line);
        }

        private static SalesInvoiceLine ToInvoiceLine(Dto.Sales.SalesInvoiceLine dto, IEnumerable<SalesInvoiceLine> existing)
        {
            var match = dto.Id == 0 ? null : existing.FirstOrDefault(line => line.Id == dto.Id);
            var line = match ?? new SalesInvoiceLine();

            line.Id = dto.Id;
            line.ItemId = dto.ItemId.GetValueOrDefault();
            line.MeasurementId = dto.MeasurementId.GetValueOrDefault();
            line.Quantity = dto.Quantity.GetValueOrDefault();
            line.Amount = dto.Amount.GetValueOrDefault();
            line.Discount = dto.Discount.GetValueOrDefault();
            line.TaxId = dto.TaxId;
            line.TaxAmount = dto.TaxAmount.GetValueOrDefault();
            line.SalesAccountId = dto.SalesAccountId;
            line.ModifiedBy = dto.ModifiedBy;

            if (match == null)
            {
                // On an invoice made from a sales order, the line's id is the sales order line's. 0 marks a line that is
                // not on the order yet, so it brings its own order line.
                line.SalesOrderLineId = dto.Id;
                if (dto.Id == 0)
                    line.SalesOrderLine = ToSalesOrderLine(dto);
            }

            return line;
        }

        private static SalesOrderLine ToSalesOrderLine(Dto.Sales.SalesInvoiceLine dto) => new()
        {
            Id = dto.Id,
            ItemId = dto.ItemId.GetValueOrDefault(),
            MeasurementId = dto.MeasurementId.GetValueOrDefault(),
            Quantity = dto.Quantity.GetValueOrDefault(),
            Amount = dto.Amount.GetValueOrDefault(),
            Discount = dto.Discount.GetValueOrDefault(),
            ModifiedBy = dto.ModifiedBy
        };
    }
}
