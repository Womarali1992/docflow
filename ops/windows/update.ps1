<#
.SYNOPSIS
    Prepares a pinned DocFlow release on Windows and optionally installs it.

.DESCRIPTION
    Builds an approved origin/main commit in a sibling worktree. Deployment
    stops the portal and its writers, takes a fresh backup, then installs the
    prepared files and verifies the result. See PILOT-RUNBOOK.md for recovery.

.PARAMETER Commit
    Full Git SHA of the reviewed release already on origin/main.
.PARAMETER PrepareOnly
    Build and run static and frontend checks without changing the installation.
.PARAMETER ExpectedComputerName
    Windows computer name of the authorized deployment machine.
.PARAMETER HostName
    Public hostname of the portal.
.PARAMETER BackupDest
    Existing encrypted destination for the pre-update backup.
    Set MIGRATION_DATABASE_URL in the deployment process for the separate
    migration role. Keep it out of the API and worker environment.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-fA-F]{40}$')][string]$Commit,
    [switch]$PrepareOnly,
    [string]$ExpectedComputerName = '',
    [string]$HostName = '',
    [string]$BackupDest = ''
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')

$repo = Get-RepoRoot
$serverDir = Join-Path $repo 'server'
$services = @('caddy', 'docflow-api', 'docflow-worker')
$backupTask = 'DocFlow nightly backup'

function Invoke-Git {
    param([string[]]$Arguments)
    $out = & git -C $repo @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Git operation '$($Arguments[0])' failed ($LASTEXITCODE)." }
    return $out
}

function Invoke-Npm {
    param([string]$Directory, [string[]]$Arguments)
    Push-Location $Directory
    try {
        & npm @Arguments
        if ($LASTEXITCODE -ne 0) { throw "npm $($Arguments -join ' ') failed in $Directory." }
    } finally { Pop-Location }
}

function Stop-Portal {
    foreach ($name in $services) {
        if ((Get-Service -Name $name).Status -ne 'Stopped') {
            Stop-Service -Name $name
            (Get-Service -Name $name).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(90))
        }
    }
}

function Assert-InstalledServices {
    $installRoot = Join-Path $env:SystemDrive 'docflow'
    if ((Get-PlainPath $repo) -ne (Join-Path $installRoot 'app')) {
        throw 'Run cutover from the installed DocFlow checkout registered with WinSW.'
    }
    foreach ($name in $services) {
        $serviceDir = Join-Path $installRoot 'services'
        $exe = Join-Path $serviceDir "$name.exe"
        $service = Get-CimInstance Win32_Service -Filter "Name='$name'"
        if (-not $service -or $service.PathName.Trim('"') -ne $exe -or
            $service.StartName -ne "NT SERVICE\$name") {
            throw "The $name service path or identity does not match the supported installation."
        }
        $xml = [xml](Get-Content -LiteralPath (Join-Path $serviceDir "$name.xml") -Raw)
        $expectedDirectory = if ($name -eq 'caddy') { Join-Path $installRoot 'caddy' } else { $serverDir }
        if ($xml.service.id -ne $name -or $xml.service.workingdirectory -ne $expectedDirectory) {
            throw "The $name working directory does not match the installed release."
        }
        if ($name -eq 'caddy') {
            $caddyExecutable = Join-Path $expectedDirectory 'caddy.exe'
            $caddyConfiguration = Join-Path $expectedDirectory 'Caddyfile'
            if ($xml.service.executable -ne $caddyExecutable -or
                $xml.service.arguments -ne "run --config $caddyConfiguration" -or
                -not (Test-Path -LiteralPath $caddyConfiguration -PathType Leaf)) {
                throw 'Caddy must run with the installed executable and configuration.'
            }
            & $caddyExecutable validate --config $caddyConfiguration --adapter caddyfile
            if ($LASTEXITCODE -ne 0) { throw 'The installed Caddy configuration is invalid.' }
        } else {
            $entry = if ($name -eq 'docflow-api') { 'dist\index.js' } else { 'dist\worker.js' }
            if ($xml.service.executable -ne 'node' -or $xml.service.arguments -ne $entry -or
                @($xml.service.env | Where-Object { $_.name -in @('DATABASE_URL', 'DATA_ROOT', 'HOST') }).Count -gt 0) {
                throw "The $name command or configuration override does not match the installed release."
            }
        }
    }
}

function Set-PortalStartup {
    param([string]$Mode)
    foreach ($name in $services) { Set-Service -Name $name -StartupType $Mode }
}

if (-not $PrepareOnly) {
    if (-not $ExpectedComputerName -or $ExpectedComputerName -ne $env:COMPUTERNAME) {
        throw 'Set -ExpectedComputerName to the authorized Windows deployment machine.'
    }
    if (-not $HostName -or -not $BackupDest -or -not (Test-Path -LiteralPath $BackupDest -PathType Container)) {
        throw 'Deployment requires the portal hostname and an existing encrypted backup destination.'
    }
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run the update from an elevated PowerShell.'
    }
    Assert-InstalledServices
}

$releaseMutex = New-Object System.Threading.Mutex($false, 'Global\DocFlow.Release')
$ownsMutex = $false
try {
    try { $ownsMutex = $releaseMutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex) { throw 'Another DocFlow release operation is active.' }

    if (Invoke-Git @('status', '--porcelain')) { throw 'The installation checkout has local changes.' }
    $before = (Invoke-Git @('rev-parse', 'HEAD')).Trim()
    Invoke-Git @('fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main') | Out-Host
    Invoke-Git @('merge-base', '--is-ancestor', $Commit, 'refs/remotes/origin/main') | Out-Null
    if (-not $PrepareOnly) {
        Invoke-Git @('merge-base', '--is-ancestor', $before, $Commit) | Out-Null
    }

    $releaseId = $Commit.Substring(0, 12).ToLowerInvariant() + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
    $releaseRoot = Join-Path (Split-Path $repo -Parent) "docflow-release-$releaseId"
    $stage = Join-Path $releaseRoot 'candidate'
    $previous = Join-Path $releaseRoot 'previous'
    New-Item -ItemType Directory -Path $releaseRoot | Out-Null
    Write-Log "Preparing $Commit in $stage"
    Invoke-Git @('worktree', 'add', '--detach', $stage, $Commit) | Out-Host
    $stageServer = Join-Path $stage 'server'
    Invoke-Npm $stage @('ci')
    Invoke-Npm $stageServer @('ci')
    Invoke-Npm $stage @('run', 'typecheck')
    Invoke-Npm $stage @('run', 'lint')
    Invoke-Npm $stage @('test')
    Invoke-Npm $stage @('run', 'build')
    Invoke-Npm $stageServer @('run', 'typecheck:test')
    Invoke-Npm $stageServer @('run', 'build')

    $stamp = Get-Content -LiteralPath (Join-Path $stageServer 'dist\release.json') -Raw | ConvertFrom-Json
    if ($stamp.commit -ne $Commit -or $stamp.dirty -ne $false) {
        throw 'The prepared server build does not identify the pinned clean commit.'
    }
    $artifacts = @('dist', 'server\dist', 'server\node_modules')
    foreach ($relative in $artifacts) {
        if (-not (Test-Path -LiteralPath (Join-Path $stage $relative) -PathType Container)) {
            throw "Missing prepared artifact directory $relative."
        }
    }
    foreach ($relative in 'dist\index.html', 'server\dist\index.js', 'server\dist\worker.js') {
        $hash = Get-Sha256 (Join-Path $stage $relative)
        Write-Log "$relative sha256 $hash"
    }
    if ($PrepareOnly) {
        Write-Log "PREPARED $Commit at $stage"
        return
    }

    $dotenv = Get-DotEnv (Join-Path $serverDir '.env')
    if (-not $dotenv['DATABASE_URL'] -or
        ($env:DATABASE_URL -and $env:DATABASE_URL -cne $dotenv['DATABASE_URL']) -or
        ($env:DATA_ROOT -and $env:DATA_ROOT -cne $dotenv['DATA_ROOT'])) {
        throw 'The shell database or storage configuration conflicts with the installed configuration.'
    }
    foreach ($key in 'DATABASE_URL', 'DATA_ROOT', 'HOST') {
        $machineValue = [Environment]::GetEnvironmentVariable($key, 'Machine')
        if ($machineValue -and $machineValue -cne $dotenv[$key]) {
            throw "The machine-wide $key conflicts with the installed configuration."
        }
    }
    if (($dotenv['HOST'] -and $dotenv['HOST'] -ne '127.0.0.1') -or $dotenv['SERVE_STATIC'] -ne '1' -or
        $dotenv['APP_BASE_URL'] -ne "https://$HostName") {
        throw 'The installed API must bind to loopback, serve the frontend and use the supplied HTTPS origin.'
    }
    $installEnv = @{ DATABASE_URL = $dotenv['DATABASE_URL']; DATA_ROOT = Get-DataRoot -ServerDir $serverDir -DotEnv $dotenv }
    $migrationState = Invoke-NodeJson -Script (Join-Path $stageServer 'scripts\status.mjs') -EnvVars $installEnv
    if (-not $migrationState.database.reachable -or -not $migrationState.migrations -or
        $migrationState.migrations.unknown -ne 0 -or $migrationState.migrations.appliedCount -eq 0) {
        throw 'Cannot establish the installed database migration state. See the install and recovery procedures.'
    }
    if ('0008_contract' -in $migrationState.migrations.pending) {
        throw 'Legacy contraction is pending. Verify the target backup, restore and redundancy using the pilot runbook.'
    }
    $migrationEnv = $null
    if ($migrationState.migrations.pending.Count -gt 0) {
        if (-not $env:MIGRATION_DATABASE_URL) { throw 'Set MIGRATION_DATABASE_URL for the migration role.' }
        $runtimeDb = ConvertFrom-DatabaseUrl $installEnv['DATABASE_URL']
        $migrationDb = ConvertFrom-DatabaseUrl $env:MIGRATION_DATABASE_URL
        if ($migrationDb.Host -ne $runtimeDb.Host -or $migrationDb.Port -ne $runtimeDb.Port -or
            $migrationDb.Database -ne $runtimeDb.Database -or $migrationDb.User -eq $runtimeDb.User) {
            throw 'The migration URL must use a separate role on the installed database.'
        }
        $migrationEnv = @{ DATABASE_URL = $migrationDb.Url; DATA_ROOT = $installEnv['DATA_ROOT'] }
    }
    foreach ($name in $services) {
        if ((Get-Service -Name $name).Status -ne 'Running') { throw "Expected $name to be running before the update." }
    }
    if ((Get-ScheduledTask -TaskName $backupTask).State -ne 'Ready') {
        throw 'The nightly backup task must be enabled and idle before starting the update.'
    }

    New-Item -ItemType Directory -Path $previous,(Join-Path $previous 'server') | Out-Null
    $backupPaused = $false
    $migrationStarted = $false
    $admitted = $false
    $completed = $false
    $rollbackComplete = $false
    $movedPrevious = @()
    $movedCandidate = @()
    try {
        Disable-ScheduledTask -TaskName $backupTask | Out-Null
        $backupPaused = $true
        Write-Log "Stopping the portal and writers. Previous commit is $before"
        Set-PortalStartup 'Disabled'
        Stop-Portal
        & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'backup.ps1') -Dest $BackupDest
        if ($LASTEXITCODE -ne 0) { throw 'Pre-update backup failed.' }

        Invoke-Git @('switch', '--detach', $Commit) | Out-Host
        foreach ($relative in $artifacts) {
            $live = Join-Path $repo $relative
            if (Test-Path -LiteralPath $live) {
                Move-Item -LiteralPath $live -Destination (Join-Path $previous $relative)
                $movedPrevious += $relative
            }
            Move-Item -LiteralPath (Join-Path $stage $relative) -Destination $live
            $movedCandidate += $relative
        }

        if ($migrationEnv) {
            $migrationStarted = $true
            Push-Location $serverDir
            try {
                Invoke-Node -Script (Join-Path $serverDir 'dist\db\migrate.js') -EnvVars $migrationEnv | Out-Host
            } finally { Pop-Location }
        }

        Set-Service -Name 'docflow-api' -StartupType Manual
        Start-Service -Name 'docflow-api'
        Start-Sleep -Seconds 3
        $verifyScript = Join-Path $repo 'ops\windows\verify.ps1'
        & powershell -NoProfile -ExecutionPolicy Bypass -File $verifyScript -StrictProduction -LoopbackCandidate -ExpectedCommit $Commit
        if ($LASTEXITCODE -ne 0) { throw 'Private candidate verification failed.' }

        Write-Log 'Candidate passed private verification. Enabling the worker and public listener.'
        $admitted = $true
        $workerStartedAfter = (Get-Date).ToUniversalTime().ToString('o')
        Set-Service -Name 'docflow-worker' -StartupType Manual
        Start-Service -Name 'docflow-worker'
        Set-Service -Name 'caddy' -StartupType Manual
        Start-Service -Name 'caddy'
        Start-Sleep -Seconds 3
        & powershell -NoProfile -ExecutionPolicy Bypass -File $verifyScript -HostName $HostName -StrictProduction -ExpectedCommit $Commit -WorkerStartedAfter $workerStartedAfter
        if ($LASTEXITCODE -ne 0) { throw 'Strict production verification failed.' }
        Set-PortalStartup 'Automatic'
        $completed = $true
        Write-Log "UPDATE OK $before -> $Commit. Previous artifacts: $previous"
    } catch {
        Write-Log "Update failed: $($_.Exception.Message)"
        Set-PortalStartup 'Disabled'
        Stop-Portal
        if ($admitted) {
            Write-Log 'The candidate may have accepted new writes. Preserve the current database and stop for incident recovery.'
        } elseif ($migrationStarted) {
            Write-Log "Portal disabled. Use the runbook to recover commit $before from $previous and the pre-update backup."
        } else {
            foreach ($relative in $movedCandidate) {
                Move-Item -LiteralPath (Join-Path $repo $relative) -Destination (Join-Path $stage $relative)
            }
            foreach ($relative in $movedPrevious) {
                Move-Item -LiteralPath (Join-Path $previous $relative) -Destination (Join-Path $repo $relative)
            }
            if ((Invoke-Git @('rev-parse', 'HEAD')).Trim() -ne $before) {
                Invoke-Git @('switch', '--detach', $before) | Out-Host
            }
            Set-PortalStartup 'Automatic'
            Start-Service -Name 'docflow-api', 'docflow-worker', 'caddy'
            $rollbackComplete = $true
        }
        throw
    } finally {
        if ($backupPaused -and ($completed -or $rollbackComplete)) {
            Enable-ScheduledTask -TaskName $backupTask | Out-Null
        }
    }
} finally {
    if ($ownsMutex) { $releaseMutex.ReleaseMutex() }
    $releaseMutex.Dispose()
}
