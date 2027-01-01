// Copyright (c) 2015-2026 Marvin Perez and AccountGo contributors.
// SPDX-License-Identifier: AGPL-3.0-only

#nullable enable
using System;
using System.Globalization;
using System.Linq;
using Core.Authorization;
using Core.Data;
using Core.Domain;
using Core.Domain.Financials;
using Core.Domain.Items;
using Core.Domain.Purchases;
using Core.Domain.Sales;
using Core.Domain.Security;
using Core.Domain.TaxSystem;
using Core.Entitlements;
using Core.Tenancy;
using Moq;
using Services.Financial;
using Services.Inventory;
using Services.TaxSystem;
using Xunit;

namespace AccountGo.BackendTests.Financial;

/// <summary>Phase 2b-1 of #455: year-end close service (in-memory harness).</summary>
public class YearEndCloseTests
{
    private static DateTime D(int year, int month, int day) =>
        new(year, month, day, 0, 0, 0, DateTimeKind.Utc);

    private static DateTime EndOfDay(DateTime date) =>
        date.Date.AddDays(1).AddTicks(-1);

    private static decimal NetDr(TrialBalance row) => row.Debit - row.Credit;

    /// <summary>Memory repos do not cascade GL line inserts (unlike EF SaveChanges).</summary>
    private sealed class GlHeaderRepoWithLines : IRepository<GeneralLedgerHeader>
    {
        private readonly Banking.BankingMemoryRepo<GeneralLedgerHeader> _inner = new();
        private readonly Banking.BankingMemoryRepo<GeneralLedgerLine> _lines;
        private readonly Banking.BankingMemoryRepo<Account> _accounts;

        public GlHeaderRepoWithLines(
            Banking.BankingMemoryRepo<GeneralLedgerLine> lines,
            Banking.BankingMemoryRepo<Account> accounts)
        {
            _lines = lines;
            _accounts = accounts;
        }

        public IQueryable<GeneralLedgerHeader> Table => _inner.Table;

        public GeneralLedgerHeader GetById(object id) => _inner.GetById(id);

        public void Insert(GeneralLedgerHeader entity)
        {
            _inner.Insert(entity);
            foreach (var line in entity.GeneralLedgerLines)
            {
                line.GeneralLedgerHeaderId = entity.Id;
                line.GeneralLedgerHeader = entity;
                line.Account ??= _accounts.Table.First(a => a.Id == line.AccountId);
                if (!_lines.Table.Contains(line))
                    _lines.Insert(line);
            }
        }

        public System.Threading.Tasks.Task InsertAsync(GeneralLedgerHeader entity)
        {
            Insert(entity);
            return System.Threading.Tasks.Task.CompletedTask;
        }

        public void Update(GeneralLedgerHeader entity) => _inner.Update(entity);

        public System.Threading.Tasks.Task UpdateAsync(GeneralLedgerHeader entity) => _inner.UpdateAsync(entity);

        public void Delete(GeneralLedgerHeader entity) => _inner.Delete(entity);

        public System.Threading.Tasks.Task DeleteAsync(GeneralLedgerHeader entity) => _inner.DeleteAsync(entity);

        public IQueryable<GeneralLedgerHeader> GetAllIncluding(params System.Linq.Expressions.Expression<Func<GeneralLedgerHeader, object?>>[] includeProperties) =>
            _inner.GetAllIncluding(includeProperties);
    }

    /// <summary>Memory repos do not cascade journal posting into GL tables (unlike EF SaveChanges).</summary>
    private sealed class JournalRepoWithGlPersist : IRepository<JournalEntryHeader>
    {
        private readonly Banking.BankingMemoryRepo<JournalEntryHeader> _inner = new();
        private readonly GlHeaderRepoWithLines _headers;
        private readonly Banking.BankingMemoryRepo<GeneralLedgerLine> _lines;
        private readonly Banking.BankingMemoryRepo<Account> _accounts;

        public JournalRepoWithGlPersist(
            GlHeaderRepoWithLines headers,
            Banking.BankingMemoryRepo<GeneralLedgerLine> lines,
            Banking.BankingMemoryRepo<Account> accounts)
        {
            _headers = headers;
            _lines = lines;
            _accounts = accounts;
        }

        public IQueryable<JournalEntryHeader> Table => _inner.Table;

        public JournalEntryHeader GetById(object id) => _inner.GetById(id);

        public void Insert(JournalEntryHeader entity) => _inner.Insert(entity);

        public System.Threading.Tasks.Task InsertAsync(JournalEntryHeader entity) => _inner.InsertAsync(entity);

        public void Update(JournalEntryHeader entity)
        {
            if (entity.GeneralLedgerHeader != null && !entity.GeneralLedgerHeaderId.HasValue)
            {
                var gl = entity.GeneralLedgerHeader;
                if (gl.Id == 0)
                    _headers.Insert(gl);
                entity.GeneralLedgerHeaderId = gl.Id;
                gl.CompanyId = entity.CompanyId;
                foreach (var line in gl.GeneralLedgerLines)
                {
                    line.CompanyId = entity.CompanyId;
                    line.GeneralLedgerHeaderId = gl.Id;
                    line.GeneralLedgerHeader = gl;
                    line.Account ??= _accounts.Table.First(a => a.Id == line.AccountId);
                    if (!_lines.Table.Contains(line))
                        _lines.Insert(line);
                }
            }

            _inner.Update(entity);
        }

        public System.Threading.Tasks.Task UpdateAsync(JournalEntryHeader entity)
        {
            Update(entity);
            return System.Threading.Tasks.Task.CompletedTask;
        }

        public void Delete(JournalEntryHeader entity) => _inner.Delete(entity);

        public System.Threading.Tasks.Task DeleteAsync(JournalEntryHeader entity) => _inner.DeleteAsync(entity);

        public IQueryable<JournalEntryHeader> GetAllIncluding(params System.Linq.Expressions.Expression<Func<JournalEntryHeader, object?>>[] includeProperties) =>
            _inner.GetAllIncluding(includeProperties);
    }

    private sealed class Harness : IDisposable
    {
        public Banking.BankingMemoryRepo<CompanySetting> Settings { get; } = new();
        public Banking.BankingMemoryRepo<FinancialYear> FiscalYears { get; } = new();
        public Banking.BankingMemoryRepo<Account> Accounts { get; } = new();
        public GlHeaderRepoWithLines GlHeaders { get; }
        public Banking.BankingMemoryRepo<GeneralLedgerLine> GlLines { get; } = new();
        public Banking.BankingMemoryRepo<GeneralLedgerSetting> GlSettings { get; } = new();
        public JournalRepoWithGlPersist Journals { get; }
        public Banking.BankingMemoryRepo<JournalEntryLine> JournalLines { get; } = new();
        public Banking.BankingMemoryRepo<SalesInvoiceHeader> SalesInvoices { get; } = new();
        public Banking.BankingMemoryRepo<PurchaseInvoiceHeader> PurchaseInvoices { get; } = new();
        public Banking.BankingMemoryRepo<Bank> Banks { get; } = new();
        public Banking.BankingMemoryRepo<BankReconciliation> Reconciliations { get; } = new();
        public Banking.BankingMemoryRepo<BankStatementLine> StatementLines { get; } = new();
        public Banking.BankingMemoryRepo<BooksLockChange> LockChanges { get; } = new();
        public Banking.BankingMemoryRepo<Partner> Partners { get; } = new();
        public Banking.BankingMemoryRepo<PartnerShare> PartnerShares { get; } = new();

        public Mock<IEntitlementService> Entitlements { get; } = new();
        public Mock<ITenantContext> Tenant { get; } = new();
        public BooksLockGuard Guard { get; }
        public FinancialService Financial { get; }
        public YearEndCloseService YearEnd { get; }

        public int CashId { get; }
        public int OwnerCapitalId { get; }
        public int RetainedId { get; }
        public int DrawingsId { get; }
        public int DividendsId { get; }
        public int RevenueId { get; }
        public int ExpenseId { get; }
        public int ObeId { get; }
        public int PriorPeriodAdjustmentId { get; } = 38;

        public DateTime Fy2025Start { get; } = D(2025, 1, 1);
        public DateTime Fy2025End { get; } = EndOfDay(D(2025, 12, 31));
        public const string Fy2025Code = "FY2025";

        public Harness(
            EntityType entityType = EntityType.SoleProprietor,
            DateTime? booksLockedThrough = null,
            DateTime? booksStartDate = null,
            bool periodCloseOnly = false,
            bool allowUnapprovedIndividualMapping = false)
        {
            var permanentCode = entityType == EntityType.Corporation ? "30300" : "30100";
            var booksStart = booksStartDate ?? D(2025, 1, 1);
            GlHeaders = new GlHeaderRepoWithLines(GlLines, Accounts);
            Journals = new JournalRepoWithGlPersist(GlHeaders, GlLines, Accounts);

            Settings.Insert(new CompanySetting
            {
                CompanyId = 1,
                BooksStartDate = booksStart,
                BooksLockedThrough = booksLockedThrough,
                FiscalYearPattern = FiscalYearPattern.Calendar,
                Currency = "USD",
                EntityType = entityType
            });

            FiscalYears.Insert(new FinancialYear
            {
                CompanyId = 1,
                FiscalYearCode = Fy2025Code,
                FiscalYearName = Fy2025Code,
                StartDate = Fy2025Start,
                EndDate = Fy2025End,
                IsActive = true
            });
            FiscalYears.Insert(new FinancialYear
            {
                CompanyId = 1,
                FiscalYearCode = "FY2026",
                FiscalYearName = "FY2026",
                StartDate = D(2026, 1, 1),
                EndDate = EndOfDay(D(2026, 12, 31)),
                IsActive = true
            });

            CashId = 10;
            OwnerCapitalId = 20;
            RetainedId = 30;
            DrawingsId = 35;
            DividendsId = 36;
            ObeId = 37;
            RevenueId = 40;
            ExpenseId = 50;

            Accounts.Insert(new Account { Id = CashId, CompanyId = 1, AccountCode = "10111", AccountName = "Cash", AccountClassId = 1, DrOrCrSide = DrOrCrSide.Dr });
            Accounts.Insert(new Account
            {
                Id = OwnerCapitalId,
                CompanyId = 1,
                AccountCode = "30100",
                AccountName = entityType == EntityType.Individual ? "Accumulated net worth" : "Owner's Capital",
                AccountClassId = 3,
                DrOrCrSide = DrOrCrSide.Cr
            });
            Accounts.Insert(new Account { Id = RetainedId, CompanyId = 1, AccountCode = "30300", AccountName = "Retained Earnings", AccountClassId = 3, DrOrCrSide = DrOrCrSide.Cr });
            Accounts.Insert(new Account { Id = DrawingsId, CompanyId = 1, AccountCode = "30800", AccountName = "Owner's Drawings", AccountClassId = 3, DrOrCrSide = DrOrCrSide.Dr });
            Accounts.Insert(new Account { Id = DividendsId, CompanyId = 1, AccountCode = "30810", AccountName = "Dividends Declared", AccountClassId = 3, DrOrCrSide = DrOrCrSide.Dr });
            Accounts.Insert(new Account { Id = ObeId, CompanyId = 1, AccountCode = "30700", AccountName = "Opening Balance Equity", AccountClassId = 3, DrOrCrSide = DrOrCrSide.Cr });
            Accounts.Insert(new Account { Id = PriorPeriodAdjustmentId, CompanyId = 1, AccountCode = "30820", AccountName = "Prior period adjustments", AccountClassId = 3, DrOrCrSide = DrOrCrSide.Cr });
            Accounts.Insert(new Account
            {
                Id = RevenueId,
                CompanyId = 1,
                AccountCode = "40100",
                AccountName = entityType == EntityType.Individual ? "Salary" : "Sales",
                AccountClassId = 4,
                DrOrCrSide = DrOrCrSide.Cr
            });
            Accounts.Insert(new Account
            {
                Id = ExpenseId,
                CompanyId = 1,
                AccountCode = "50100",
                AccountName = entityType == EntityType.Individual ? "Groceries" : "Expense",
                AccountClassId = 5,
                DrOrCrSide = DrOrCrSide.Dr
            });

            var permanentId = permanentCode == "30300" ? RetainedId : OwnerCapitalId;
            GlSettings.Insert(new GeneralLedgerSetting { CompanyId = 1, PermanentAccountId = permanentId });

            Tenant.Setup(t => t.IsResolved).Returns(true);
            Tenant.Setup(t => t.CompanyId).Returns(1);
            Tenant.Setup(t => t.RequireCompanyId()).Returns(1);
            Tenant.Setup(t => t.Role).Returns(CompanyMemberRole.Member);
            Tenant.Setup(t => t.UserId).Returns("period-closer");
            Tenant.Setup(t => t.Permissions).Returns(new HashSet<string> { SystemPermissions.FinancialsPeriodsClose });
            Entitlements.Setup(e => e.Evaluate(It.IsAny<int>(), It.IsAny<EntitlementAction>()))
                .Returns(new EntitlementDecision(true, null, null));

            Guard = new BooksLockGuard(Settings, Entitlements.Object, Tenant.Object);
            // This harness tests accounting behavior; relational tests prove transaction locking.
            var policyTransaction = new Mock<IWorkspacePolicyTransaction>();
            policyTransaction.Setup(p => p.Execute(It.IsAny<int>(), It.IsAny<Action<WorkspacePolicyGuard>>()))
                .Callback<int, Action<WorkspacePolicyGuard>>((companyId, action) =>
                    action(new WorkspacePolicyGuard(companyId, new WorkspaceOperatingSettings { CompanyId = companyId })));
            Financial = new FinancialService(
                Mock.Of<IInventoryService>(),
                Mock.Of<ITaxService>(),
                GlHeaders,
                GlLines,
                Accounts,
                Mock.Of<IRepository<AccountClass>>(),
                Mock.Of<IRepository<Tax>>(),
                Journals,
                JournalLines,
                FiscalYears,
                Mock.Of<IRepository<TaxGroup>>(),
                Mock.Of<IRepository<ItemTaxGroup>>(),
                Mock.Of<IRepository<PaymentTerm>>(),
                Mock.Of<IRepository<Bank>>(),
                Mock.Of<IRepository<Item>>(),
                GlSettings,
                Settings,
                booksLockGuard: Guard,
                policyTransaction: policyTransaction.Object,
                auth: periodCloseOnly
                    ? new Api.Authorization.AccessAuthorizationService(Tenant.Object, Entitlements.Object)
                    : Mock.Of<IAccessAuthorizationService>(a => a.Authorize(It.IsAny<string>(), It.IsAny<AccessResourceContext>(), It.IsAny<AccessActorContext>()) == AccessDecision.Allow("test", "test", "test")));

            YearEnd = new YearEndCloseService(
                Financial,
                Guard,
                Tenant.Object,
                FiscalYears,
                Settings,
                Accounts,
                GlSettings,
                GlLines,
                Journals,
                SalesInvoices,
                PurchaseInvoices,
                Banks,
                Reconciliations,
                StatementLines,
                LockChanges,
                allowUnapprovedIndividualMapping,
                Partners,
                PartnerShares,
                time: new FixedClock(D(2026, 12, 1)));
        }

        /// <summary>FY2025 has ended and FY2026 has not, whatever today is.</summary>
        private sealed class FixedClock(DateTime now) : TimeProvider
        {
            public override DateTimeOffset GetUtcNow() => new(DateTime.SpecifyKind(now, DateTimeKind.Utc));
        }

        public void Dispose() { }

        public void Post(DateTime date, int debitAccountId, int creditAccountId, decimal amount)
        {
            var header = new GeneralLedgerHeader
            {
                Id = GlHeaders.Table.Count() + 1,
                CompanyId = 1,
                Date = date,
                DocumentType = DocumentTypes.JournalEntry,
                Description = "test"
            };
            var debit = new GeneralLedgerLine
            {
                Id = GlLines.Table.Count() + 1,
                CompanyId = 1,
                AccountId = debitAccountId,
                Account = Accounts.Table.Single(a => a.Id == debitAccountId),
                DrCr = DrOrCrSide.Dr,
                Amount = amount,
                GeneralLedgerHeaderId = header.Id,
                GeneralLedgerHeader = header
            };
            var credit = new GeneralLedgerLine
            {
                Id = GlLines.Table.Count() + 2,
                CompanyId = 1,
                AccountId = creditAccountId,
                Account = Accounts.Table.Single(a => a.Id == creditAccountId),
                DrCr = DrOrCrSide.Cr,
                Amount = amount,
                GeneralLedgerHeaderId = header.Id,
                GeneralLedgerHeader = header
            };
            header.GeneralLedgerLines.Add(debit);
            header.GeneralLedgerLines.Add(credit);
            GlHeaders.Insert(header);
        }

        public Partner AddPartner(string name, decimal? percent = null)
        {
            var ordinal = Partners.Table.Count() + 1;
            var capitalId = 100 + ordinal;
            var drawingsId = 200 + ordinal;
            Accounts.Insert(new Account { Id = capitalId, CompanyId = 1, AccountCode = "301" + ordinal.ToString("00", CultureInfo.InvariantCulture), AccountName = "Capital – " + name, AccountClassId = 3, DrOrCrSide = DrOrCrSide.Cr });
            Accounts.Insert(new Account { Id = drawingsId, CompanyId = 1, AccountCode = "308" + (50 + ordinal).ToString("00", CultureInfo.InvariantCulture), AccountName = "Drawings – " + name, AccountClassId = 3, DrOrCrSide = DrOrCrSide.Dr, IsContraAccount = true });
            var partner = new Partner { CompanyId = 1, Name = name, CapitalAccountId = capitalId, DrawingsAccountId = drawingsId, CreatedAt = D(2025, 1, 1), CreatedBy = "test", RowVersion = new byte[] { 1 } };
            Partners.Insert(partner);
            if (percent.HasValue)
                PartnerShares.Insert(new PartnerShare { CompanyId = 1, FinancialYearId = FiscalYears.Table.Single(y => y.FiscalYearCode == Fy2025Code).Id, PartnerId = partner.Id, Percent = percent.Value });
            return partner;
        }

        public void AddActiveBankWithoutReconciliation()
        {
            Banks.Insert(new Bank
            {
                CompanyId = 1,
                Name = "Unreconciled",
                Type = BankTypes.CheckingAccount,
                AccountId = CashId,
                IsActive = true
            });
        }

        /// <summary>Balance sheet totals: assets, liabilities and equity (including computed earnings lines).</summary>
        public (decimal Assets, decimal Liabilities, decimal Equity) BalanceSheetTotals(DateTime asOf)
        {
            var rows = Financial.BalanceSheet(null, asOf).ToList();
            return (
                rows.Where(r => r.AccountClassId == 1).Sum(r => r.Amount),
                rows.Where(r => r.AccountClassId == 2).Sum(r => r.Amount),
                rows.Where(r => r.AccountClassId == 3).Sum(r => r.Amount));
        }

        public decimal CapitalBalance(int accountId) =>
            Financial.TrialBalance(Fy2025Start, Fy2025End)
                .Where(r => r.AccountId == accountId)
                .Select(NetDr)
                .FirstOrDefault();
    }

    [Fact]
    public void Close_SoleProprietor_PreservesIncomeStatement_AndLocksBooks()
    {
        using var harness = new Harness();
        harness.Post(D(2025, 6, 15), harness.CashId, harness.RevenueId, 1000m);
        harness.Post(D(2025, 7, 1), harness.ExpenseId, harness.CashId, 400m);
        harness.Post(D(2025, 8, 1), harness.DrawingsId, harness.CashId, 150m);

        var incomeBefore = harness.Financial.IncomeStatement(harness.Fy2025Start, harness.Fy2025End).ToList();
        var capitalBefore = harness.CapitalBalance(harness.OwnerCapitalId);

        var preview = harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "tester");

        Assert.Equal(FiscalYearCloseStatus.Closed, preview.Status);
        var incomeAfter = harness.Financial.IncomeStatement(harness.Fy2025Start, harness.Fy2025End).ToList();
        Assert.Equal(incomeBefore.Single(i => i.AccountCode == "40100").Amount,
            incomeAfter.Single(i => i.AccountCode == "40100").Amount);
        Assert.Equal(incomeBefore.Single(i => i.AccountCode == "50100").Amount,
            incomeAfter.Single(i => i.AccountCode == "50100").Amount);

        var tb = harness.Financial.TrialBalance(harness.Fy2025Start, harness.Fy2025End);
        Assert.InRange(Math.Abs(NetDr(tb.Single(r => r.AccountCode == "40100"))), 0m, 0.005m);
        Assert.InRange(Math.Abs(NetDr(tb.Single(r => r.AccountCode == "50100"))), 0m, 0.005m);
        Assert.InRange(Math.Abs(NetDr(tb.Single(r => r.AccountCode == "30800"))), 0m, 0.005m);

        var capitalAfter = harness.CapitalBalance(harness.OwnerCapitalId);
        Assert.Equal(450m, -(capitalAfter - capitalBefore));

        var setting = harness.Settings.Table.Single();
        Assert.Equal(D(2025, 12, 31), setting.BooksLockedThrough!.Value.Date);
        var change = Assert.Single(harness.LockChanges.Table);
        Assert.Equal("Closed " + Harness.Fy2025Code, change.Reason);
        Assert.Equal(D(2025, 12, 31), change.NewLockedThrough!.Value.Date);
    }

    [Fact]
    public void Close_Corporation_ZerosDividendsAndPostsProfitToRetainedEarnings()
    {
        using var harness = new Harness(EntityType.Corporation);
        harness.Post(D(2025, 5, 10), harness.CashId, harness.RevenueId, 2000m);
        harness.Post(D(2025, 6, 1), harness.ExpenseId, harness.CashId, 500m);
        harness.Post(D(2025, 9, 1), harness.DividendsId, harness.CashId, 200m);

        harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "corp");

        var tb = harness.Financial.TrialBalance(harness.Fy2025Start, harness.Fy2025End);
        Assert.InRange(Math.Abs(NetDr(tb.Single(r => r.AccountCode == "40100"))), 0m, 0.005m);
        Assert.InRange(Math.Abs(NetDr(tb.Single(r => r.AccountCode == "50100"))), 0m, 0.005m);
        Assert.InRange(Math.Abs(NetDr(tb.Single(r => r.AccountCode == "30810"))), 0m, 0.005m);
        Assert.Equal(1300m, tb.Single(r => r.AccountCode == "30300").Credit - tb.Single(r => r.AccountCode == "30300").Debit);
    }

    [Fact]
    public void Close_Blocked_ByOpeningBalanceEquity_DraftInvoice_AndEarlierOpenYear()
    {
        using (var harness = new Harness())
        {
            harness.Post(D(2025, 3, 1), harness.CashId, harness.ObeId, 50m);
            var ex = Assert.Throws<YearEndCloseException>(() =>
                harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "x"));
            Assert.Contains("blocked", ex.Message, StringComparison.OrdinalIgnoreCase);
            var preview = harness.YearEnd.Preview(Harness.Fy2025Code);
            Assert.Contains(preview.Blocking, b => b.Code == "opening_balance_equity");
        }

        using (var harness = new Harness())
        {
            harness.SalesInvoices.Insert(new SalesInvoiceHeader
            {
                CompanyId = 1,
                Date = D(2025, 4, 1),
                Status = SalesInvoiceStatus.Draft,
                No = "DRAFT-1"
            });
            Assert.Throws<YearEndCloseException>(() =>
                harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "x"));
            Assert.Contains(harness.YearEnd.Preview(Harness.Fy2025Code).Blocking, b => b.Code == "draft_invoices");
        }

        using (var harness = new Harness(booksStartDate: D(2024, 1, 1)))
        {
            harness.FiscalYears.Insert(new FinancialYear
            {
                CompanyId = 1,
                FiscalYearCode = "FY2024",
                FiscalYearName = "FY2024",
                StartDate = D(2024, 1, 1),
                EndDate = EndOfDay(D(2024, 12, 31)),
                IsActive = true
            });
            Assert.Throws<YearEndCloseException>(() =>
                harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "x"));
            Assert.Contains(harness.YearEnd.Preview(Harness.Fy2025Code).Blocking, b => b.Code == "earlier_year_open");
        }
    }

    [Fact]
    public void Close_BlocksWhenFirstPartialFiscalYearIsStillOpen()
    {
        using var harness = new Harness(booksStartDate: D(2024, 3, 1));
        harness.FiscalYears.Insert(new FinancialYear
        {
            CompanyId = 1, FiscalYearCode = "FY2024", FiscalYearName = "FY2024",
            StartDate = D(2024, 1, 1), EndDate = EndOfDay(D(2024, 12, 31)), IsActive = true
        });
        Assert.Contains(harness.YearEnd.Preview(Harness.Fy2025Code).Blocking, b => b.Code == "earlier_year_open");
        Assert.Throws<YearEndCloseException>(() => harness.YearEnd.Close(Harness.Fy2025Code, true, "reviewer"));
    }

    [Fact]
    public void Preview_WarnsForConfiguredGoodsReceivedClearingBalanceAtYearEnd()
    {
        using var harness = new Harness();
        harness.GlSettings.Table.Single().GoodsReceiptNoteClearingAccountId = harness.ExpenseId;
        harness.Post(D(2025, 12, 10), harness.ExpenseId, harness.CashId, 75m);
        harness.Post(D(2026, 1, 10), harness.CashId, harness.ExpenseId, 75m);
        var warning = Assert.Single(harness.YearEnd.Preview(Harness.Fy2025Code).Warnings, w => w.Code == "suspense_clearing");
        Assert.Contains("50100", warning.Message);
        Assert.Contains("75", warning.Message);
        Assert.Throws<YearEndCloseException>(() => harness.YearEnd.Close(Harness.Fy2025Code, false, "reviewer"));
    }

    [Fact]
    public void Reopen_WithIndependentMonthlyLock_RequiresAcknowledgementBeforeReversal()
    {
        using var harness = new Harness(booksLockedThrough: D(2025, 6, 30));
        harness.Post(D(2025, 7, 10), harness.CashId, harness.RevenueId, 100m);
        harness.YearEnd.Close(Harness.Fy2025Code, true, "reviewer");
        var before = harness.GlHeaders.Table.Count();
        var ex = Assert.Throws<YearEndCloseException>(() => harness.YearEnd.Reopen(Harness.Fy2025Code, "Correction", "reviewer"));
        Assert.Contains("acknowledge", ex.Message, StringComparison.OrdinalIgnoreCase);
        Assert.NotNull(harness.FiscalYears.Table.Single(y => y.FiscalYearCode == Harness.Fy2025Code).ClosedAt);
        Assert.Equal(before, harness.GlHeaders.Table.Count());
        Assert.Equal(D(2025, 12, 31), harness.Settings.Table.Single().BooksLockedThrough);
    }

    [Fact]
    public void Reopen_ConfirmedIndependentLock_ReversesOnceAndAllowsCorrectionAndReclose()
    {
        using var harness = new Harness(booksLockedThrough: D(2025, 6, 30));
        harness.Post(D(2025, 7, 10), harness.CashId, harness.RevenueId, 100m);
        harness.YearEnd.Close(Harness.Fy2025Code, true, "closer");
        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);
        Assert.Equal(D(2025, 12, 31), preview.CurrentBooksLockedThrough);
        Assert.Null(preview.ProposedBooksLockedThrough);
        Assert.True(preview.RequiresLockAcknowledgement);
        Assert.Equal(D(2025, 1, 1), preview.NewlyUnlockedFrom);
        Assert.Equal(D(2025, 12, 31), preview.NewlyUnlockedThrough);
        Assert.Throws<YearEndCloseException>(() => harness.YearEnd.Reopen(Harness.Fy2025Code, "Correction", "reviewer", true, D(2025, 11, 30)));
        harness.YearEnd.Reopen(Harness.Fy2025Code, "Correction", "reviewer", true, D(2025, 12, 31));
        Assert.Null(harness.Settings.Table.Single().BooksLockedThrough);
        var change = harness.LockChanges.Table.OrderByDescending(c => c.Id).First();
        Assert.Equal(D(2025, 12, 31), change.PreviousLockedThrough);
        Assert.Null(change.NewLockedThrough);
        Assert.Equal("Correction", change.Reason);
        Assert.Equal("reviewer", change.ChangedBy);
        harness.Post(D(2025, 8, 10), harness.CashId, harness.RevenueId, 20m);
        harness.YearEnd.Close(Harness.Fy2025Code, true, "reviewer");
        Assert.Single(harness.GlHeaders.Table.Where(h => h.ReversedGeneralLedgerHeaderId != null));
    }

    [Fact]
    public void Reopen_LaterIndependentLock_RequiresAcknowledgement()
    {
        using var harness = new Harness(booksLockedThrough: D(2026, 2, 28));
        harness.YearEnd.Close(Harness.Fy2025Code, true, "closer");
        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);
        Assert.True(preview.RequiresLockAcknowledgement);
        Assert.Equal(D(2026, 2, 28), preview.CurrentBooksLockedThrough);
        Assert.Throws<YearEndCloseException>(() => harness.YearEnd.Reopen(Harness.Fy2025Code, "Correction", "reviewer"));
    }

    [Fact]
    public void Preview_ReportsOnlyNonzeroConfiguredClearingAccountsInThisWorkspace()
    {
        using var harness = new Harness();
        var clearing = System.Text.Json.JsonSerializer.Deserialize<Account>(
            "{\"Id\":91,\"CompanyId\":1,\"AccountCode\":\"19001\",\"AccountName\":\"Control A\",\"AccountClassId\":1,\"IsSuspenseOrClearing\":true}")!;
        var zero = System.Text.Json.JsonSerializer.Deserialize<Account>(
            "{\"Id\":92,\"CompanyId\":1,\"AccountCode\":\"19002\",\"AccountName\":\"Control B\",\"AccountClassId\":1,\"IsSuspenseOrClearing\":true}")!;
        var other = System.Text.Json.JsonSerializer.Deserialize<Account>(
            "{\"Id\":93,\"CompanyId\":2,\"AccountCode\":\"19003\",\"AccountName\":\"Other company\",\"AccountClassId\":1,\"IsSuspenseOrClearing\":true}")!;
        harness.Accounts.Insert(clearing); harness.Accounts.Insert(zero); harness.Accounts.Insert(other);
        harness.GlSettings.Table.Single().GoodsReceiptNoteClearingAccountId = harness.ExpenseId;
        harness.Post(D(2025, 12, 10), other.Id, harness.CashId, 999m);
        var foreignHeader = new GeneralLedgerHeader { CompanyId = 2, Date = D(2025, 12, 10), DocumentType = DocumentTypes.JournalEntry };
        foreignHeader.GeneralLedgerLines.Add(new GeneralLedgerLine { CompanyId = 2, AccountId = clearing.Id, DrCr = DrOrCrSide.Dr, Amount = 999m });
        harness.GlHeaders.Insert(foreignHeader);
        harness.Post(D(2025, 12, 10), clearing.Id, harness.CashId, 20m);
        harness.Post(D(2025, 12, 10), harness.ExpenseId, harness.CashId, 30m);
        harness.Post(D(2025, 12, 10), zero.Id, harness.CashId, 10m);
        harness.Post(D(2025, 12, 11), harness.CashId, zero.Id, 10m);
        harness.Post(D(2026, 1, 1), harness.CashId, clearing.Id, 20m);
        var warning = Assert.Single(harness.YearEnd.Preview(Harness.Fy2025Code).Warnings, w => w.Code == "suspense_clearing");
        Assert.Equal(2, warning.Count);
        Assert.Contains("19001", warning.Message);
        Assert.Contains("20.00", warning.Message);
        Assert.Contains("50100", warning.Message);
        Assert.DoesNotContain("19002", warning.Message);
        Assert.DoesNotContain("19003", warning.Message);
    }

    [Fact]
    public void Reopen_PreservesPriorClosedYearLock()
    {
        using var harness = new Harness(booksStartDate: D(2024, 3, 1), booksLockedThrough: D(2024, 12, 31));
        harness.FiscalYears.Insert(new FinancialYear {
            CompanyId = 1, FiscalYearCode = "FY2024", FiscalYearName = "FY2024",
            StartDate = D(2024, 1, 1), EndDate = EndOfDay(D(2024, 12, 31)),
            IsActive = true, ClosedAt = D(2025, 1, 5), ClosedBy = "earlier"
        });
        harness.YearEnd.Close(Harness.Fy2025Code, true, "closer");
        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);
        Assert.False(preview.RequiresLockAcknowledgement);
        Assert.Equal(D(2024, 12, 31), preview.ProposedBooksLockedThrough);
        harness.YearEnd.Reopen(Harness.Fy2025Code, "Correction", "reviewer");
        Assert.Equal(D(2024, 12, 31), harness.Settings.Table.Single().BooksLockedThrough);
        Assert.NotNull(harness.FiscalYears.Table.Single(y => y.FiscalYearCode == "FY2024").ClosedAt);
    }

    [Fact]
    public void Preview_ZeroClearingBalancesDoNotRequireAcknowledgement()
    {
        using var harness = new Harness();
        harness.GlSettings.Table.Single().GoodsReceiptNoteClearingAccountId = harness.ExpenseId;
        harness.Post(D(2025, 10, 1), harness.ExpenseId, harness.CashId, 40m);
        harness.Post(D(2025, 11, 1), harness.CashId, harness.ExpenseId, 40m);
        harness.Post(D(2026, 1, 1), harness.ExpenseId, harness.CashId, 99m);
        Assert.DoesNotContain(harness.YearEnd.Preview(Harness.Fy2025Code).Warnings, w => w.Code == "suspense_clearing");
    }

    [Fact]
    public void Close_BlocksWhenFirstPartialNonCalendarYearIsStillOpen()
    {
        using var harness = new Harness(booksStartDate: D(2024, 6, 1));
        harness.Settings.Table.Single().FiscalYearPattern = FiscalYearPattern.AprMar;
        harness.FiscalYears.Insert(new FinancialYear {
            CompanyId = 1, FiscalYearCode = "FY2024-25", FiscalYearName = "FY2024-25",
            StartDate = D(2024, 4, 1), EndDate = EndOfDay(D(2025, 3, 31)), IsActive = true
        });
        harness.FiscalYears.Insert(new FinancialYear {
            CompanyId = 1, FiscalYearCode = "FY2025-26", FiscalYearName = "FY2025-26",
            StartDate = D(2025, 4, 1), EndDate = EndOfDay(D(2026, 3, 31)), IsActive = true
        });
        Assert.Contains(harness.YearEnd.Preview("FY2025-26").Blocking, w => w.Code == "earlier_year_open" && w.Message.Contains("FY2024-25"));
    }

    [Fact]
    public void Close_CannotSkipAnEarlierMissingFiscalYear()
    {
        using var harness = new Harness(booksStartDate: D(2024, 3, 1));
        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);
        Assert.Contains(preview.Blocking, b => b.Code == "earlier_year_missing" && b.Message.Contains("FY2024"));
        Assert.Throws<YearEndCloseException>(() => harness.YearEnd.Close(Harness.Fy2025Code, true, "reviewer"));
    }

    [Fact]
    public void Close_Blocked_WhenFiscalYearHasNotEnded()
    {
        using var harness = new Harness();
        var preview = harness.YearEnd.Preview("FY2026");
        Assert.Contains(preview.Blocking, b => b.Code == "fy_not_ended");
        Assert.Throws<YearEndCloseException>(() =>
            harness.YearEnd.Close("FY2026", acknowledgeWarnings: true, closedBy: "x"));
    }

    [Fact]
    public void Close_RequiresAcknowledgedWarnings()
    {
        using var harness = new Harness();
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 100m);
        harness.AddActiveBankWithoutReconciliation();

        Assert.Throws<YearEndCloseException>(() =>
            harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: false, closedBy: "x"));

        var closed = harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "x");
        Assert.Equal(FiscalYearCloseStatus.Closed, closed.Status);
    }

    [Fact]
    public void Close_WhenBooksAlreadyLockedThroughFyEnd_StillCloses_AndBlocksOtherPostings()
    {
        var lockDate = D(2025, 12, 31);
        using var harness = new Harness(booksLockedThrough: lockDate);
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 500m);

        harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "x");
        Assert.Equal(lockDate, harness.Settings.Table.Single().BooksLockedThrough!.Value.Date);

        var entry = new GeneralLedgerHeader
        {
            CompanyId = 1,
            Date = D(2025, 6, 15),
            DocumentType = DocumentTypes.JournalEntry,
            Description = "blocked"
        };
        entry.GeneralLedgerLines.Add(new GeneralLedgerLine { AccountId = harness.CashId, DrCr = DrOrCrSide.Dr, Amount = 1m });
        entry.GeneralLedgerLines.Add(new GeneralLedgerLine { AccountId = harness.OwnerCapitalId, DrCr = DrOrCrSide.Cr, Amount = 1m });
        Assert.Throws<BooksLockedException>(() => harness.Financial.ValidateGeneralLedgerEntry(entry));
    }

    [Fact]
    public void Reopen_WithOnlyPeriodClosePermission_ReversesTheClosingJournal()
    {
        using var harness = new Harness(periodCloseOnly: true);
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 800m);
        harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "period-closer");
        var closingId = harness.FiscalYears.Table.Single(f => f.FiscalYearCode == Harness.Fy2025Code).ClosingGeneralLedgerHeaderId;

        var reopened = harness.YearEnd.Reopen(Harness.Fy2025Code, "Correcting accrual", "period-closer");

        Assert.Equal(FiscalYearCloseStatus.Ended, reopened.Status);
        var reversal = Assert.Single(harness.GlHeaders.Table.Where(h => h.ReversedGeneralLedgerHeaderId == closingId));
        Assert.Equal(800m, reversal.GeneralLedgerLines.Where(l => l.DrCr == DrOrCrSide.Dr).Sum(l => l.Amount));
        Assert.Equal(800m, reversal.GeneralLedgerLines.Where(l => l.DrCr == DrOrCrSide.Cr).Sum(l => l.Amount));
    }

    [Fact]
    public void Reopen_OnlyLatestClosedYear_ReversesClosingEntry_AndAllowsReclose()
    {
        using var harness = new Harness();
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 800m);
        harness.Post(D(2025, 7, 1), harness.ExpenseId, harness.CashId, 300m);

        harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "close");
        var closingGlId = harness.FiscalYears.Table.Single(fy => fy.FiscalYearCode == Harness.Fy2025Code)
            .ClosingGeneralLedgerHeaderId;
        Assert.NotNull(closingGlId);

        harness.FiscalYears.Insert(new FinancialYear
        {
            CompanyId = 1,
            FiscalYearCode = "FY2024",
            FiscalYearName = "FY2024",
            StartDate = D(2024, 1, 1),
            EndDate = EndOfDay(D(2024, 12, 31)),
            IsActive = true,
            ClosedAt = DateTime.UtcNow.AddDays(-1),
            ClosedBy = "prior"
        });

        Assert.Throws<YearEndCloseException>(() =>
            harness.YearEnd.Reopen("FY2024", "too old", "x"));

        Assert.Throws<YearEndCloseException>(() =>
            harness.YearEnd.Reopen(Harness.Fy2025Code, "   ", "x"));

        var reopened = harness.YearEnd.Reopen(Harness.Fy2025Code, "Correcting accrual", "reopen");
        Assert.Equal(FiscalYearCloseStatus.Ended, reopened.Status);
        Assert.Null(harness.FiscalYears.Table.Single(fy => fy.FiscalYearCode == Harness.Fy2025Code).ClosedAt);
        Assert.Null(harness.Settings.Table.Single().BooksLockedThrough);

        var tbBeforeReclose = harness.Financial.TrialBalance(harness.Fy2025Start, harness.Fy2025End);
        Assert.True(Math.Abs(NetDr(tbBeforeReclose.Single(r => r.AccountCode == "40100"))) > 0.01m);

        var closedAgain = harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "again");
        Assert.Equal(FiscalYearCloseStatus.Closed, closedAgain.Status);
        Assert.Equal(D(2025, 12, 31), harness.Settings.Table.Single().BooksLockedThrough!.Value.Date);
    }

    [Fact]
    public void Close_SecondYear_ZerosOnlyThatYearsDrawings_NotPriorYearsAlreadyClosed()
    {
        // FY2026 and FY2027 both already ended on the harness clock (1 December 2026).
        using var harness = new Harness(booksStartDate: D(2026, 1, 1));
        foreach (var fy in harness.FiscalYears.Table.ToList())
            harness.FiscalYears.Delete(fy);

        var fy2026Start = D(2026, 1, 1);
        var fy2026End = EndOfDay(D(2026, 6, 30));
        var fy2027Start = D(2026, 7, 1);
        var fy2027End = EndOfDay(D(2026, 9, 30));
        harness.FiscalYears.Insert(new FinancialYear
        {
            CompanyId = 1,
            FiscalYearCode = "FY2026",
            FiscalYearName = "FY2026",
            StartDate = fy2026Start,
            EndDate = fy2026End,
            IsActive = true
        });
        harness.FiscalYears.Insert(new FinancialYear
        {
            CompanyId = 1,
            FiscalYearCode = "FY2027",
            FiscalYearName = "FY2027",
            StartDate = fy2027Start,
            EndDate = fy2027End,
            IsActive = true
        });
        harness.Settings.Table.Single().BooksStartDate = fy2026Start;

        const decimal profit2026 = 500m;
        const decimal drawings2026 = 1000m;
        const decimal profit2027 = 300m;
        const decimal drawings2027 = 400m;

        harness.Post(D(2026, 3, 1), harness.CashId, harness.RevenueId, profit2026);
        harness.Post(D(2026, 4, 1), harness.DrawingsId, harness.CashId, drawings2026);
        harness.Post(D(2026, 8, 1), harness.CashId, harness.RevenueId, profit2027);
        harness.Post(D(2026, 8, 15), harness.DrawingsId, harness.CashId, drawings2027);

        harness.YearEnd.Close("FY2026", acknowledgeWarnings: true, closedBy: "y1");
        Assert.InRange(Math.Abs(NetDr(harness.Financial.TrialBalance(null, fy2026End).Single(r => r.AccountCode == "30800"))), 0m, 0.005m);

        var preview2027 = harness.YearEnd.Preview("FY2027");
        var drawingsLine = Assert.Single(preview2027.ClosingLines, l => l.AccountCode == "30800");
        Assert.Equal("Cr", drawingsLine.DrCr);
        Assert.Equal(drawings2027, drawingsLine.Amount);

        harness.YearEnd.Close("FY2027", acknowledgeWarnings: true, closedBy: "y2");
        Assert.InRange(Math.Abs(NetDr(harness.Financial.TrialBalance(null, fy2027End).Single(r => r.AccountCode == "30800"))), 0m, 0.005m);

        var capital = harness.Financial.TrialBalance(null, fy2027End).Single(r => r.AccountCode == "30100");
        var capitalCredit = capital.Credit - capital.Debit;
        Assert.Equal(profit2026 - drawings2026 + profit2027 - drawings2027, capitalCredit);
    }

    // ---- Individual (personal) equity mapping: finance-approved; personal purpose still needs the env switch.

    private static decimal NetDrOf(IEnumerable<TrialBalance> rows, string accountCode) =>
        rows.Where(r => r.AccountCode == accountCode).Select(NetDr).DefaultIfEmpty(0m).Sum();

    private static void PostPersonalYear(Harness harness)
    {
        // Opening assets against Opening Balance Equity, then reclassified into Accumulated net worth.
        harness.Post(D(2025, 1, 1), harness.CashId, harness.ObeId, 5000m);
        harness.Post(D(2025, 1, 2), harness.ObeId, harness.OwnerCapitalId, 5000m);
        harness.Post(D(2025, 3, 1), harness.CashId, harness.OwnerCapitalId, 1000m); // contribution / equity top-up
        harness.Post(D(2025, 6, 15), harness.CashId, harness.RevenueId, 2000m); // salary → income
        harness.Post(D(2025, 7, 1), harness.ExpenseId, harness.CashId, 700m); // groceries → expense
    }

    [Fact]
    public void Individual_close_works_when_mapping_is_finance_approved_without_fixture_seam()
    {
        Assert.True(EntityEquityMapping.IsIndividualMappingApproved);
        using var harness = new Harness(EntityType.Individual);
        PostPersonalYear(harness);

        var closed = harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "personal");
        Assert.Equal(FiscalYearCloseStatus.Closed, closed.Status);
        Assert.NotNull(harness.FiscalYears.Table.Single(f => f.FiscalYearCode == Harness.Fy2025Code).ClosedAt);
    }

    [Fact]
    public void Individual_close_stays_closed_when_approval_override_is_false()
    {
        var previous = EntityEquityMapping.TestApprovalOverride;
        try
        {
            EntityEquityMapping.TestApprovalOverride = false;
            using var harness = new Harness(EntityType.Individual);
            PostPersonalYear(harness);

            Assert.Throws<InvalidOperationException>(() => harness.YearEnd.Preview(Harness.Fy2025Code));
            Assert.Throws<InvalidOperationException>(() =>
                harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "personal"));
            Assert.Null(harness.FiscalYears.Table.Single(f => f.FiscalYearCode == Harness.Fy2025Code).ClosedAt);
        }
        finally
        {
            EntityEquityMapping.TestApprovalOverride = previous;
        }
    }

    [Fact]
    public void Individual_close_posts_balanced_closing_journal_to_accumulated_net_worth_and_reconciles_reports()
    {
        using var harness = new Harness(EntityType.Individual, allowUnapprovedIndividualMapping: true);
        PostPersonalYear(harness);

        var before = harness.BalanceSheetTotals(harness.Fy2025End);
        Assert.Equal(7300m, before.Assets);
        Assert.Equal(0m, before.Liabilities);
        Assert.Equal(before.Assets, before.Liabilities + before.Equity);
        var incomeBefore = harness.Financial.IncomeStatement(harness.Fy2025Start, harness.Fy2025End).ToList();

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);
        var revenueLine = Assert.Single(preview.ClosingLines, l => l.AccountCode == "40100");
        var expenseLine = Assert.Single(preview.ClosingLines, l => l.AccountCode == "50100");
        var netWorthLine = Assert.Single(preview.ClosingLines, l => l.AccountCode == "30100");
        Assert.Equal(("Dr", 2000m), (revenueLine.DrCr, revenueLine.Amount));
        Assert.Equal(("Cr", 700m), (expenseLine.DrCr, expenseLine.Amount));
        Assert.Equal(("Cr", 1300m), (netWorthLine.DrCr, netWorthLine.Amount));
        Assert.DoesNotContain(preview.ClosingLines, l => l.AccountCode == "30800");
        Assert.DoesNotContain(preview.ClosingLines, l => l.AccountCode == "30300");
        Assert.Equal(
            preview.ClosingLines.Where(l => l.DrCr == "Dr").Sum(l => l.Amount),
            preview.ClosingLines.Where(l => l.DrCr == "Cr").Sum(l => l.Amount));

        var closed = harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "personal");
        Assert.Equal(FiscalYearCloseStatus.Closed, closed.Status);

        var closingId = harness.FiscalYears.Table.Single(f => f.FiscalYearCode == Harness.Fy2025Code).ClosingGeneralLedgerHeaderId;
        var closingHeader = harness.GlHeaders.Table.Single(h => h.Id == closingId);
        Assert.Equal(
            closingHeader.GeneralLedgerLines.Where(l => l.DrCr == DrOrCrSide.Dr).Sum(l => l.Amount),
            closingHeader.GeneralLedgerLines.Where(l => l.DrCr == DrOrCrSide.Cr).Sum(l => l.Amount));

        var tb = harness.Financial.TrialBalance(null, harness.Fy2025End).ToList();
        Assert.Equal(0m, NetDrOf(tb, "40100"));
        Assert.Equal(0m, NetDrOf(tb, "50100"));
        Assert.Equal(0m, NetDrOf(tb, "30800"));
        Assert.Equal(0m, NetDrOf(tb, "30700"));
        Assert.Equal(0m, NetDrOf(tb, "30300"));
        Assert.Equal(7300m, -NetDrOf(tb, "30100"));
        Assert.Equal(tb.Sum(r => r.Debit), tb.Sum(r => r.Credit));

        var after = harness.BalanceSheetTotals(harness.Fy2025End);
        Assert.Equal(before.Assets, after.Assets);
        Assert.Equal(before.Equity, after.Equity);
        Assert.Equal(after.Assets, after.Liabilities + after.Equity);

        var incomeAfter = harness.Financial.IncomeStatement(harness.Fy2025Start, harness.Fy2025End).ToList();
        Assert.Equal(incomeBefore.Single(i => i.AccountCode == "40100").Amount, incomeAfter.Single(i => i.AccountCode == "40100").Amount);
        Assert.Equal(incomeBefore.Single(i => i.AccountCode == "50100").Amount, incomeAfter.Single(i => i.AccountCode == "50100").Amount);
        Assert.Equal(D(2025, 12, 31), harness.Settings.Table.Single().BooksLockedThrough!.Value.Date);
    }

    [Fact]
    public void Individual_reopen_reverses_closing_journal_and_restores_pre_close_reports()
    {
        using var harness = new Harness(EntityType.Individual, allowUnapprovedIndividualMapping: true);
        PostPersonalYear(harness);
        var before = harness.BalanceSheetTotals(harness.Fy2025End);

        harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "personal");
        var closingId = harness.FiscalYears.Table.Single(f => f.FiscalYearCode == Harness.Fy2025Code).ClosingGeneralLedgerHeaderId;

        var reopened = harness.YearEnd.Reopen(Harness.Fy2025Code, "Correct a grocery posting", "personal");
        Assert.Equal(FiscalYearCloseStatus.Ended, reopened.Status);

        var reversal = Assert.Single(harness.GlHeaders.Table.Where(h => h.ReversedGeneralLedgerHeaderId == closingId));
        Assert.Equal(
            reversal.GeneralLedgerLines.Where(l => l.DrCr == DrOrCrSide.Dr).Sum(l => l.Amount),
            reversal.GeneralLedgerLines.Where(l => l.DrCr == DrOrCrSide.Cr).Sum(l => l.Amount));

        var tb = harness.Financial.TrialBalance(null, harness.Fy2025End).ToList();
        Assert.Equal(2000m, -NetDrOf(tb, "40100"));
        Assert.Equal(700m, NetDrOf(tb, "50100"));
        Assert.Equal(0m, NetDrOf(tb, "30800"));
        Assert.Equal(6000m, -NetDrOf(tb, "30100"));
        Assert.Equal(tb.Sum(r => r.Debit), tb.Sum(r => r.Credit));

        var restored = harness.BalanceSheetTotals(harness.Fy2025End);
        Assert.Equal(before, restored);
        Assert.Null(harness.Settings.Table.Single().BooksLockedThrough);

        var reclosed = harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "personal");
        Assert.Equal(FiscalYearCloseStatus.Closed, reclosed.Status);
        Assert.Equal(7300m, -NetDrOf(harness.Financial.TrialBalance(null, harness.Fy2025End).ToList(), "30100"));
    }

    [Fact]
    public void Individual_close_is_blocked_until_opening_balance_equity_is_reclassified()
    {
        using var harness = new Harness(EntityType.Individual, allowUnapprovedIndividualMapping: true);
        harness.Post(D(2025, 1, 1), harness.CashId, harness.ObeId, 5000m);

        var blocked = harness.YearEnd.Preview(Harness.Fy2025Code);
        Assert.Contains(blocked.Blocking, b => b.Code == "opening_balance_equity");
        Assert.Throws<YearEndCloseException>(() =>
            harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "personal"));

        harness.Post(D(2025, 1, 2), harness.ObeId, harness.OwnerCapitalId, 5000m);
        Assert.DoesNotContain(harness.YearEnd.Preview(Harness.Fy2025Code).Blocking, b => b.Code == "opening_balance_equity");
    }

    [Fact]
    public void Individual_close_does_not_apply_corporate_dividend_or_retained_earnings_treatment()
    {
        using var harness = new Harness(EntityType.Individual, allowUnapprovedIndividualMapping: true);
        harness.Post(D(2025, 1, 2), harness.CashId, harness.OwnerCapitalId, 1000m);
        harness.Post(D(2025, 6, 15), harness.CashId, harness.RevenueId, 500m);
        harness.Post(D(2025, 9, 1), harness.DividendsId, harness.CashId, 50m);

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);

        Assert.DoesNotContain(preview.ClosingLines, l => l.AccountCode == "30810");
        Assert.DoesNotContain(preview.ClosingLines, l => l.AccountCode == "30300");
        Assert.Equal(500m, Assert.Single(preview.ClosingLines, l => l.AccountCode == "30100").Amount);
    }

    [Fact]
    public void Partnership_close_clears_drawings_for_active_partner_without_a_share()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Settings.Table.Single().PartnerAccountsFrom = D(2025, 1, 1);
        harness.AddPartner("Avery", 60m);
        harness.AddPartner("Blake", 40m);
        var noShare = harness.AddPartner("Casey");
        harness.Post(D(2025, 6, 1), noShare.DrawingsAccountId, harness.CashId, 25m);

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);

        Assert.Contains(preview.ClosingLines, line => line.AccountId == noShare.DrawingsAccountId && line.DrCr == "Cr" && line.Amount == 25m);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == noShare.CapitalAccountId && line.DrCr == "Dr" && line.Amount == 25m);
    }

    [Fact]
    public void Partnership_close_blocks_balance_in_an_archived_partner_account()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Settings.Table.Single().PartnerAccountsFrom = D(2025, 1, 1);
        var avery = harness.AddPartner("Avery", 50m);
        harness.AddPartner("Blake", 50m);
        avery.ArchivedAt = D(2025, 2, 1);
        harness.Post(D(2025, 6, 1), harness.CashId, avery.CapitalAccountId, 75m);

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);

        var blocker = Assert.Single(preview.Blocking, item => item.Code == "partner_equity_invalid" && item.Message.Contains("Avery is archived"));
        Assert.Contains("Avery is archived but has a balance in 30101. Restore the partner or move the balance with a journal.", blocker.Message);
    }

    [Fact]
    public void Closed_partnership_preview_does_not_add_the_profit_share_twice_to_capital()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Settings.Table.Single().PartnerAccountsFrom = D(2025, 1, 1);
        var avery = harness.AddPartner("Avery", 50m);
        harness.AddPartner("Blake", 50m);
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 100m);

        var closed = harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "closer");

        Assert.Equal(50m, Assert.Single(closed.PartnerAllocations, row => row.PartnerId == avery.Id).CapitalAfterClose);
    }

    [Fact]
    public void Reopen_refuses_a_fiscal_year_ending_before_partner_setup()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 100m);
        harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "closer");
        var setting = harness.Settings.Table.Single();
        setting.PartnerAccountsFrom = D(2026, 6, 30);

        var error = Assert.Throws<YearEndCloseException>(() => harness.YearEnd.Reopen(Harness.Fy2025Code, "Correction", "reviewer"));

        Assert.Contains("before partner account setup", error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Partnership_close_allocates_profit_with_largest_remainder_and_closes_each_drawings_account()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Settings.Table.Single().PartnerAccountsFrom = D(2025, 1, 1);
        var avery = harness.AddPartner("Avery", 33.3333m);
        var blake = harness.AddPartner("Blake", 33.3333m);
        var casey = harness.AddPartner("Casey", 33.3334m);
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 1000.01m);
        harness.Post(D(2025, 7, 1), avery.DrawingsAccountId, harness.CashId, 10m);
        harness.Post(D(2025, 7, 2), casey.DrawingsAccountId, harness.CashId, 15m);

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);

        Assert.Contains(preview.ClosingLines, line => line.AccountId == avery.CapitalAccountId && line.DrCr == "Cr" && line.Amount == 333.34m);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == blake.CapitalAccountId && line.DrCr == "Cr" && line.Amount == 333.33m);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == avery.DrawingsAccountId && line.DrCr == "Cr" && line.Amount == 10m);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == avery.CapitalAccountId && line.DrCr == "Dr" && line.Amount == 10m);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == casey.DrawingsAccountId && line.DrCr == "Cr" && line.Amount == 15m);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == casey.CapitalAccountId && line.DrCr == "Dr" && line.Amount == 15m);
        Assert.Equal(1000.01m, preview.ClosingLines.Where(line => (line.AccountId == avery.CapitalAccountId || line.AccountId == blake.CapitalAccountId || line.AccountId == casey.CapitalAccountId) && line.DrCr == "Cr")
            .Sum(line => line.Amount));
    }

    [Fact]
    public void Partnership_loss_is_debited_by_ratio_and_preview_shows_loss_notice()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Settings.Table.Single().PartnerAccountsFrom = D(2025, 1, 1);
        var avery = harness.AddPartner("Avery", 50m);
        var blake = harness.AddPartner("Blake", 50m);
        harness.Post(D(2025, 6, 1), harness.ExpenseId, harness.CashId, 120m);

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);

        Assert.Equal("Losses are shared in the same ratios.", preview.PartnerLossNotice);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == avery.CapitalAccountId && line.DrCr == "Dr" && line.Amount == 60m);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == blake.CapitalAccountId && line.DrCr == "Dr" && line.Amount == 60m);
    }

    [Fact]
    public void Partnership_close_allocates_prior_period_adjustment_with_profit_and_zeros_it()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Settings.Table.Single().PartnerAccountsFrom = D(2025, 1, 1);
        var avery = harness.AddPartner("Avery", 50m);
        var blake = harness.AddPartner("Blake", 50m);
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 100m);
        harness.Post(D(2025, 7, 1), harness.CashId, harness.PriorPeriodAdjustmentId, 30m);

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);

        Assert.Contains(preview.ClosingLines, line => line.AccountId == harness.PriorPeriodAdjustmentId && line.DrCr == "Dr" && line.Amount == 30m);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == avery.CapitalAccountId && line.DrCr == "Cr" && line.Amount == 65m);
        Assert.Contains(preview.ClosingLines, line => line.AccountId == blake.CapitalAccountId && line.DrCr == "Cr" && line.Amount == 65m);
    }

    [Fact]
    public void Partnership_close_is_blocked_when_the_year_has_no_valid_share_set()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Settings.Table.Single().PartnerAccountsFrom = D(2025, 1, 1);

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);

        Assert.Contains(preview.Blocking, item => item.Code == "partner_equity_invalid");
        Assert.Throws<YearEndCloseException>(() => harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "closer"));
    }

    [Fact]
    public void Close_rejects_a_preview_hash_that_no_longer_matches()
    {
        using var harness = new Harness();
        harness.Post(D(2025, 6, 15), harness.CashId, harness.RevenueId, 1000m);
        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);
        Assert.False(string.IsNullOrWhiteSpace(preview.PreviewHash));

        var stale = Assert.Throws<YearEndCloseException>(() => harness.YearEnd.Close(
            Harness.Fy2025Code,
            acknowledgeWarnings: true,
            closedBy: "tester",
            command: new YearEndCloseCommand
            {
                RequirePreviewHash = true,
                PreviewHash = new string('a', 64),
                WarningExceptionReason = "Accepted in the test."
            }));
        Assert.Equal("stale_year_end_preview", stale.ErrorCode);

        var closed = harness.YearEnd.Close(
            Harness.Fy2025Code,
            acknowledgeWarnings: preview.Warnings.Count > 0,
            closedBy: "tester",
            command: new YearEndCloseCommand
            {
                RequirePreviewHash = true,
                RequireWarningReason = preview.Warnings.Count > 0,
                PreviewHash = preview.PreviewHash,
                WarningExceptionReason = preview.Warnings.Count > 0 ? "Accepted in the test." : null
            });
        Assert.Equal(FiscalYearCloseStatus.Closed, closed.Status);
    }

    [Fact]
    public void Stale_open_item_uses_days_past_due_not_invoice_age()
    {
        using var harness = new Harness();
        var invoice = new SalesInvoiceHeader
        {
            CompanyId = 1,
            No = "OLD-DUE",
            CustomerId = 1,
            Date = D(2024, 1, 1),
            DueDate = D(2025, 6, 1),
            Status = SalesInvoiceStatus.Open,
            SalesInvoiceLines = { new SalesInvoiceLine { CompanyId = 1, Amount = 50m, Quantity = 1, Discount = 0 } }
        };
        harness.SalesInvoices.Insert(invoice);
        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);
        Assert.DoesNotContain(preview.Warnings, item => item.Code == "stale_ar_ap_as_of_cutoff");

        invoice.DueDate = D(2024, 1, 15);
        preview = harness.YearEnd.Preview(Harness.Fy2025Code);
        Assert.Contains(preview.Warnings, item => item.Code == "stale_ar_ap_as_of_cutoff");
    }

    [Fact]
    public void Partnership_close_blocks_unassigned_30100_and_30800_balances()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Settings.Table.Single().PartnerAccountsFrom = D(2025, 1, 1);
        harness.AddPartner("Avery", 50m);
        harness.AddPartner("Blake", 50m);
        harness.Post(D(2025, 6, 1), harness.CashId, harness.OwnerCapitalId, 100m);
        harness.Post(D(2025, 6, 2), harness.DrawingsId, harness.CashId, 20m);

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);

        Assert.Contains(preview.Blocking, item => item.Code == "partner_equity_invalid" && item.Message.Contains("30100"));
        Assert.Contains(preview.Blocking, item => item.Code == "partner_equity_invalid" && item.Message.Contains("30800"));
    }

    [Fact]
    public void Partnership_without_partner_setup_keeps_the_single_capital_close_flow()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 100m);
        harness.Post(D(2025, 7, 1), harness.DrawingsId, harness.CashId, 20m);

        var preview = harness.YearEnd.Preview(Harness.Fy2025Code);

        Assert.Equal(("Cr", 80m), (Assert.Single(preview.ClosingLines, line => line.AccountCode == "30100").DrCr, Assert.Single(preview.ClosingLines, line => line.AccountCode == "30100").Amount));
        Assert.Contains(preview.ClosingLines, line => line.AccountCode == "30800" && line.DrCr == "Cr" && line.Amount == 20m);
        Assert.Empty(preview.PartnerAllocations);
    }

    [Fact]
    public void Reopen_then_reclose_partnership_keeps_the_same_partner_allocations()
    {
        using var harness = new Harness(EntityType.Partnership);
        harness.Settings.Table.Single().PartnerAccountsFrom = D(2025, 1, 1);
        var avery = harness.AddPartner("Avery", 50m);
        harness.AddPartner("Blake", 50m);
        harness.Post(D(2025, 6, 1), harness.CashId, harness.RevenueId, 100m);

        harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "closer");
        harness.YearEnd.Reopen(Harness.Fy2025Code, "Correct the source entry", "reviewer");
        var reclosed = harness.YearEnd.Close(Harness.Fy2025Code, acknowledgeWarnings: true, closedBy: "closer");

        Assert.Equal(FiscalYearCloseStatus.Closed, reclosed.Status);
        Assert.Equal(50m, -NetDrOf(harness.Financial.TrialBalance(null, harness.Fy2025End).ToList(), "30101"));
        Assert.Equal(50m, Assert.Single(reclosed.PartnerAllocations, row => row.PartnerId == avery.Id).ProfitShare);
    }
}
