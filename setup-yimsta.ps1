$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$templatePath = Join-Path $root '.env.example'
$envPath = Join-Path $root '.env'

if (Test-Path -LiteralPath $envPath) {
    Write-Host '[INFO] .env already exists. It will not be changed.' -ForegroundColor Cyan
    exit 0
}
if (-not (Test-Path -LiteralPath $templatePath)) {
    throw '.env.example was not found. Cannot create the production environment.'
}

Write-Host ''
Write-Host 'YIMSTA FIRST-TIME ENVIRONMENT SETUP' -ForegroundColor Cyan
Write-Host 'Enter the public URL of the separately hosted Yimsta frontend (the URL users open in their browser).'
Write-Host 'Example: https://app.yimly.robinhort.link'
Write-Host 'Local access (localhost) will also be enabled.'
Write-Host ''

do {
    $enteredUrl = (Read-Host 'Public frontend APP_ORIGIN URL').Trim()
    $parsedUri = $null
    $valid = [System.Uri]::TryCreate($enteredUrl, [System.UriKind]::Absolute, [ref]$parsedUri)
    $valid = $valid -and ($parsedUri.Scheme -in @('http', 'https'))
    $valid = $valid -and (-not [string]::IsNullOrWhiteSpace($parsedUri.Host))
    $valid = $valid -and [string]::IsNullOrEmpty($parsedUri.UserInfo)
    $valid = $valid -and ($parsedUri.AbsolutePath -eq '/')
    $valid = $valid -and [string]::IsNullOrEmpty($parsedUri.Query)
    $valid = $valid -and [string]::IsNullOrEmpty($parsedUri.Fragment)
    if (-not $valid) {
        Write-Host 'Enter the frontend origin (http:// or https://) with no path, query, or credentials.' -ForegroundColor Yellow
        Write-Host 'Example: https://app.yimly.robinhort.link'
    }
} until ($valid)

$publicOrigin = $parsedUri.GetLeftPart([System.UriPartial]::Authority).TrimEnd('/')
$origins = @(
    $publicOrigin
    'http://localhost'
    'http://127.0.0.1'
    'http://localhost:5173'
    'http://127.0.0.1:5173'
) | Select-Object -Unique
$appOrigin = $origins -join ','

function New-Secret {
    param([int]$Bytes = 32)
    $buffer = New-Object byte[] $Bytes
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($buffer) } finally { $rng.Dispose() }
    return ([System.BitConverter]::ToString($buffer) -replace '-', '').ToLowerInvariant()
}

$content = [System.IO.File]::ReadAllText($templatePath)
$requiredKeys = @('APP_ORIGIN', 'JWT_SECRET', 'GUEST_JWT_SECRET', 'POSTGRES_PASSWORD')
foreach ($key in $requiredKeys) {
    if ($content -notmatch "(?m)^$key=") {
        throw "The .env.example template is missing required key: $key"
    }
}

$content = [regex]::Replace($content, '(?m)^APP_ORIGIN=.*$', "APP_ORIGIN=$appOrigin")
$content = [regex]::Replace($content, '(?m)^JWT_SECRET=.*$', "JWT_SECRET=$(New-Secret)")
$content = [regex]::Replace($content, '(?m)^GUEST_JWT_SECRET=.*$', "GUEST_JWT_SECRET=$(New-Secret)")
$content = [regex]::Replace($content, '(?m)^POSTGRES_PASSWORD=.*$', "POSTGRES_PASSWORD=$(New-Secret)")

if ($content -match '(?m)^([A-Z0-9_]*(?:SECRET|PASSWORD))=replace-') {
    throw 'A placeholder secret remains in the generated environment. No .env was written.'
}

# CreateNew prevents overwriting an existing .env, including during a concurrent first run.
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$stream = [System.IO.File]::Open($envPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
try {
    $writer = New-Object System.IO.StreamWriter($stream, $utf8NoBom)
    try { $writer.Write($content) } finally { $writer.Dispose() }
} catch {
    if (Test-Path -LiteralPath $envPath) { Remove-Item -LiteralPath $envPath -Force }
    throw
}

Write-Host ''
Write-Host '[OK] Created .env with unique secrets.' -ForegroundColor Green
Write-Host "[OK] APP_ORIGIN includes: $appOrigin" -ForegroundColor Green
Write-Host '[INFO] Local origins are included. Keep .env private; it is gitignored.' -ForegroundColor Cyan
