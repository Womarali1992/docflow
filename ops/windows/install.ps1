<#
.SYNOPSIS
    Installs DocFlow on the firm PC: service account, folders, ACLs, services,
    firewall and scheduled backup (C5.3).

.DESCRIPTION
    Run once, elevated, on the new pilot machine. Use update.ps1 for an
    installation whose services are already registered.

    What it does NOT do, on purpose, because each needs a human decision:
      * install PostgreSQL, Node, ClamAV or Caddy (see the runbook's
        prerequisites - versions and licences are not this script's business)
      * create the database or run migrations (update.ps1 does that, with the
        code in front of it)
      * turn on BitLocker (it needs the recovery key handled by a person)
      * point DNS or forward ports on the router

    The shape it builds:

      C:\docflow\app        the git checkout, read-only to the service account
      C:\docflow\services   WinSW exes, service xml, rolling logs
      C:\docflow\caddy      Caddyfile, certificates, access log
      <DataRoot>            documents and staging - on the encrypted volume,
                            writable by the service account and nobody else

    Each WinSW service uses a separate Windows virtual service account.

.PARAMETER DataRoot
    Where documents live. Should be on the BitLocker-encrypted data volume.
.PARAMETER BackupDest
    Where nightly backups are written (drive A).
.PARAMETER SkipServices
    Prepare everything but do not install the Windows services (useful for a dry run).

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File ops\windows\install.ps1 -DataRoot D:\docflow-data -BackupDest E:\docflow-backups
#>
[CmdletBinding()]
param(
    [string]$DataRoot = 'D:\docflow-data',
    [string]$BackupDest = 'E:\docflow-backups',
    [switch]$SkipServices
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw 'Run this from an elevated PowerShell.' }

$repo = Get-RepoRoot
$serverDir = Join-Path $repo 'server'
$appRoot = 'C:\docflow'
$servicesDir = Join-Path $appRoot 'services'
$caddyDir = Join-Path $appRoot 'caddy'
$logsDir = Join-Path $servicesDir 'logs'

if ((Get-PlainPath $repo) -ne (Join-Path $appRoot 'app')) { throw 'Install from C:\docflow\app.' }
foreach ($name in 'docflow-api', 'docflow-worker', 'caddy') {
    if (Get-Service -Name $name -ErrorAction SilentlyContinue) {
        throw "Service $name is already registered. Use the update or recovery runbook."
    }
}
$DataRoot = Get-PlainPath $DataRoot
$BackupDest = Get-PlainPath $BackupDest
if ((Test-PathOverlap $DataRoot $repo) -or (Test-PathOverlap $BackupDest $repo) -or
    (Test-PathOverlap $DataRoot $BackupDest)) {
    throw 'The checkout, live storage and backup destination must be separate directories.'
}
foreach ($privateRoot in @($DataRoot, $BackupDest)) {
    if ($privateRoot.TrimEnd('\') -eq [IO.Path]::GetPathRoot($privateRoot).TrimEnd('\')) {
        throw 'Use a dedicated directory rather than the root of a drive.'
    }
}
$localChanges = & git -C $repo status --porcelain
if ($LASTEXITCODE -ne 0 -or $localChanges) { throw 'Install from a clean release checkout.' }
& git -C $repo fetch origin '+refs/heads/main:refs/remotes/origin/main'
if ($LASTEXITCODE -ne 0) { throw 'Could not verify the production branch.' }
& git -C $repo merge-base --is-ancestor HEAD refs/remotes/origin/main
if ($LASTEXITCODE -ne 0) { throw 'Install a reviewed release already on origin/main.' }

Write-Log "Installing DocFlow from $repo"

# --- 1. Prerequisites we only check for ------------------------------------
foreach ($tool in @(
    @{ Name = 'node'; Hint = 'Install Node 22 LTS (nodejs.org)' },
    @{ Name = 'npm'; Hint = 'Ships with Node' }
)) {
    $found = Get-Command $tool.Name -ErrorAction SilentlyContinue
    if (-not $found) { throw "$($tool.Name) is not on PATH. $($tool.Hint)" }
    Write-Log "  $($tool.Name) $((& $tool.Name --version) -join '')"
}
$pgBin = Get-PgBin
Write-Log "  PostgreSQL client tools at $pgBin"

$edition = (Get-CimInstance Win32_OperatingSystem).Caption
Write-Log "  $edition"
if ($edition -notmatch 'Pro|Enterprise|Education|Server') {
    Write-Log '  WARNING: BitLocker needs Windows Pro or better. On Home, the data volume cannot be encrypted - see the runbook.'
}

# --- 3. Folders and ACLs ----------------------------------------------------
$caddyWriteDirs = @('data', 'config', 'logs') | ForEach-Object { Join-Path $caddyDir $_ }
foreach ($dir in @($appRoot, $servicesDir, $caddyDir, $logsDir, $DataRoot, (Join-Path $DataRoot 'files'), (Join-Path $DataRoot 'staging'), $BackupDest) + $caddyWriteDirs) {
    if (-not (Test-Path $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        Write-Log "Created $dir"
    }
}

function Grant-Access {
    param([string]$Path, [string]$Account, [string]$Rights)
    $entry = if ((Get-Item -LiteralPath $Path).PSIsContainer) { '{0}:(OI)(CI){1}' -f $Account, $Rights }
        else { '{0}:{1}' -f $Account, $Rights }
    & icacls $Path /grant:r $entry /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed on $Path" }
}

function Protect-PrivatePath {
    param([string]$Path)
    Grant-Access $Path '*S-1-5-18' 'F'
    Grant-Access $Path '*S-1-5-32-544' 'F'
    & icacls $Path /inheritance:r /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not remove inherited access to $Path" }
    & icacls $Path /remove:g '*S-1-1-0' '*S-1-5-11' '*S-1-5-32-545' /T /L /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not remove broad access to $Path" }
}

# --- 4. The app itself ------------------------------------------------------
Write-Log 'Building the app (npm ci + build, root and server)'
Push-Location $repo
try {
    & npm ci
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed at the repository root' }
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw 'frontend build failed' }
} finally { Pop-Location }
Push-Location $serverDir
try {
    & npm ci
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed in server' }
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw 'server build failed' }
} finally { Pop-Location }

$envFile = Join-Path $serverDir '.env'
if (-not (Test-Path $envFile)) {
    Copy-Item (Join-Path $serverDir '.env.example') $envFile
    Write-Log "Created $envFile from the example - EDIT IT before starting the services:"
    Write-Log '  DATABASE_URL, SESSION_SECRET, APP_ENCRYPTION_KEY, DATA_ROOT, FIRM_TIMEZONE, TRUST_PROXY=1'
    Write-Log '  (SMTP_URL and MAIL_FROM are optional; without them invitations are copy-link only)'
} else {
    Write-Log "$envFile already exists - left alone"
}

# --- 5. Services ------------------------------------------------------------
if ($SkipServices) {
    Write-Log 'Skipping service installation (-SkipServices)'
} else {
    $winsw = Join-Path $servicesDir 'WinSW.NET461.exe'
    if (-not (Test-Path $winsw)) {
        throw "WinSW not found at $winsw. Download WinSW.NET461.exe from github.com/winsw/winsw/releases and put it there (see the runbook)."
    }
    foreach ($svc in 'docflow-api', 'docflow-worker', 'caddy') {
        $exe = Join-Path $servicesDir "$svc.exe"
        Copy-Item $winsw $exe -Force
        Copy-Item (Join-Path $PSScriptRoot "$svc.xml") (Join-Path $servicesDir "$svc.xml") -Force
        & $exe install
        if ($LASTEXITCODE -ne 0) { throw "WinSW install failed for $svc" }
        & sc.exe config $svc 'obj=' "NT SERVICE\$svc" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not configure the virtual account for $svc" }
        Write-Log "Installed service '$svc'"
    }
    foreach ($privatePath in @($DataRoot, $BackupDest, $envFile, $caddyDir, $logsDir)) {
        Protect-PrivatePath $privatePath
    }
    foreach ($svc in 'docflow-api', 'docflow-worker') {
        $identity = "NT SERVICE\$svc"
        Grant-Access $repo $identity 'RX'
        Grant-Access $envFile $identity 'R'
        Grant-Access $DataRoot $identity 'M'
        Grant-Access $logsDir $identity 'M'
    }
    Grant-Access $caddyDir 'NT SERVICE\caddy' 'RX'
    foreach ($dir in $caddyWriteDirs) { Grant-Access $dir 'NT SERVICE\caddy' 'M' }
    Grant-Access $logsDir 'NT SERVICE\caddy' 'M'
    Write-Log 'Services installed but NOT started: check server\.env and the Caddyfile first, then:'
    Write-Log '  Start-Service docflow-api, docflow-worker, caddy'
}

# --- 6. Firewall ------------------------------------------------------------
& (Join-Path $PSScriptRoot 'firewall.ps1')

# --- 7. Nightly backup ------------------------------------------------------
$taskName = 'DocFlow nightly backup'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument ("-NoProfile -ExecutionPolicy Bypass -File `"{0}`" -Dest `"{1}`"" -f (Join-Path $PSScriptRoot 'backup.ps1'), $BackupDest)
$trigger = New-ScheduledTaskTrigger -Daily -At 2:00am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopOnIdleEnd -ExecutionTimeLimit (New-TimeSpan -Hours 2)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings `
    -RunLevel Highest -User 'SYSTEM' -Force | Out-Null
Write-Log "Scheduled '$taskName' daily at 02:00 (runs whether anyone is logged on or not)"

# --- 8. Clock ---------------------------------------------------------------
$w32 = Get-Service -Name w32time -ErrorAction SilentlyContinue
if ($w32 -and $w32.Status -eq 'Running') {
    Write-Log 'Time service is running'
} else {
    Write-Log 'WARNING: the Windows Time service is not running. Two-step verification codes fail on a wrong clock:'
    Write-Log '  Set-Service w32time -StartupType Automatic; Start-Service w32time; w32tm /resync'
}

Write-Log ''
Write-Log 'Installed. Next, in order (see docs\PILOT-RUNBOOK.md):'
Write-Log '  1. Edit server\.env (database, secrets, DATA_ROOT, TRUST_PROXY=1, FIRM_TIMEZONE)'
Write-Log '  2. Create the database and run migrations:  cd server; npm run db:migrate'
Write-Log '  3. Copy Caddyfile.example to C:\docflow\caddy\Caddyfile and put the real hostname in it'
Write-Log '  4. Start-Service docflow-api, docflow-worker, caddy'
Write-Log '  5. Take the first backup, then run ops\windows\verify.ps1 -HostName docs.<firm>.com -StrictProduction'
Write-Log '  6. Create the first advisor:  cd server; npm run admin -- create-advisor --email ... --name "..."'
