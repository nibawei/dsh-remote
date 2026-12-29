# Deploy the dsh-remote edge Worker.
#
# Idempotent: creates the KV namespace on first run (and writes its id back
# into wrangler.jsonc), uploads the secrets, then ships the Worker.
#
# Requires a live Cloudflare login (run `wrangler login` once in a terminal).
# Secrets come from .secrets.production (gitignored); see .dev.vars.example.

$ErrorActionPreference = 'Stop'
$env:WRANGLER_SEND_METRICS = 'false'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
$cli = Join-Path $root 'node_modules\wrangler\wrangler-dist\cli.js'

function Invoke-Wrangler {
    # Not `$Args`: that is a PowerShell automatic variable, and binding to it
    # silently swallows the splat, so wrangler runs with no subcommand at all.
    param([string[]]$WranglerArgs)
    & node $cli @WranglerArgs
    if ($LASTEXITCODE -ne 0) { throw "wrangler $($WranglerArgs -join ' ') failed (exit $LASTEXITCODE)" }
}

# 1. KV namespace — only when the id is still the placeholder.
$configPath = Join-Path $root 'wrangler.jsonc'
$config = Get-Content $configPath -Raw
if ($config -match 'REPLACE_WITH_NAMESPACE_ID') {
    $output = & node $cli kv namespace create STATE 2>&1
    $joined = $output -join "`n"
    $id = [regex]::Match($joined, '"id"\s*:\s*"([a-f0-9]{32})"').Groups[1].Value
    if ($id.Length -ne 32) { throw "could not parse the KV namespace id from: $joined" }
    $config = $config -replace 'REPLACE_WITH_NAMESPACE_ID', $id
    Set-Content -Path $configPath -Value $config -NoNewline -Encoding utf8
    Write-Host "KV namespace id: $id"
} else {
    Write-Host 'KV namespace id already present in wrangler.jsonc'
}

# 2. Secrets ride along with this version; omitted ones are preserved upstream.
if (-not (Test-Path '.secrets.production')) {
    throw '.secrets.production is missing; create it from .dev.vars.example'
}

# 3. Deploy.
Invoke-Wrangler @('deploy', '--secrets-file', '.secrets.production')

Write-Host "`nDeployed. The phone opens: https://dsh-remote.<your-subdomain>.workers.dev"
