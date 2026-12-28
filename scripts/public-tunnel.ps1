param(
  [string]$Repo = "",
  [int]$Port = 8080,
  [switch]$SkipDeploy
)

# Expose the local Docker API on a public HTTPS URL, then point the GitHub Pages
# build at it. The quick-tunnel URL is valid only while this tunnel container
# (and the Docker stack) keeps running, so rerun this script after a restart.

$ErrorActionPreference = "Stop"

function Resolve-Repo {
  if ($Repo) { return $Repo }
  $remote = git remote get-url origin
  if ($remote -match "github\.com[:/](.+?)(?:\.git)?$") {
    return $Matches[1]
  }
  throw "Could not detect the GitHub repo. Pass -Repo owner/name."
}

$repoSlug = Resolve-Repo

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  throw "GitHub CLI (gh) is required. Install it from https://cli.github.com/ and run 'gh auth login'."
}
gh auth status *> $null
if ($LASTEXITCODE -ne 0) {
  throw "GitHub CLI is not logged in. Run 'gh auth login' first."
}

try {
  Invoke-RestMethod "http://localhost:$Port/api/healthz" -TimeoutSec 5 | Out-Null
} catch {
  throw "The local API is not healthy on port $Port. Run 'docker compose up -d --build' first."
}

Write-Host "Starting Cloudflare quick tunnel to http://localhost:$Port ..."
docker rm -f commskills-tunnel *> $null
docker run -d --name commskills-tunnel --restart unless-stopped `
  --add-host host.docker.internal:host-gateway `
  cloudflare/cloudflared:latest tunnel --no-autoupdate `
  --url "http://host.docker.internal:$Port" | Out-Null

$url = $null
$logFile = Join-Path $env:TEMP "commskills-tunnel.log"
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 2
  cmd /c "docker logs commskills-tunnel > `"$logFile`" 2>&1"
  $log = Get-Content $logFile -Raw -ErrorAction SilentlyContinue
  $match = [regex]::Match([string]$log, "https://[a-z0-9-]+\.trycloudflare\.com")
  if ($match.Success) {
    $url = $match.Value
    break
  }
}

if (-not $url) {
  throw "Could not read the tunnel URL. Inspect it with: docker logs commskills-tunnel"
}

Write-Host "Tunnel URL: $url"
Write-Host "Waiting for the public API to answer ..."
$healthy = $false
# A newly created quick-tunnel hostname can take up to a minute to propagate DNS.
for ($i = 0; $i -lt 60; $i++) {
  try {
    Invoke-RestMethod "$url/api/healthz" -TimeoutSec 5 | Out-Null
    $healthy = $true
    break
  } catch {
    Start-Sleep -Seconds 2
  }
}
if (-not $healthy) {
  throw "The public API did not become reachable at $url."
}

Write-Host "Saving PUBLIC_API_URL for $repoSlug ..."
gh variable set PUBLIC_API_URL --repo $repoSlug --body $url

if ($SkipDeploy) {
  Write-Host "PUBLIC_API_URL updated. Run the Deploy to GitHub Pages workflow to rebuild."
} else {
  Write-Host "Triggering the GitHub Pages deployment ..."
  gh workflow run deploy-pages.yml --repo $repoSlug --ref main
}

Write-Host ""
Write-Host "Live app: https://$($repoSlug.Split('/')[0].ToLower()).github.io/$($repoSlug.Split('/')[1])/"
Write-Host "Keep this computer running (Docker stack + commskills-tunnel) while you use it."
