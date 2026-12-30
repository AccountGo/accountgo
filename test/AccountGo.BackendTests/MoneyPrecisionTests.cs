using System;
using System.IO;
using System.Linq;
using Api.Data.Postgres;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Newtonsoft.Json;
using Xunit;

namespace AccountGo.BackendTests;

/// <summary>From .NET 11, casting a double to decimal keeps the binary error: 100.10 becomes 100.0999999999999943….</summary>
public sealed class MoneyPrecisionTests
{
    [Fact]
    public void AmountInAnUntypedBody_KeepsItsExactValue()
    {
        var path = Path.Combine(Path.GetTempPath(), $"money-{Guid.NewGuid():N}.db");
        try
        {
            using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
            {
                builder.UseEnvironment("Development");
                builder.UseSetting("DatabaseProvider", "Sqlite");
                builder.UseSetting("ConnectionStrings:SqliteConnection", "Data Source=" + path);
                builder.UseSetting("SECRET_KEY", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
            });
            var settings = factory.Services.GetRequiredService<IOptions<MvcNewtonsoftJsonOptions>>().Value.SerializerSettings;

            dynamic body = JsonConvert.DeserializeObject("{\"Amount\":100.10}", settings)!;
            decimal amount = body.Amount;

            Assert.Equal(100.10m, amount);
        }
        finally
        {
            foreach (var file in new[] { path, path + "-wal", path + "-shm" }.Where(File.Exists)) File.Delete(file);
        }
    }

    [Theory]
    [InlineData(100.10, "100.1")]
    [InlineData(1.23, "1.23")]
    [InlineData(-9999999.99, "-9999999.99")]
    [InlineData(0.0001, "0.0001")]
    public void AmountStoredAsAFloatInSqlite_IsCopiedAsItWasWritten(double stored, string expected) =>
        Assert.Equal(decimal.Parse(expected, System.Globalization.CultureInfo.InvariantCulture), SqliteToPostgresCopy.ToDecimal(stored));
}
