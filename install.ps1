$ErrorActionPreference = "Stop"

$RepoUrl = if ($env:LYRA_REPO_URL) { $env:LYRA_REPO_URL } else { "https://github.com/xxpisal/lyra.git" }
$InstallDir = if ($env:LYRA_HOME) { $env:LYRA_HOME } else { Join-Path $HOME ".lyra" }
$BinDir = if ($env:LYRA_BIN_DIR) { $env:LYRA_BIN_DIR } else { Join-Path $HOME ".local\bin" }

$Esc = [char]27
$Block = [string][char]0x25A0
$Pink = "$Esc[38;2;255;77;148m"
$DimBar = "$Esc[38;2;68;74;92m"
$Muted = "$Esc[38;2;140;148;166m"
$White = "$Esc[97m"
$Reset = "$Esc[0m"
$BarWidth = 40

function Draw-Progress([int]$Pct) {
	$filled = [math]::Floor($Pct * $BarWidth / 100)
	$empty = $BarWidth - $filled
	$barFilled = $Block * $filled
	$barEmpty = $Block * $empty
	Write-Host -NoNewline "`r$Pink$barFilled$DimBar$barEmpty $Pink$("{0,3}" -f $Pct)%$Reset"
}

function Invoke-Quiet([string]$Exe, [string[]]$ArgList) {
	$prev = $ErrorActionPreference
	$ErrorActionPreference = "Continue"
	try {
		$output = & $Exe @ArgList 2>&1
		$code = $LASTEXITCODE
	} finally {
		$ErrorActionPreference = $prev
	}
	if ($code -ne 0) {
		Write-Host ""
		if ($output) { $output | ForEach-Object { Write-Host $_ } }
		exit $code
	}
}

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
	# npm can rewrite package-lock.json; that blocks the next fast-forward.
	& git -C $InstallDir diff --quiet HEAD -- package-lock.json
	if ($LASTEXITCODE -eq 1) {
		Invoke-Quiet "git" @("-C", $InstallDir, "checkout", "HEAD", "--", "package-lock.json")
	} elseif ($LASTEXITCODE -ne 0) {
		Write-Error "Failed to check package-lock.json in $InstallDir."
		exit $LASTEXITCODE
	}
	Invoke-Quiet "git" @("-C", $InstallDir, "pull", "--ff-only")
} else {
	Invoke-Quiet "git" @("clone", "--depth", "1", $RepoUrl, $InstallDir)
}

$PkgPath = Join-Path $InstallDir "packages\super-harness\package.json"
$LyraVer = (Get-Content $PkgPath -Raw | ConvertFrom-Json).version

Write-Host ""
Write-Host "${Muted}Installing ${White}Lyra ${Muted}version: ${White}$LyraVer${Reset}"
Draw-Progress 20

Invoke-Quiet "npm" @("--prefix", $InstallDir, "ci", "--ignore-scripts")
Draw-Progress 75

Invoke-Quiet "npm" @("--prefix", (Join-Path $InstallDir "packages\ai"), "run", "hydrate-model-data")
Draw-Progress 95

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$ShimPath = Join-Path $BinDir "lyra.cmd"
$ShimContent = "@echo off`r`nsetlocal`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$InstallDir\lyra.ps1`" %*`r`nexit /b %ERRORLEVEL%`r`n"
Set-Content -Path $ShimPath -Value $ShimContent -Encoding ASCII

Draw-Progress 100
Write-Host ""

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$PathEntries = if ($UserPath) { $UserPath.Split(";") | Where-Object { $_ -ne "" } } else { @() }
if ($PathEntries -notcontains $BinDir) {
	$NewUserPath = (@($BinDir) + $PathEntries) -join ";"
	[Environment]::SetEnvironmentVariable("Path", $NewUserPath, "User")
	$env:Path = "$BinDir;$env:Path"
	Write-Host "${Muted}Successfully added ${White}lyra ${Muted}to ${White}User PATH${Reset}"
}
