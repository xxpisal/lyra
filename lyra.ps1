$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$modelDataDir = Join-Path $scriptDir "packages\ai\src\providers\data"

if (-not (Test-Path $modelDataDir)) {
	Write-Host "Hydrating Lyra model catalog data (first run)..."
	& npm --prefix (Join-Path $scriptDir "packages\ai") run hydrate-model-data | Out-Null
	if ($LASTEXITCODE -ne 0) {
		exit $LASTEXITCODE
	}
}

# --import takes a module specifier, so pass the resolver as a file URL (Windows paths are not specifiers).
$resolverUrl = ([System.Uri](Join-Path $scriptDir "packages\coding-agent\src\experimental\source-resolver.ts")).AbsoluteUri
$cliPath = Join-Path $scriptDir "packages\super-harness\src\cli.ts"

& node --import $resolverUrl $cliPath @args
if ($LASTEXITCODE -ne 0) {
	exit $LASTEXITCODE
}
