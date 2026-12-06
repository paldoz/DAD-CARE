$ErrorActionPreference = "Stop"

$ExpectedProductionRef = "omjmjihinxbtilnirsco"
$BackupRoot = Join-Path $PSScriptRoot "backups"
$Date = Get-Date -Format "yyyy-MM-dd"
$BackupFolder = Join-Path $BackupRoot "$Date-current"

Write-Host "`n=== DADWORK PRODUCTION BACKUP ===" -ForegroundColor Cyan

# Verify the linked production project.
$ProjectRefFile = Join-Path $PSScriptRoot "supabase\.temp\project-ref"

if (!(Test-Path $ProjectRefFile)) {
    throw "Supabase project link not found. Backup stopped."
}

$ActualRef = (Get-Content $ProjectRefFile -Raw).Trim()

if ($ActualRef -ne $ExpectedProductionRef) {
    throw "Wrong linked project. Expected production $ExpectedProductionRef; found $ActualRef. Backup stopped."
}

Write-Host "Production project verified: $ActualRef" -ForegroundColor Green

# Create a new backup directory; never overwrite an existing backup.
if (Test-Path $BackupFolder) {
    throw "Backup folder already exists: $BackupFolder. Nothing was overwritten."
}

New-Item -ItemType Directory -Path $BackupFolder -Force | Out-Null

function Invoke-SupabaseDump {
    param(
        [string[]]$Arguments,
        [string]$Description
    )

    Write-Host "`n$Description..." -ForegroundColor Cyan
    & npx supabase @Arguments

    if ($LASTEXITCODE -ne 0) {
        throw "$Description failed. Exit code: $LASTEXITCODE"
    }
}

# Same Supabase CLI dump workflow used previously.
Invoke-SupabaseDump `
    -Arguments @("db", "dump", "--linked", "--schema", "public", "-f", "$BackupFolder\schema.sql") `
    -Description "Exporting schema"

Invoke-SupabaseDump `
    -Arguments @("db", "dump", "--linked", "--data-only", "--use-copy", "-f", "$BackupFolder\data.sql") `
    -Description "Exporting full data"

Invoke-SupabaseDump `
    -Arguments @("db", "dump", "--linked", "--role-only", "-f", "$BackupFolder\roles.sql") `
    -Description "Exporting roles"

Invoke-SupabaseDump `
    -Arguments @("db", "dump", "--linked", "--data-only", "--schema", "public", "--use-copy", "-f", "$BackupFolder\data-public.sql") `
    -Description "Exporting public-only restore data"

# Verify all four files exist and are non-empty.
$Files = @("schema.sql", "data.sql", "roles.sql", "data-public.sql")

foreach ($File in $Files) {
    $Path = Join-Path $BackupFolder $File

    if (!(Test-Path $Path)) {
        throw "Missing backup file: $File"
    }

    if ((Get-Item $Path).Length -le 0) {
        throw "Backup file is empty: $File"
    }
}

# Generate SHA-256 checksums.
Get-FileHash -Path "$BackupFolder\*.sql" -Algorithm SHA256 |
    Select-Object Path, Hash |
    Export-Csv -Path "$BackupFolder\SHA256SUMS.csv" -NoTypeInformation

Write-Host "`n=== BACKUP SUCCESSFUL ===" -ForegroundColor Green
Write-Host "Production project: $ActualRef"
Write-Host "Backup folder: $BackupFolder"

Get-ChildItem $BackupFolder |
    Select-Object Name, Length

Write-Host "`nSHA-256 checksums saved in SHA256SUMS.csv"
