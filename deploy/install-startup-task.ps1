param([ValidateRange(1, 65535)][int]$Port = 3002, [switch]$PlanOnly)
$ErrorActionPreference = 'Stop'
$taskName = 'Kedster Job Workstation'
$projectRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$scriptPath = Join-Path $PSScriptRoot 'start-workstation.ps1'
$account = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$scriptPath`" -Port $Port -Foreground"
if ($PlanOnly) {
    [pscustomobject]@{task = $taskName; account = $account; port = $Port; trigger = 'At logon'; workingDirectory = $projectRoot} | ConvertTo-Json
    exit 0
}
$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask) {
    $known = @($existingTask.Actions | Where-Object { $_.Arguments -like "*$scriptPath*" -and $_.WorkingDirectory -eq $projectRoot })
    if ($known.Count -ne 1) { throw 'An unrelated task already uses this name. It was left unchanged.' }
}
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $projectRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'Run the local Job Funnel and Workstation on logon; leave employer submission under operator control.' -Force | Out-Null
Get-ScheduledTask -TaskName $taskName | Select-Object TaskName, State
