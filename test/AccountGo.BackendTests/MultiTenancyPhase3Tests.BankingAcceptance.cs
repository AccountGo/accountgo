#nullable disable
using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using Api.Data;
using Core.Domain;
using Core.Domain.Financials;
using Core.Domain.Sales;
using Core.Tenancy;
using Dto.Banking;
using Dto.Financial;
using Dto.Sales;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Xunit;
using Xunit.Abstractions;

namespace AccountGo.BackendTests
{
    public sealed class MultiTenancyPhase3BankingAcceptanceTests : MultiTenancyPhase3TestBase
    {
        public MultiTenancyPhase3BankingAcceptanceTests(ITestOutputHelper output) : base(output) { }

        protected override DateTime BooksStart => BooksStartCovering(daysAgo: 2);

        [Fact]
        public async Task Acceptance_200LineDayFirstCsv_ImportsAllRowsWithCorrectDates_AndRefusesReimportAsAlreadyImported()
        {
            var bank = await CreateBankOk(new CreateBankAccountRequest { Name = "DayFirstBank", Type = 1 });

            // Generate 200 lines where day is between 13 and 28 so day-first (dd/MM/yyyy) is unambiguous
            var sb = new StringBuilder();
            sb.AppendLine("Date,Payee,Amount,Memo,Reference");
            for (int i = 1; i <= 200; i++)
            {
                int day = 13 + (i % 15); // 13..27
                decimal amount = (i % 2 == 0) ? (100m + i) : -(50m + i);
                sb.AppendLine($"{day:D2}/05/2026,Vendor Or Client {i},{amount:F2},Memo {i},REF-{i:D5}");
            }

            var request = new BankStatementImportRequest
            {
                Source = (int)BankStatementSources.Csv,
                FileName = "transactions-dayfirst.csv",
                Content = sb.ToString(),
                ColumnMap = new BankStatementColumnMap { DateColumn = 0, PayeeColumn = 1, AmountColumn = 2, MemoColumn = 3, ReferenceColumn = 4, DateFormat = "dd/MM/yyyy" }
            };

            // 1. First import: all 200 lines imported
            var bankPub = PubId<Core.Domain.Financials.Bank>(bank.Id);
            var res1 = await Send(HttpMethod.Post, $"/api/Banking/Accounts/{bankPub}/StatementImports", request);
            Assert.True(res1.IsSuccessStatusCode, await res1.Content.ReadAsStringAsync());
            var commit1 = await ReadDto<BankStatementCommitResultDto>(res1);
            Assert.NotNull(commit1);
            Assert.Equal(200, commit1.Imported);
            Assert.Equal(0, commit1.Errors);
            Assert.Equal(0, commit1.Duplicates);

            // Verify lines in database have correct parsed date (Month 5, May 2026)
            var linesRes = await Send(HttpMethod.Get, $"/api/Banking/Accounts/{bankPub}/StatementLines?pageSize=200");
            Assert.True(linesRes.IsSuccessStatusCode, await linesRes.Content.ReadAsStringAsync());
            var linesList = await ReadDto<BankStatementLineListDto>(linesRes);
            Assert.NotNull(linesList);
            Assert.Equal(200, linesList.Lines.Count);
            Assert.All(linesList.Lines, line =>
            {
                Assert.Equal(2026, line.PostedDate.Year);
                Assert.Equal(5, line.PostedDate.Month);
                Assert.True(line.PostedDate.Day >= 13 && line.PostedDate.Day <= 27);
            });

            // 2. Re-import identical file: detects all 200 rows as duplicates
            var res2 = await Send(HttpMethod.Post, $"/api/Banking/Accounts/{bankPub}/StatementImports", request);
            if (res2.IsSuccessStatusCode)
            {
                var commit2 = await ReadDto<BankStatementCommitResultDto>(res2);
                Assert.NotNull(commit2);
                Assert.Equal(0, commit2.Imported);
                Assert.Equal(200, commit2.Duplicates);
            }
            else
            {
                Assert.Equal(HttpStatusCode.BadRequest, res2.StatusCode);
                var err = await res2.Content.ReadAsStringAsync();
                Assert.Contains("already imported", err, StringComparison.OrdinalIgnoreCase);
            }
        }

        [Fact]
        public async Task Acceptance_ProWithFinancialsOff_RecordsPaidExpense_AndVoidUnmatchesStatementLine()
        {
            var bank = await CreateBankOk(new CreateBankAccountRequest { Name = "Pro Freelancer Bank", Type = 1 });
            var lineId = AddStatementPayment(bank.Id, -75.00m, "Hosting Provider", DateTime.UtcNow.Date);

            // Simulate an invoicing plan that includes statement import, with the Financials module turned off
            WithDb(db =>
            {
                var c = db.Companies.Single(c => c.Id == _companyId);
                c.DisabledModulesJson = "[\"financials\"]";
                db.SaveChanges();
            });

            // 1. Can retrieve statement expense categories without Financials module
            var catRes = await Send(HttpMethod.Get, "/api/Banking/StatementExpenseCategories");
            Assert.True(catRes.IsSuccessStatusCode, await catRes.Content.ReadAsStringAsync());
            var categories = await ReadDto<StatementExpenseCategoriesDto>(catRes);
            Assert.NotNull(categories);
            var category = categories.Curated.Concat(categories.More).First();

            // 2. Record expense from statement line creates paid bill
            var recRes = await Send(HttpMethod.Post, $"/api/Banking/StatementLines/{PubId<BankStatementLine>(lineId)}/RecordExpense",
                new RecordExpenseFromStatementLineRequest
                {
                    NewVendor = new QuickVendorFromStatementRequest { Name = "Hosting Provider" },
                    ExpenseAccountId = category.AccountId
                });
            Assert.True(recRes.IsSuccessStatusCode, await recRes.Content.ReadAsStringAsync());

            int paymentId = 0;
            WithDb(db =>
            {
                var line = db.BankStatementLines.Single(l => l.Id == lineId);
                Assert.NotNull(line.MatchedGeneralLedgerLineId);


                var bill = db.PurchaseInvoiceHeaders.Include(b => b.PurchaseInvoiceLines).Single(b => b.Vendor.Party.Name == "Hosting Provider");
                Assert.Equal(75.00m, bill.Total());
                paymentId = db.VendorPayments.Single(p => p.PurchaseInvoiceHeaderId == bill.Id).Id;
            });

            // 3. Voiding the payment returns the statement line to Unmatched.
            var voidRes = await Send(HttpMethod.Post, "/api/Purchasing/VoidPayment", new Dto.Purchasing.VoidPaymentDto
            { Id = paymentId, Date = DateTime.UtcNow, Reason = "Payment returned" });
            Assert.True(voidRes.IsSuccessStatusCode, await voidRes.Content.ReadAsStringAsync());

            WithDb(db =>
            {
                var line = db.BankStatementLines.Single(l => l.Id == lineId);
                Assert.Null(line.MatchedGeneralLedgerLineId);
            });
        }

        [Fact]
        public async Task Acceptance_InvoiceMatching_AutoMatchesWithinThreeDays()
        {
            var bank = await CreateBankOk(new CreateBankAccountRequest { Name = "Matching Bank", Type = 1 });
            var invoiceDate = DateTime.UtcNow.Date.AddDays(-2);
            var invoice = await NewInvoice();
            invoice.Status = "Open";
            invoice.InvoiceDate = invoiceDate;
            invoice.SalesInvoiceLines.Single().Amount = 320m;
            var saved = await Send(HttpMethod.Post, "/api/Sales/SaveSalesInvoice", invoice);
            Assert.True(saved.IsSuccessStatusCode, await saved.Content.ReadAsStringAsync());
            var invoiceId = IntId<SalesInvoiceHeader>((await Json(saved)).GetProperty("id").GetString());
            var receiptRes = await Send(HttpMethod.Post, "/api/Sales/RecordPayment", new RecordInvoicePaymentDto
            {
                InvoiceId = invoiceId, BankAccountId = bank.Id, PaymentDate = invoiceDate, Amount = 320m
            });
            Assert.True(receiptRes.IsSuccessStatusCode, await receiptRes.Content.ReadAsStringAsync());

            // The statement date is two days after the receipt, within the match window.
            var csv = $"Date,Payee,Amount,Memo\n{DateTime.UtcNow.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture)},Match Client Inc,320.00,INV-{invoiceId} Payment\n";
            var importRes = await Send(HttpMethod.Post, $"/api/Banking/Accounts/{PubId<Core.Domain.Financials.Bank>(bank.Id)}/StatementImports",
                new BankStatementImportRequest
                {
                    Source = (int)BankStatementSources.Csv,
                    FileName = "deposit.csv",
                    Content = csv,
                    ColumnMap = new BankStatementColumnMap { DateColumn = 0, PayeeColumn = 1, AmountColumn = 2, MemoColumn = 3, DateFormat = "yyyy-MM-dd" }
                });
            Assert.True(importRes.IsSuccessStatusCode, await importRes.Content.ReadAsStringAsync());
            var commit = await ReadDto<BankStatementCommitResultDto>(importRes);
            Assert.NotNull(commit);
            Assert.Equal(1, commit.Imported);
            Assert.Equal(1, commit.AutoMatched);

            WithDb(db =>
            {
                var stmtLine = db.BankStatementLines.Single(l => l.BankId == bank.Id && l.Amount == 320m);
                Assert.NotNull(stmtLine.MatchedGeneralLedgerLineId);
            });
        }

        [Fact]
        public async Task Acceptance_Exclusion_LeavesTrialBalanceIdentical()
        {
            var bank = await CreateBankOk(new CreateBankAccountRequest { Name = "Exclusion Bank", Type = 1 });
            var lineId = AddStatementPayment(bank.Id, -250.00m, "Personal Withdrawal", DateTime.UtcNow.Date);

            // Get trial balance before exclusion
            var tbRes1 = await Send(HttpMethod.Get, "/api/Financials/trialbalance");
            Assert.True(tbRes1.IsSuccessStatusCode, await tbRes1.Content.ReadAsStringAsync());
            var tbBefore = await tbRes1.Content.ReadAsStringAsync();

            // Exclude statement line as Personal
            var exRes = await Send(HttpMethod.Post, $"/api/Banking/StatementLines/{PubId<BankStatementLine>(lineId)}/Exclude",
                new ExcludeBankStatementLineRequest
                {
                    Reason = (int)BankStatementExclusionReasons.Personal
                });
            Assert.True(exRes.IsSuccessStatusCode, await exRes.Content.ReadAsStringAsync());

            // Get trial balance after exclusion
            var tbRes2 = await Send(HttpMethod.Get, "/api/Financials/trialbalance");
            Assert.True(tbRes2.IsSuccessStatusCode, await tbRes2.Content.ReadAsStringAsync());
            var tbAfter = await tbRes2.Content.ReadAsStringAsync();

            // Trial balance is completely identical (no GL lines were created)
            Assert.Equal(tbBefore, tbAfter);

            WithDb(db =>
            {
                var line = db.BankStatementLines.Single(l => l.Id == lineId);
                Assert.NotNull(line.ExcludedAt);
                Assert.Equal(BankStatementExclusionReasons.Personal, line.ExclusionReason);
            });
        }

        [Fact]
        public async Task Acceptance_CrossTenantReference_ReturnsDenied()
        {
            // Bank and statement line in Company 1
            var bank = await CreateBankOk(new CreateBankAccountRequest { Name = "Tenant 1 Bank", Type = 1 });
            var lineId = AddStatementPayment(bank.Id, -99.00m, "Cross Tenant Vendor", DateTime.UtcNow.Date);

            // Create Company 2 using other user
            var c2Res = await Send(HttpMethod.Post, "/api/organizations",
                new { name = "Tenant Two Co", slug = "tenant-two-co" },
                token: _otherToken, scoped: false);
            Assert.Equal(HttpStatusCode.Created, c2Res.StatusCode);
            var c2Json = await Json(c2Res);
            int company2Id = AccountGo.BackendTests.PublicIds.PublicIdTestHelper.ResolveCompanyId(_factory.Services, c2Json.GetProperty("id").GetString());

            // Find an account belonging strictly to Company 2
            string company2AccountPub = null;
            using (var scope = _factory.Services.CreateScope())
            {
                var db = scope.ServiceProvider.GetRequiredService<ApiDbContext>();
                using (scope.ServiceProvider.GetRequiredService<ITenantContext>().Impersonate(company2Id, "tenant-two-co", CompanyMemberRole.Owner))
                {
                    var foreign = new Core.Domain.Financials.Account { CompanyId = company2Id, AccountClassId = (int)AccountClasses.Expense, AccountCode = "59998", AccountName = "Foreign expense", DrOrCrSide = DrOrCrSide.Dr };
                    db.Accounts.Add(foreign);
                    db.SaveChanges();
                    company2AccountPub = foreign.PublicId;
                }
            }

            // Tenant 1 attempts to record expense using Tenant 2's account
            var recRes = await Send(HttpMethod.Post, $"/api/Banking/StatementLines/{PubId<BankStatementLine>(lineId)}/RecordExpense",
                new
                {
                    newVendor = new { name = "Cross Tenant Vendor" },
                    expenseAccountId = company2AccountPub
                });

            // Must reject cross-tenant reference (boundary returns 404 unknown_id)
            Assert.Equal(HttpStatusCode.NotFound, recRes.StatusCode);
            var errJson = await recRes.Content.ReadAsStringAsync();
            Assert.Contains("unknown_id", errJson);
        }

        [Fact]
        public async Task Acceptance_TraditionalAccounting_RegressionFlow_RecordsOtherIncomeWithTaxAndPosts()
        {
            var bank = await CreateBankOk(new CreateBankAccountRequest { Name = "Accounting Bank", Type = 1 });
            var lineId = AddStatementPayment(bank.Id, 120.00m, "Direct Client Deposit", DateTime.UtcNow.Date);

            // Get income categories
            var catRes = await Send(HttpMethod.Get, "/api/Banking/StatementIncomeCategories");
            Assert.True(catRes.IsSuccessStatusCode, await catRes.Content.ReadAsStringAsync());
            var categories = await ReadDto<StatementIncomeCategoriesDto>(catRes);
            Assert.NotNull(categories);
            var category = categories.Curated.Concat(categories.More).First();

            var taxId = AddSalesTax(12m);

            // Record other income with tax
            var recRes = await Send(HttpMethod.Post, $"/api/Banking/StatementLines/{PubId<BankStatementLine>(lineId)}/RecordOtherIncome",
                new RecordOtherIncomeFromStatementLineRequest
                {
                    IncomeAccountId = category.AccountId,
                    TaxId = taxId,
                    Description = "Client consulting fee",
                    Memo = "Direct statement income"
                });
            Assert.True(recRes.IsSuccessStatusCode, await recRes.Content.ReadAsStringAsync());

            WithDb(db =>
            {
                var line = db.BankStatementLines.Single(l => l.Id == lineId);
                Assert.NotNull(line.MatchedGeneralLedgerLineId);

                // Sales invoice was issued, approved, and paid
                var inv = db.SalesInvoiceHeaders.Include(i => i.SalesInvoiceLines)
                    .Single(i => i.GeneralLedgerHeaderId != null && i.CustomerAllocations.Any());
                Assert.Equal(120.00m, inv.GrandTotal());
                Assert.True(inv.SalesInvoiceLines.First().TaxAmount > 0m);
            });

            // Financial reports generate cleanly
            var tbRes = await Send(HttpMethod.Get, "/api/Financials/trialbalance");
            Assert.True(tbRes.IsSuccessStatusCode, await tbRes.Content.ReadAsStringAsync());

            var bsRes = await Send(HttpMethod.Get, "/api/Financials/balancesheet");
            Assert.True(bsRes.IsSuccessStatusCode, await bsRes.Content.ReadAsStringAsync());
        }
    }
}
