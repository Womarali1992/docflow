<#
.SYNOPSIS
    Checks that a DocFlow installation is actually working (C5.3).

.DESCRIPTION
    Run after install.ps1, after update.ps1, and any morning something feels
    wrong. Every check prints PASS, WARN or FAIL and the script exits 1 if
    anything FAILed, so it can be the last line of another script.

    What it checks, and why each one is here:

      services      A stopped worker is invisible from the app — uploads and
                    reviews keep working while nothing is scanned or chased.
      API health    Proves the API is up AND can reach the database.
      through Caddy Proves TLS and the proxy, which is what a client actually
                    touches. Skipped when -Host is not given.
      certificate   Expiry, because a certificate that fails to renew takes the
                    portal down completely and silently until someone visits.
      clamd         PING and signature age.
      disk          Free space on the data volume: the failure that takes
                    everything else with it.
      backup        The last recorded run, from backup_runs.

.PARAMETER HostName
    The public hostname to test end-to-end (e.g. docs.firm.com). Optional.
.PARAMETER ApiUrl
    The local API base (default http://127.0.0.1:4000).
.PARAMETER StrictProduction
    Requires installed services, HTTPS and HTML headers, current migrations,
    a configured external data directory, fresh scanner signatures and a good backup.
.PARAMETER LoopbackCandidate
    Check the API privately while Caddy and the worker are stopped for cutover.
.PARAMETER ExpectedCommit
    Match the installed build to the pinned release.
.PARAMETER WorkerStartedAfter
    Require a matching worker heartbeat started after this timestamp.
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File ops\windows\verify.ps1 -HostName docs.firm.com
#>
[CmdletBinding()]
param(
    [string]$HostName = '',
    [string]$ApiUrl = 'http://127.0.0.1:4000',
    [switch]$StrictProduction,
    [switch]$LoopbackCandidate,
    [string]$ExpectedCommit = '',
    [datetime]$WorkerStartedAfter = [datetime]::MinValue
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot 'common.ps1')

$script:failures = 0
$script:warnings = 0

function Check {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][ValidateSet('PASS', 'WARN', 'FAIL', 'SKIP')][string]$Result,
        [string]$Detail = ''
    )
    if ($Result -eq 'FAIL') { $script:failures++ }
    if ($Result -eq 'WARN') { $script:warnings++ }
    Write-Host ("  {0,-4}  {1,-22} {2}" -f $Result, $Name, $Detail)
}

Write-Log 'DocFlow verification'
if ($LoopbackCandidate -and (-not $StrictProduction -or -not $ExpectedCommit -or ([Uri]$ApiUrl).Host -ne '127.0.0.1')) {
    throw 'A loopback candidate check requires strict verification, a commit and a loopback API URL.'
}

function Check-Html {
    param([string]$BaseUrl)
    try {
        $html = Invoke-WebRequest -Uri "$BaseUrl/" -TimeoutSec 15 -UseBasicParsing
        if ($html.StatusCode -ne 200 -or $html.Headers['Content-Type'] -notlike 'text/html*' -or
            $html.Headers['Content-Security-Policy'] -notmatch "script-src 'self'" -or
            -not $html.Headers['Permissions-Policy'] -or $html.Headers['Referrer-Policy'] -ne 'no-referrer') {
            throw 'Expected the HTML shell with CSP, Permissions-Policy and no-referrer.'
        }
        Check 'portal HTML' 'PASS' 'application and security headers'
    } catch {
        Check 'portal HTML' 'FAIL' $_.Exception.Message
    }
}

# --- Services ---------------------------------------------------------------
foreach ($name in 'docflow-api', 'docflow-worker', 'caddy', 'postgresql-x64-17') {
    $svc = Get-Service -Name $name -ErrorAction SilentlyContinue
    if ($LoopbackCandidate -and $name -in @('caddy', 'docflow-worker')) {
        if ($svc -and $svc.Status -eq 'Stopped' -and $svc.StartType -eq 'Disabled') { Check $name 'PASS' 'maintenance' }
        else { Check $name 'FAIL' 'must be stopped and disabled for maintenance' }
    }
    elseif (-not $svc) { Check $name $(if ($StrictProduction) { 'FAIL' } else { 'WARN' }) 'not installed on this machine' }
    elseif ($svc.Status -eq 'Running') { Check $name 'PASS' 'running' }
    else { Check $name 'FAIL' "status is $($svc.Status)" }
}

# --- API health (proves it can reach the database) --------------------------
try {
    $health = Invoke-RestMethod -Uri "$ApiUrl/api/health" -TimeoutSec 10
    if ($health.ok) { Check 'api health' 'PASS' "$ApiUrl" }
    else { Check 'api health' 'FAIL' 'answered, but not ok' }
} catch {
    Check 'api health' 'FAIL' "no answer from $ApiUrl ($($_.Exception.Message))"
}

# --- End to end, the way a client reaches it --------------------------------
if ($LoopbackCandidate) {
    Check-Html $ApiUrl.TrimEnd('/')
} elseif ($HostName) {
    try {
        $res = Invoke-WebRequest -Uri "https://$HostName/api/health" -TimeoutSec 15 -UseBasicParsing
        if ($res.StatusCode -eq 200) { Check 'through Caddy' 'PASS' "https://$HostName" }
        else { Check 'through Caddy' 'FAIL' "HTTP $($res.StatusCode)" }
    } catch {
        Check 'through Caddy' 'FAIL' $_.Exception.Message
    }

    if ($StrictProduction) { Check-Html "https://$HostName" }

    # --- Certificate expiry --------------------------------------------------
    try {
        $tcp = New-Object System.Net.Sockets.TcpClient($HostName, 443)
        $ssl = New-Object System.Net.Security.SslStream($tcp.GetStream(), $false, ({ $true }))
        $ssl.AuthenticateAsClient($HostName)
        $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($ssl.RemoteCertificate)
        $days = [int]([datetime]$cert.NotAfter - (Get-Date)).TotalDays
        $ssl.Dispose(); $tcp.Close()
        if ($days -lt 0) { Check 'certificate' 'FAIL' "EXPIRED $([math]::Abs($days)) day(s) ago" }
        elseif ($days -lt 14) { Check 'certificate' 'WARN' "$days day(s) left - renewal should have happened by now" }
        else { Check 'certificate' 'PASS' "$days day(s) left, issued by $($cert.Issuer)" }
    } catch {
        Check 'certificate' 'FAIL' $_.Exception.Message
    }
} elseif ($StrictProduction) {
    Check 'through Caddy' 'FAIL' '-HostName is required in strict production verification'
} else {
    Check 'through Caddy' 'SKIP' 'pass -HostName to test the public path'
    Check 'certificate' 'SKIP' 'pass -HostName to check expiry'
}

# --- Everything the app itself can see --------------------------------------
# /api/ops/status needs an advisor session, so the same facts are read straight
# from the database instead. A verification script must not need a password.
$repo = Get-RepoRoot
$serverDir = Join-Path $repo 'server'
$envFile = Join-Path $serverDir '.env'
$dotenv = Get-DotEnv $envFile

$dataRoot = Get-DataRoot -ServerDir $serverDir -DotEnv $dotenv

if ($ExpectedCommit) {
    try {
        $stamp = Get-Content -LiteralPath (Join-Path $serverDir 'dist\release.json') -Raw -ErrorAction Stop | ConvertFrom-Json
        if ($stamp.commit -ne $ExpectedCommit -or $stamp.dirty -ne $false) { throw 'Stamp mismatch' }
        Check 'installed build' 'PASS' $ExpectedCommit
    } catch {
        Check 'installed build' 'FAIL' 'clean release stamp does not match the expected commit'
    }
    try {
        $apiService = Get-CimInstance Win32_Service -Filter "Name='docflow-api'" -ErrorAction Stop
        $listeners = @(Get-NetTCPConnection -LocalPort ([Uri]$ApiUrl).Port -State Listen -ErrorAction Stop)
        if (-not $apiService.ProcessId -or $listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') {
            throw 'Unexpected API socket'
        }
        $apiProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$($listeners[0].OwningProcess)" -ErrorAction Stop
        if ($apiProcess.ParentProcessId -ne $apiService.ProcessId -or $apiProcess.CommandLine -notmatch 'dist[\\/]index\.js') {
            throw 'Unexpected API process'
        }
        Check 'API listener' 'PASS' 'loopback only, owned by the installed WinSW service'
    } catch {
        Check 'API listener' 'FAIL' 'could not tie the loopback listener to the installed API service'
    }
}

if ($StrictProduction) {
    $repoPrefix = $repo.TrimEnd('\') + '\'
    if (-not $dotenv['DATA_ROOT'] -or -not [IO.Path]::IsPathRooted($dotenv['DATA_ROOT']) -or
        $dataRoot -eq $repo -or $dataRoot.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase) -or
        -not (Test-Path -LiteralPath $dataRoot -PathType Container)) {
        Check 'data configuration' 'FAIL' 'DATA_ROOT must identify an existing absolute directory outside the checkout'
    } else {
        Check 'data configuration' 'PASS' $dataRoot
    }
    try {
        $status = Invoke-NodeJson -Script (Join-Path $serverDir 'scripts\status.mjs') -EnvVars @{
            DATABASE_URL = $dotenv['DATABASE_URL']
            DATA_ROOT = $dataRoot
        }
        if (-not $status.database.reachable -or -not $status.migrations -or
            $status.migrations.appliedCount -eq 0 -or $status.migrations.pending.Count -ne 0 -or
            $status.migrations.unknown -ne 0) {
            throw 'Database unavailable or migrations differ from the release journal.'
        }
        Check 'migrations' 'PASS' "$($status.migrations.appliedCount) applied ($($status.migrations.last))"
    } catch {
        Check 'migrations' 'FAIL' 'Could not verify applied migrations against this release'
    }
    if ($WorkerStartedAfter -ne [datetime]::MinValue) {
        try {
            $beat = Invoke-NodeJson -Script (Join-Path $serverDir 'scripts\worker-status.mjs') -EnvVars @{ DATABASE_URL = $dotenv['DATABASE_URL'] }
            if (-not $ExpectedCommit -or -not $beat -or $beat.version -ne $ExpectedCommit.Substring(0, 7) -or
                $beat.host -ne $env:COMPUTERNAME -or [datetime]$beat.startedAt -lt $WorkerStartedAfter) {
                throw 'Heartbeat mismatch'
            }
            Check 'worker heartbeat' 'PASS' $beat.version
        } catch {
            Check 'worker heartbeat' 'FAIL' 'no fresh heartbeat for this host and commit'
        }
    }
}

# --- clamd -------------------------------------------------------------------
$clamHost = '127.0.0.1'
$clamPort = 3310
if ($dotenv.ContainsKey('CLAMD_HOST') -and $dotenv['CLAMD_HOST']) { $clamHost = $dotenv['CLAMD_HOST'] }
if ($dotenv.ContainsKey('CLAMD_PORT') -and $dotenv['CLAMD_PORT']) { $clamPort = [int]$dotenv['CLAMD_PORT'] }
$client = $null
try {
    $client = New-Object System.Net.Sockets.TcpClient
    $connect = $client.BeginConnect($clamHost, $clamPort, $null, $null)
    if (-not $connect.AsyncWaitHandle.WaitOne(3000)) { throw 'timed out' }
    $client.EndConnect($connect)
    $stream = $client.GetStream()
    # A clamd that accepts the connection and then says nothing would otherwise
    # hang this check for ever - and a health check that can hang is not one.
    $stream.ReadTimeout = 3000
    $stream.WriteTimeout = 3000
    $ping = [System.Text.Encoding]::ASCII.GetBytes("zVERSION`0")
    $stream.Write($ping, 0, $ping.Length)
    $replyData = New-Object System.Text.StringBuilder
    $wait = [Diagnostics.Stopwatch]::StartNew()
    $byte = -1
    while ($replyData.Length -lt 512 -and $wait.ElapsedMilliseconds -lt 3000) {
        $stream.ReadTimeout = [Math]::Max(1, 3000 - $wait.ElapsedMilliseconds)
        $byte = $stream.ReadByte()
        if ($byte -le 0) { break }
        [void]$replyData.Append([char]$byte)
    }
    if ($byte -ne 0) { throw 'Incomplete VERSION reply' }
    $reply = $replyData.ToString().Trim()
} catch {
    $reply = $null
    Check 'clamd' 'FAIL' ('no complete answer on {0}:{1}' -f $clamHost, $clamPort)
} finally {
    if ($client) { $client.Dispose() }
}
if ($null -ne $reply) {
    $parts = $reply -split '/', 3
    $built = [DateTime]::MinValue
    $dateStyles = [Globalization.DateTimeStyles]::AllowWhiteSpaces -bor [Globalization.DateTimeStyles]::AssumeLocal
    if ($parts.Count -eq 3 -and [DateTime]::TryParseExact($parts[2], 'ddd MMM d HH:mm:ss yyyy',
        [Globalization.CultureInfo]::InvariantCulture, $dateStyles, [ref]$built)) {
        $age = [int]((Get-Date) - $built).TotalDays
        if ($age -gt 7) { Check 'clamd' $(if ($StrictProduction) { 'FAIL' } else { 'WARN' }) "$reply - signatures are $age days old (freshclam?)" }
        else { Check 'clamd' 'PASS' "$reply" }
    } elseif ($StrictProduction) {
        Check 'clamd' 'FAIL' 'could not verify signature age'
    } else {
        Check 'clamd' 'PASS' $reply
    }
}

# --- Disk --------------------------------------------------------------------
try {
    $drive = (Get-Item $dataRoot).PSDrive
    $freeGb = [math]::Round($drive.Free / 1GB, 1)
    $totalGb = [math]::Round(($drive.Free + $drive.Used) / 1GB, 1)
    $pct = if ($totalGb -gt 0) { [math]::Round(100 * $drive.Free / ($drive.Free + $drive.Used)) } else { 0 }
    if ($pct -lt 10) { Check 'disk' 'FAIL' "$freeGb GB free of $totalGb GB ($pct%) on $($drive.Name): - clear space now" }
    elseif ($pct -lt 20) { Check 'disk' 'WARN' "$freeGb GB free of $totalGb GB ($pct%)" }
    else { Check 'disk' 'PASS' "$freeGb GB free of $totalGb GB ($pct%) on $($drive.Name):" }
} catch {
    Check 'disk' 'FAIL' "could not read $dataRoot"
}

# --- Last backup -------------------------------------------------------------
try {
    $lastBackup = Invoke-NodeJson -Script (Join-Path $serverDir 'scripts\last-backup.mjs') -EnvVars @{ DATABASE_URL = $dotenv['DATABASE_URL'] } -IgnoreExitCode
    if (-not $lastBackup.lastGoodAt) {
        Check 'backup' 'FAIL' 'no successful backup has ever been recorded'
    } else {
        $hours = [int]((Get-Date).ToUniversalTime() - [datetime]::Parse($lastBackup.lastGoodAt).ToUniversalTime()).TotalHours
        if ($hours -gt 36) { Check 'backup' 'FAIL' "last good backup was $hours hours ago - check the scheduled task" }
        elseif ($lastBackup.lastRunOk -eq $false) { Check 'backup' $(if ($StrictProduction) { 'FAIL' } else { 'WARN' }) "the most recent attempt FAILED; last good was $hours hours ago" }
        else { Check 'backup' 'PASS' "$hours hours ago, $($lastBackup.lastGoodFiles) file(s)" }
    }
} catch {
    Check 'backup' 'FAIL' "could not read backup_runs ($($_.Exception.Message))"
}

Write-Host ''
if ($script:failures -gt 0) {
    Write-Log ("VERIFY FAILED  {0} failure(s), {1} warning(s)" -f $script:failures, $script:warnings)
    exit 1
}
Write-Log ("VERIFY OK  {0} warning(s)" -f $script:warnings)
exit 0
