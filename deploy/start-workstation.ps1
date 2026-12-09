param(
    [ValidateRange(1, 65535)][int]$Port = 3002,
    [switch]$Restart,
    [switch]$Foreground,
    [switch]$PlanOnly
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
. (Join-Path $PSScriptRoot 'workstation-activity.ps1')
$nodeExecutable = (Get-Command node.exe -ErrorAction Stop).Source
$baseUrl = "http://127.0.0.1:$Port"
$listener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
$existingProcess = $null
$backupFailure = $null
if ($listener) {
    $api = Invoke-RestMethod "$baseUrl/api" -TimeoutSec 5
    if ($api.name -ne 'job-apply-bot workstation API') { throw "Port $Port belongs to another application." }
    $processIds = @($listener | Select-Object -ExpandProperty OwningProcess -Unique)
    if ($processIds.Count -ne 1) { throw "Cannot identify one app process on port $Port." }
    $existingProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($processIds[0])"
    if ($existingProcess.Name -ne 'node.exe' -or $existingProcess.CommandLine -notmatch 'server\.mjs') {
        throw 'The listener is not the expected Workstation Node process.'
    }
}
if ($PlanOnly) {
    [pscustomobject]@{action = $(if ($existingProcess) { if ($Restart) {'restart'} else {'already running'} } else {'start'});
        port = $Port; project = $projectRoot; pid = $existingProcess.ProcessId; foreground = [bool]$Foreground} | ConvertTo-Json
    exit 0
}
if ($existingProcess -and !$Restart) {
    Write-Output "Workstation is already running at $baseUrl."
    exit 0
}
if ($existingProcess) {
    $waitUntil = (Get-Date).AddMinutes(15)
    do {
        $state = Invoke-RestMethod "$baseUrl/api/state" -TimeoutSec 5
        $funnel = Invoke-RestMethod "$baseUrl/api/funnel" -TimeoutSec 5
        $active = Test-WorkstationActive -State $state -Funnel $funnel
        if (!$active) { break }
        if ((Get-Date) -ge $waitUntil) { throw 'Active jobs still need the operator. The app was left running.' }
        Write-Output 'Waiting for active Workstation jobs to finish...'
        Start-Sleep -Seconds 2
    } while ($true)
    $currentListener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop
    if (@($currentListener.OwningProcess | Select-Object -Unique).Count -ne 1 -or $currentListener[0].OwningProcess -ne $existingProcess.ProcessId) {
        throw 'The app listener changed; restart cancelled.'
    }
    Stop-Process -Id $existingProcess.ProcessId -ErrorAction Stop
    try {
        Push-Location -LiteralPath $projectRoot
        try {
            & $nodeExecutable --env-file-if-exists=.env (Join-Path $PSScriptRoot 'backup-workstation.mjs') create --project $projectRoot --port $Port
            if ($LASTEXITCODE -ne 0) { throw 'The encrypted snapshot failed; check the backup error above.' }
        } finally { Pop-Location }
    } catch {
        $backupFailure = $_.Exception.Message
        Write-Warning "Backup failed. Restarting the app before reporting the failure. $backupFailure"
    }
}
$env:PORT = [string]$Port
$buildSha = (& git -C $projectRoot rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $buildSha -notmatch '^[a-f0-9]{40}$') { throw 'Cannot identify the project commit.' }
$runtimeEdits = @(& git -C $projectRoot status --porcelain --untracked-files=normal -- '*.mjs' 'public' 'deploy' 'package.json' 'package-lock.json')
if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect the runtime working tree.' }
$env:WORKSTATION_BUILD_SHA = $(if ($runtimeEdits.Count -eq 0) { $buildSha } else { $null })
if ($Foreground) {
    if ($backupFailure) { Write-Warning $backupFailure }
    Push-Location -LiteralPath $projectRoot
    try { & $nodeExecutable --env-file-if-exists=.env server.mjs; $appExit = $LASTEXITCODE }
    finally { Pop-Location }
    exit $appExit
}
$logDirectory = Join-Path $projectRoot 'data'
New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$process = Start-Process -FilePath $nodeExecutable -ArgumentList @('--env-file-if-exists=.env', 'server.mjs') -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $logDirectory "workstation-$stamp.log") -RedirectStandardError (Join-Path $logDirectory "workstation-$stamp.err.log")
for ($attempt = 0; $attempt -lt 40; $attempt++) {
    if ($process.HasExited) { throw "Workstation exited during startup. See data/workstation-$stamp.err.log." }
    try {
        $health = Invoke-RestMethod "$baseUrl/api/health" -TimeoutSec 2
        if ($health.status -eq 'ok' -and $health.pid -eq $process.Id) {
            [pscustomobject]@{url = $baseUrl; pid = $process.Id; status = $health.status; buildSha = $health.buildSha} | ConvertTo-Json
            if ($backupFailure) { throw "The app restarted, but its backup failed: $backupFailure" }
            exit 0
        }
    } catch { if ($backupFailure -and $_.Exception.Message -like 'The app restarted*') { throw } }
    Start-Sleep -Milliseconds 250
}
throw 'Workstation did not become healthy. Check its startup logs.'
