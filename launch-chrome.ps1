$ErrorActionPreference = 'Stop'
$probe = "fetch('http://localhost:9222/json/version',{signal:AbortSignal.timeout(750)}).then(r=>r.json()).then(r=>{process.exitCode=r.webSocketDebuggerUrl?0:1}).catch(()=>{process.exitCode=1})"
function Test-ChromeEndpoint {
    & node -e $probe
    return $LASTEXITCODE -eq 0
}
if (Test-ChromeEndpoint) {
    Write-Host 'Chrome is already available on port 9222.'
    exit 0
}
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
    if (Test-ChromeEndpoint) {
        Write-Host 'Chrome is ready on port 9222. Keep this window open for the workstation.'
        exit 0
    }
    Start-Sleep -Milliseconds 250
}
throw 'Chrome did not expose port 9222. Check that the project Chrome window started and that the port is free.'
