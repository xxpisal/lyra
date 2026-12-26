$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:LYRA_REPO_URL) { $env:LYRA_REPO_URL } else { "https://github.com/xxpisal/lyra.git" }
$InstallDir = if ($env:LYRA_HOME) { $env:LYRA_HOME } else { Join-Path $HOME ".lyra" }
$BinDir = if ($env:LYRA_BIN_DIR) { $env:LYRA_BIN_DIR } else { Join-Path $HOME ".local\bin" }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
	Write-Error "git is required to install Lyra. Install Git for Windows and retry."
	exit 1
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
	Write-Error "Node.js >= 22.19.0 is required to install Lyra. Install Node.js and retry."
	exit 1
}

& node -e "const [maj, min] = process.versions.node.split('.').map(Number); process.exit(maj > 22 || (maj === 22 && min >= 19) ? 0 : 1);"
if ($LASTEXITCODE -ne 0) {
	$ver = & node -v
	Write-Error "Node.js >= 22.19.0 is required (found $ver)."
	exit 1
}

if (Test-Path (Join-Path $InstallDir ".git")) {
	Write-Host "Updating Lyra in $InstallDir..."
	& git -C $InstallDir pull --ff-only
	if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} else {
	Write-Host "Cloning Lyra into $InstallDir..."
	& git clone --depth 1 $RepoUrl $InstallDir
	if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "Installing dependencies..."
& npm --prefix $InstallDir install --ignore-scripts
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "Hydrating provider model data..."
& npm --prefix (Join-Path $InstallDir "packages\ai") run hydrate-model-data
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$ShimPath = Join-Path $BinDir "lyra.cmd"
$ShimContent = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$InstallDir\lyra.ps1`" %*`r`nexit /b %ERRORLEVEL%`r`n"
Set-Content -Path $ShimPath -Value $ShimContent -Encoding ASCII

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$PathEntries = if ($UserPath) { $UserPath.Split(";") | Where-Object { $_ -ne "" } } else { @() }
if ($PathEntries -notcontains $BinDir) {
	$NewUserPath = (@($BinDir) + $PathEntries) -join ";"
	[Environment]::SetEnvironmentVariable("Path", $NewUserPath, "User")
	$env:Path = "$BinDir;$env:Path"
	Write-Host "Added $BinDir to your User PATH (restart open terminals if needed)."
}

$Version = & $ShimPath --version
Write-Host ""
Write-Host "Installed: $Version"
Write-Host "Binary:    $ShimPath"
Write-Host ""
Write-Host "Run 'lyra' inside any project, then use /login to connect your AI provider."
