$ErrorActionPreference = "Continue"

$BackupDate = Get-Date -Format "yyyy-MM-dd"
$BackupFolder = ".\backups\$BackupDate-current"

New-Item -ItemType Directory -Path $BackupFolder -Force | Out-Null

Write-Host ""
Write-Host "Starting production Supabase backup..." -ForegroundColor Cyan
Write-Host "Backup folder: $BackupFolder"
Write-Host ""

$Commands = @(
    @{
        Name = "Schema"
        Args = @("supabase", "db", "dump", "--linked", "--schema", "public", "-f", "$BackupFolder\schema.sql")
    },
    @{
        Name = "Full data"
        Args = @("supabase", "db", "dump", "--linked", "--data-only", "--use-copy", "-f", "$BackupFolder\data.sql")
    },
    @{
        Name = "Public data"
        Args = @("supabase", "db", "dump", "--linked", "--data-only", "--schema", "public", "--use-copy", "-f", "$BackupFolder\data-public.sql")
    },
    @{
        Name = "Roles"
        Args = @("supabase", "db", "dump", "--linked", "--role-only", "-f", "$BackupFolder\roles.sql")
    }
)

foreach ($Command in $Commands) {
    Write-Host "Exporting $($Command.Name)..." -ForegroundColor Yellow

    & npx @($Command.Args) 2>&1 | ForEach-Object {
        Write-Host "$_"
    }

    if ($LASTEXITCODE -ne 0) {
        Write-Host "BACKUP FAILED during $($Command.Name)." -ForegroundColor Red
        exit 1
    }
}

$Files = @(
    "$BackupFolder\schema.sql",
    "$BackupFolder\data.sql",
    "$BackupFolder\data-public.sql",
    "$BackupFolder\roles.sql"
)

foreach ($File in $Files) {
    if (!(Test-Path $File) -or (Get-Item $File).Length -eq 0) {
        Write-Host "BACKUP FAILED: Missing or empty file: $File" -ForegroundColor Red
        exit 1
    }
}

Get-FileHash $Files -Algorithm SHA256 |
    Select-Object Path, Hash |
    Export-Csv "$BackupFolder\checksums.csv" -NoTypeInformation

Write-Host ""
Write-Host "BACKUP SUCCESSFUL!" -ForegroundColor Green
Write-Host ""
Get-ChildItem $BackupFolder | Select-Object Name, Length
Write-Host ""
Write-Host "SHA-256 checksums saved in checksums.csv"
