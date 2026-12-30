var builder = DistributedApplication.CreateBuilder(args);

var sqlServer = builder.AddSqlServer("gdb-sql-server")
                 .AddDatabase("gdb-db");

// var sqlServer = builder.AddSqlServer("gdb-sql-server")
//     .WithImageRegistry("mcr.microsoft.com")
//     .WithImage("mssql/server", "2022-latest")
//     .WithEnvironment("ACCEPT_EULA", "Y")
//     .WithEnvironment("MSSQL_SA_PASSWORD", "YourStrong!Passw0rd")
//     .AddDatabase("gdb-db");

// read environment variable for connection string
var apiService = builder.AddDotnetProject("api", "../Api/Api.csproj")
        .WithReference(sqlServer)
        .WithHttpEndpoint(port: 8001, name: "api-http")
        .WaitFor(sqlServer);

builder.AddDotnetProject("migrations", "../MigrationService/MigrationService.csproj")
    .WithReference(sqlServer)
    .WaitFor(sqlServer);

builder.Build().Run();
