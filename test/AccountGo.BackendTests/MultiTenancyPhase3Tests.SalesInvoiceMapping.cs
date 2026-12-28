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

        [Fact]
        public async Task Update_AddsANewLine_ToTheInvoiceAndItsSalesOrder()
        {
            var created = await Post("CreateSalesInvoice", await FullRequest());
            var before = Lines(created.Id);

            var request = await GetInvoice(created.Id);
            var first = request.SalesInvoiceLines.First();
            var added = new Dto.Sales.SalesInvoiceLine { ItemId = first.ItemId, MeasurementId = first.MeasurementId, Quantity = 2m, Amount = 15m };
            // First in the request, so nothing can depend on an existing line coming before it.
            request.SalesInvoiceLines.Insert(0, added);
            await Post("UpdateSalesInvoice", request);

            var after = Lines(created.Id);
            Assert.Equal(3, after.Count);
            Assert.Equal(before.Select(l => (l.Id, l.SalesOrderLineId)), after.Take(2).Select(l => (l.Id, l.SalesOrderLineId)));
            AssertLine(added, after[2]);
            AssertOnTheSameOrder(before[0].SalesOrderLineId.Value, after[2].SalesOrderLineId.Value, added);
        }

        [Fact]
        public async Task Update_CanReplaceEveryLine_AndKeepsTheSalesOrder()
        {
            var created = await Post("CreateSalesInvoice", await FullRequest());
            var oldOrderLineId = Lines(created.Id)[0].SalesOrderLineId.Value;

            var request = await GetInvoice(created.Id);
            var first = request.SalesInvoiceLines.First();
            var added = new Dto.Sales.SalesInvoiceLine { ItemId = first.ItemId, MeasurementId = first.MeasurementId, Quantity = 1m, Amount = 60m };
            request.SalesInvoiceLines = new System.Collections.Generic.List<Dto.Sales.SalesInvoiceLine> { added };
            await Post("UpdateSalesInvoice", request);

            var line = Assert.Single(Lines(created.Id));
            AssertLine(added, line);
            AssertOnTheSameOrder(oldOrderLineId, line.SalesOrderLineId.Value, added);
        }

        [Fact]
        public async Task Update_AddsALine_WhenTheInvoiceHasNoSalesOrder()
        {
            var created = await Post("CreateSalesInvoice", await FullRequest());
            WithDb(db =>
            {
                foreach (var line in db.SalesInvoiceLines.Where(l => l.SalesInvoiceHeaderId == created.Id))
                    line.SalesOrderLineId = null;
                db.SaveChanges();
            });

            var request = await GetInvoice(created.Id);
            var first = request.SalesInvoiceLines.First();
            var added = new Dto.Sales.SalesInvoiceLine { ItemId = first.ItemId, MeasurementId = first.MeasurementId, Quantity = 2m, Amount = 15m };
            request.SalesInvoiceLines.Add(added);
            await Post("UpdateSalesInvoice", request);

            var after = Lines(created.Id);
            Assert.Equal(3, after.Count);
            AssertLine(added, after[2]);
        }

        [Theory]
        [InlineData("UpdateSalesInvoice")]
        [InlineData("SaveSalesInvoice")]
        public async Task Edit_RefusesALineFromAnotherInvoice_AndChangesNeither(string action)
        {
            var created = await Post("CreateSalesInvoice", await FullRequest());
            var other = await Post("CreateSalesInvoice", await FullRequest());
            var otherLines = Lines(other.Id);

            var request = await GetInvoice(created.Id);
            request.Status = "Draft";
            request.SalesInvoiceLines.First().Id = otherLines[0].Id;
            request.SalesInvoiceLines.First().Quantity = 99m;
            var response = await Send(HttpMethod.Post, $"/api/Sales/{action}", request);

            Assert.False(response.IsSuccessStatusCode);
            Assert.Contains("Reload the invoice", await response.Content.ReadAsStringAsync());
            Assert.Equal(2, Lines(created.Id).Count);
            Assert.DoesNotContain(Lines(created.Id).Concat(Lines(other.Id)), l => l.Quantity == 99m);
            Assert.Equal(otherLines.Select(l => l.Id), Lines(other.Id).Select(l => l.Id));
        }

        [Fact]
        public async Task Update_RefusesAnInvoiceWithoutLines()
        {
            var created = await Post("CreateSalesInvoice", await FullRequest());
            var request = await GetInvoice(created.Id);
            foreach (var lines in new[] { new System.Collections.Generic.List<Dto.Sales.SalesInvoiceLine>(), null })
            {
                request.SalesInvoiceLines = lines;
                var response = await Send(HttpMethod.Post, "/api/Sales/UpdateSalesInvoice", request);
                Assert.Equal(System.Net.HttpStatusCode.BadRequest, response.StatusCode);
            }
            Assert.Equal(2, Lines(created.Id).Count);
        }

        /// <summary>The endpoint the web app uses: reopen a draft, add lines, and save it again or issue it.</summary>
        [Theory]
        [InlineData("Draft", SalesInvoiceStatus.Draft)]
        [InlineData("Open", SalesInvoiceStatus.Open)]
        public async Task Save_AddsNewLines_ToAnExistingDraft(string saveAs, SalesInvoiceStatus expected)
        {
            var draft = await FullRequest();
            draft.Status = "Draft";
            var created = await Post("SaveSalesInvoice", draft);
            var before = Lines(created.Id);

            var request = await GetInvoice(created.Id);
            request.Status = saveAs;
            var first = request.SalesInvoiceLines.First();
            var added = new[] { 15m, 35m }.Select(price => new Dto.Sales.SalesInvoiceLine
            {
                ItemId = first.ItemId, MeasurementId = first.MeasurementId, Quantity = 2m, Amount = price
            }).ToList();
            foreach (var line in added)
                request.SalesInvoiceLines.Add(line);
            var saved = await Post("SaveSalesInvoice", request);

            Assert.Null(saved.PostingError);
            var after = Lines(created.Id);
            Assert.Equal(before.Select(l => l.Id), after.Take(2).Select(l => l.Id));
            Assert.Equal(added.Select(l => l.Amount), after.Skip(2).Select(l => (decimal?)l.Amount));
            foreach (var (sent, line) in added.Zip(after.Skip(2)))
                AssertOnTheSameOrder(before[0].SalesOrderLineId.Value, line.SalesOrderLineId.Value, sent);
            WithDb(db =>
            {
                var invoice = db.SalesInvoiceHeaders.Single(i => i.Id == created.Id);
                Assert.Equal(expected, invoice.Status);
                Assert.Equal(expected == SalesInvoiceStatus.Open, invoice.GeneralLedgerHeaderId.HasValue);
                Assert.Equal(expected == SalesInvoiceStatus.Open, !string.IsNullOrEmpty(invoice.No));
                Assert.Equal(1, db.SalesOrderHeaders.Count(o => o.SalesOrderLines.Any(l => l.SalesInvoiceLines.Any(i => i.SalesInvoiceHeaderId == created.Id))));
            });
        }

        /// <summary>The first typed-in line of a workspace adds its general item, which saves in the middle of the edit.</summary>
        [Fact]
        public async Task Save_IssuesADraft_WhenATypedLineReplacesEveryLine()
        {
            var draft = await FullRequest();
            draft.Status = "Draft";
            var created = await Post("SaveSalesInvoice", draft);
            var oldOrderLineId = Lines(created.Id)[0].SalesOrderLineId.Value;
            WithDb(db => Assert.False(db.Items.Any(i => i.Description == Api.Service.CatalogDefaults.GeneralItemName)));

            var request = await GetInvoice(created.Id);
            request.Status = "Open";
            request.SalesInvoiceLines = new System.Collections.Generic.List<Dto.Sales.SalesInvoiceLine>
            {
                new() { ItemDescription = "On-site visit", Quantity = 1m, Amount = 80m },
                new() { ItemDescription = "Travel", Quantity = 2m, Amount = 20m }
            };
            await Post("SaveSalesInvoice", request);

            var lines = Lines(created.Id);
            Assert.Equal(new[] { ("On-site visit", 1m, 80m), ("Travel", 2m, 20m) }, lines.Select(l => (l.Description, l.Quantity, l.Amount)));
            WithDb(db =>
            {
                Assert.Equal(SalesInvoiceStatus.Open, db.SalesInvoiceHeaders.Single(i => i.Id == created.Id).Status);
                var orderId = db.SalesOrderLines.Single(l => l.Id == oldOrderLineId).SalesOrderHeaderId;
                foreach (var line in lines)
                    Assert.Equal(orderId, db.SalesOrderLines.Single(l => l.Id == line.SalesOrderLineId).SalesOrderHeaderId);
            });
        }

        /// <summary>Changing the status in the request must not make an issued invoice editable.</summary>
        [Theory]
        [InlineData("Draft")]
        [InlineData("Open")]
        public async Task Save_StillRefusesAnIssuedInvoice(string saveAs)
        {
            var issued = await FullRequest();
            issued.Status = "Open";
            var created = await Post("SaveSalesInvoice", issued);

            var request = await GetInvoice(created.Id);
            request.Status = saveAs;
            request.SalesInvoiceLines.First().Quantity = 99m;
            var response = await Send(HttpMethod.Post, "/api/Sales/SaveSalesInvoice", request);

            Assert.False(response.IsSuccessStatusCode);
            Assert.Contains("Issued invoices can't be edited", await response.Content.ReadAsStringAsync());
            Assert.DoesNotContain(Lines(created.Id), l => l.Quantity == 99m);
        }

        private System.Collections.Generic.List<SalesInvoiceLine> Lines(int invoiceId)
        {
            System.Collections.Generic.List<SalesInvoiceLine> lines = null;
            WithDb(db => lines = db.SalesInvoiceLines.AsNoTracking().Where(l => l.SalesInvoiceHeaderId == invoiceId).OrderBy(l => l.Id).ToList());
            return lines;
        }

        private void AssertOnTheSameOrder(int existingOrderLineId, int newOrderLineId, Dto.Sales.SalesInvoiceLine sent) => WithDb(db =>
        {
            Assert.NotEqual(existingOrderLineId, newOrderLineId);
            var orderLine = db.SalesOrderLines.Single(l => l.Id == newOrderLineId);
            Assert.Equal(db.SalesOrderLines.Single(l => l.Id == existingOrderLineId).SalesOrderHeaderId, orderLine.SalesOrderHeaderId);
            AssertOrderLine(sent, orderLine);
        });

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
