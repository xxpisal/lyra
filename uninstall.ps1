param(
	[switch]$PurgeAll
)

$ErrorActionPreference = "Stop"

if ($env:LYRA_PURGE_ALL -eq "1") {
	$PurgeAll = $true
}

$InstallDir = if ($env:LYRA_HOME) { $env:LYRA_HOME } else { Join-Path $HOME ".lyra" }
$BinDir = if ($env:LYRA_BIN_DIR) { $env:LYRA_BIN_DIR } else { Join-Path $HOME ".local\bin" }
$CacheDir = if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "lyra" } else { "" }

# Safety check: never delete empty, drive root, or $HOME.
$ResolvedHome = (Resolve-Path $HOME).Path.TrimEnd("\")
$TrimmedInstall = $InstallDir.TrimEnd("\")
if (-not $TrimmedInstall -or $TrimmedInstall.Length -le 3 -or $TrimmedInstall -ieq $ResolvedHome) {
	Write-Error "Refusing to remove unsafe LYRA_HOME path: '$InstallDir'"
	exit 1
}

foreach ($Name in @("lyra.cmd", "lyra.ps1", "lyra")) {
	$BinPath = Join-Path $BinDir $Name
	if (Test-Path $BinPath) {
		Remove-Item -Force $BinPath
		Write-Host "Removed binary: $BinPath"
	}
}

if (Test-Path $InstallDir) {
	Remove-Item -Recurse -Force $InstallDir
	Write-Host "Removed installation directory and all caches: $InstallDir"
} else {
	Write-Host "Install directory not found at $InstallDir (skipped)"
}

if ($CacheDir -and (Test-Path $CacheDir)) {
	Remove-Item -Recurse -Force $CacheDir
	Write-Host "Removed cache directory: $CacheDir"
}

if ($PurgeAll) {
	$AgentDir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path $HOME ".pi\agent" }
	$HarnessesDir = Join-Path $AgentDir "harnesses"
	$OAuthPath = Join-Path $AgentDir "oauth-providers.json"
	if (Test-Path $HarnessesDir) {
		Remove-Item -Recurse -Force $HarnessesDir
		Write-Host "Removed custom harnesses: $HarnessesDir"
	}
	if (Test-Path $OAuthPath) {
		Remove-Item -Force $OAuthPath
		Write-Host "Removed custom OAuth config: $OAuthPath"
	}
}

Write-Host ""
Write-Host "Lyra has been uninstalled."
