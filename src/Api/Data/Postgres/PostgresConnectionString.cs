using System;
using System.Data.Common;
using System.Linq;
using Npgsql;

namespace Api.Data.Postgres
{
    /// <summary>
    /// Accepts the <c>postgresql://user:password@host:port/database</c> URI that hosted Postgres consoles hand out, as
    /// well as Npgsql's <c>Host=...;Database=...</c> form (Npgsql itself only reads the latter).
    /// </summary>
    public static class PostgresConnectionString
    {
        // Npgsql 11 refuses a connection string that names these, even when they are off.
        private static readonly string[] RetiredOptions =
            ["Multiplexing", "Write Coalescing Buffer Threshold Bytes", "WriteCoalescingBufferThresholdBytes"];

        public static string Normalize(string connectionString)
        {
            var value = connectionString.Trim().Trim('"');
            if (!value.StartsWith("postgres://", StringComparison.OrdinalIgnoreCase)
                && !value.StartsWith("postgresql://", StringComparison.OrdinalIgnoreCase))
            {
                return WithoutRetiredOptions(value);
            }

            var uri = new Uri(value);
            var builder = new NpgsqlConnectionStringBuilder
            {
                Host = uri.Host,
                Port = uri.IsDefaultPort || uri.Port <= 0 ? 5432 : uri.Port,
                Database = Uri.UnescapeDataString(uri.AbsolutePath.TrimStart('/')) is { Length: > 0 } db ? db : "postgres",
            };

            var userInfo = uri.UserInfo.Split(':', 2);
            if (userInfo[0].Length > 0)
                builder.Username = Uri.UnescapeDataString(userInfo[0]);
            if (userInfo.Length > 1)
                builder.Password = Uri.UnescapeDataString(userInfo[1]);

            // Query options use Npgsql keywords or libpq names (sslmode=require).
            foreach (var pair in uri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                var parts = pair.Split('=', 2);
                var key = Uri.UnescapeDataString(parts[0]);
                var option = parts.Length > 1 ? Uri.UnescapeDataString(parts[1]) : string.Empty;
                if (RetiredOptions.Contains(key, StringComparer.OrdinalIgnoreCase))
                    continue;
                if (key.Equals("sslmode", StringComparison.OrdinalIgnoreCase))
                    builder["SSL Mode"] = option.Replace("-", string.Empty); // verify-full -> VerifyFull
                else
                    builder[key] = option;
            }

            // Hosted Postgres requires TLS; a URI without sslmode still gets it.
            if (builder.SslMode is SslMode.Disable or SslMode.Allow or SslMode.Prefer)
                builder.SslMode = SslMode.Require;

            return builder.ConnectionString;
        }

        private static string WithoutRetiredOptions(string value)
        {
            if (!RetiredOptions.Any(option => value.Contains(option, StringComparison.OrdinalIgnoreCase)))
                return value;

            var options = new DbConnectionStringBuilder { ConnectionString = value };
            foreach (var option in RetiredOptions)
                options.Remove(option);
            return options.ConnectionString;
        }
    }
}
