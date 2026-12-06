$ErrorActionPreference = 'Stop'
$locations = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
$chrome = $locations | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (!$chrome) { throw 'Google Chrome was not found in the usual installation folders.' }
$profile = Join-Path $PSScriptRoot 'data\chrome-cdp'
New-Item -ItemType Directory -Path $profile -Force | Out-Null
Start-Process -FilePath $chrome -ArgumentList @(
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=9222',
    "--user-data-dir=`"$profile`"",
    '--no-first-run'
) -WindowStyle Normal
for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
        $endpoint = Invoke-RestMethod -Uri 'http://localhost:9222/json/version' -TimeoutSec 1
        if ($endpoint.webSocketDebuggerUrl) {
            Write-Host 'Chrome is ready on port 9222. Keep this window open for the workstation.'
            exit 0
        }
    } catch {
        Start-Sleep -Milliseconds 250
    }
}
throw 'Chrome did not expose port 9222. Check that the project Chrome window started and that the port is free.'
