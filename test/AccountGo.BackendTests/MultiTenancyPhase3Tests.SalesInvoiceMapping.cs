#nullable disable
using System;
using System.Linq;
using System.Net.Http;
using System.Threading.Tasks;
using Core.Domain;
using Core.Domain.Sales;
using Microsoft.EntityFrameworkCore;
using Xunit;
using Xunit.Abstractions;

namespace AccountGo.BackendTests
{
    /// <summary>Pins what CreateSalesInvoice and UpdateSalesInvoice copy from the request onto the stored invoice and order.</summary>
    public sealed class SalesInvoiceMappingTests : MultiTenancyPhase3TestBase
    {
        public SalesInvoiceMappingTests(ITestOutputHelper output) : base(output) { }

        [Fact]
        public async Task Create_CopiesTheRequest_OntoTheInvoiceAndItsSalesOrder()
        {
            var request = await FullRequest();
            var created = await Post("CreateSalesInvoice", request);

            WithDb(db =>
            {
                var invoice = db.SalesInvoiceHeaders.Include(i => i.SalesInvoiceLines).Single(i => i.Id == created.Id);
                AssertHeader(request, invoice);
                Assert.Equal(SalesInvoiceStatus.Draft, invoice.Status);
                Assert.Equal(2, invoice.SalesInvoiceLines.Count);
                foreach (var (sent, line) in request.SalesInvoiceLines.Zip(invoice.SalesInvoiceLines.OrderBy(l => l.Id)))
                    AssertLine(sent, line);

                var orderLineIds = invoice.SalesInvoiceLines.OrderBy(l => l.Id).Select(l => l.SalesOrderLineId).ToList();
                var order = db.SalesOrderHeaders.Include(o => o.SalesOrderLines)
                    .Single(o => o.SalesOrderLines.Any(l => l.Id == orderLineIds[0]));
                Assert.Equal(request.CustomerId, order.CustomerId);
                Assert.Equal(request.PaymentTermId, order.PaymentTermId);
                Assert.Equal(request.ReferenceNo, order.ReferenceNo);
                Assert.Equal(request.InvoiceDate, order.Date);
                Assert.Equal(SalesOrderStatus.FullyInvoiced, order.Status);
                Assert.Equal(orderLineIds, order.SalesOrderLines.OrderBy(l => l.Id).Select(l => (int?)l.Id));
                foreach (var (sent, line) in request.SalesInvoiceLines.Zip(order.SalesOrderLines.OrderBy(l => l.Id)))
                    AssertOrderLine(sent, line);
            });
        }

        [Fact]
        public async Task Update_EditsMatchedLines_AndDropsTheRest()
        {
            var created = await Post("CreateSalesInvoice", await FullRequest());
            int keptId = 0, droppedId = 0, keptOrderLineId = 0;
            WithDb(db =>
            {
                var lines = db.SalesInvoiceLines.Where(l => l.SalesInvoiceHeaderId == created.Id).OrderBy(l => l.Id).ToList();
                (keptId, droppedId) = (lines[0].Id, lines[1].Id);
                keptOrderLineId = lines[0].SalesOrderLineId.Value;
                lines[0].Description = "Typed on the invoice";
                db.SaveChanges();
            });

            var request = await GetInvoice(created.Id);
            request.InvoiceDate = request.InvoiceDate.AddDays(-1);
            request.DueDate = request.InvoiceDate.AddDays(45);
            request.ReferenceNo = "PO-2";
            request.Notes = "Changed notes";
            request.PaymentInstructions = null;
            request.ShippingHandlingCharge = 3m;
            request.SalesInvoiceLines = request.SalesInvoiceLines.Where(l => l.Id == keptId).ToList();
            var kept = request.SalesInvoiceLines.Single();
            (kept.Quantity, kept.Amount, kept.Discount, kept.TaxId, kept.SalesAccountId) = (4m, 25m, 0m, null, null);
            await Post("UpdateSalesInvoice", request);

            WithDb(db =>
            {
                var invoice = db.SalesInvoiceHeaders.Include(i => i.SalesInvoiceLines).Single(i => i.Id == created.Id);
                AssertHeader(request, invoice);
                Assert.Equal(SalesInvoiceStatus.Draft, invoice.Status);

                var keptLine = Assert.Single(invoice.SalesInvoiceLines);
                Assert.Equal(keptId, keptLine.Id);
                AssertLine(kept, keptLine);
                Assert.Equal(keptOrderLineId, keptLine.SalesOrderLineId);
                Assert.Equal("Typed on the invoice", keptLine.Description);
                Assert.False(db.SalesInvoiceLines.Any(l => l.Id == droppedId));
            });
        }

        [Fact]
        public async Task CreateAndUpdate_IgnoreAmountsThatOnlyCreditsAndWriteOffsMaySet()
        {
            var request = await NewInvoice();
            (request.CreditedAmount, request.WrittenOffAmount, request.Version) = (40m, 5m, 99);
            var created = await Post("CreateSalesInvoice", request);
            Assert.Equal(created.Amount, created.BalanceDue);

            (created.CreditedAmount, created.WrittenOffAmount, created.Version) = (60m, 7m, 12);
            var updated = await Post("UpdateSalesInvoice", created);
            Assert.Equal(updated.Amount, updated.BalanceDue);

            WithDb(db =>
            {
                var invoice = db.SalesInvoiceHeaders.Single(i => i.Id == created.Id);
                Assert.Equal((0m, 0m, 0L), (invoice.CreditedAmount, invoice.WrittenOffAmount, invoice.Version));
            });
        }

        private async Task<Dto.Sales.SalesInvoice> FullRequest()
        {
            var request = await NewTaxInvoice();
            var first = request.SalesInvoiceLines.Single();
            WithDb(db => request.PaymentTermId = db.PaymentTerms.OrderBy(t => t.Id).First().Id);
            request.InvoiceDate = DateTime.UtcNow.Date;
            request.DueDate = request.InvoiceDate.AddDays(20);
            request.ReferenceNo = "PO-1";
            request.Notes = "Some notes";
            request.PaymentInstructions = "Pay by transfer";
            request.ShippingHandlingCharge = 7.5m;
            (first.Quantity, first.Amount, first.Discount) = (3m, 40m, 10m);
            first.TaxId = AddSalesTax(12m);
            first.SalesAccountId = AccountId("40100");
            request.SalesInvoiceLines.Add(new Dto.Sales.SalesInvoiceLine
            {
                ItemId = first.ItemId, MeasurementId = first.MeasurementId, Quantity = 1.5m, Amount = 80m
            });
            return request;
        }

        private async Task<Dto.Sales.SalesInvoice> Post(string action, Dto.Sales.SalesInvoice request)
        {
            var response = await Send(HttpMethod.Post, "/api/Sales/" + action, request);
            Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
            return await ReadDto<Dto.Sales.SalesInvoice>(response);
        }

        private static void AssertHeader(Dto.Sales.SalesInvoice sent, SalesInvoiceHeader stored)
        {
            Assert.Equal(sent.CustomerId, stored.CustomerId);
            Assert.Equal(sent.PaymentTermId, stored.PaymentTermId);
            Assert.Equal(sent.InvoiceDate, stored.Date);
            Assert.Equal(sent.DueDate, stored.DueDate);
            Assert.Equal(sent.ReferenceNo, stored.ReferenceNo);
            Assert.Equal(sent.Notes, stored.Notes);
            Assert.Equal(sent.PaymentInstructions, stored.PaymentInstructions);
            Assert.Equal(sent.ShippingHandlingCharge, stored.ShippingHandlingCharge);
        }

        private static void AssertLine(Dto.Sales.SalesInvoiceLine sent, SalesInvoiceLine stored)
        {
            Assert.Equal((sent.ItemId, sent.MeasurementId, sent.TaxId, sent.SalesAccountId),
                (stored.ItemId, stored.MeasurementId, stored.TaxId, stored.SalesAccountId));
            Assert.Equal((sent.Quantity, sent.Amount, sent.Discount), (stored.Quantity, stored.Amount, stored.Discount));
        }

        private static void AssertOrderLine(Dto.Sales.SalesInvoiceLine sent, SalesOrderLine stored)
        {
            Assert.Equal((sent.ItemId, sent.MeasurementId), (stored.ItemId, stored.MeasurementId));
            Assert.Equal((sent.Quantity, sent.Amount, sent.Discount), (stored.Quantity, stored.Amount, stored.Discount));
        }
    }
}
