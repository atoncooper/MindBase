#!/usr/bin/env pwsh
<#
.SYNOPSIS
Run one app-cloud bench scenario (load | stress | concurrency) with JMeter 5.6.3
and enforce SLOs through analyze.py.

.DESCRIPTION
Defaults come from bench.properties next to this script; explicit parameters
override them. Results go to bench/results/<scenario>-<timestamp>/ unless
-ResultDir is given (it must be new or empty):
  results.jtl   raw JMeter CSV samples (analyzed by analyze.py)
  jmeter.log    JMeter run log
  html/         JMeter HTML dashboard (index.html)
  summary.txt   analyzer output

.EXAMPLES
  ./run.ps1 -Scenario load
  ./run.ps1 -Scenario load -Port 18007
  ./run.ps1 -Scenario stress -Port 18007 -Threads 200 -Ramp 180 -Duration 300
  ./run.ps1 -Scenario concurrency -Port 18007 -UploadUid 10002
  ./run.ps1 -Scenario media -Port 18007
  ./run.ps1 -Scenario journey -Port 18007
  ./run.ps1 -Scenario load -Protocol https -Truststore C:\certs\dev-truststore.p12 -TruststorePassword changeit
#>
[CmdletBinding()]
param(
    [ValidateSet("load", "stress", "concurrency", "media", "journey")]
    [string]$Scenario = "load",
    [Alias("Host")]
    [string]$HostName = "",
    [int]$Port = -1,
    [string]$Protocol = "",
    [int]$Threads = -1,
    [int]$Ramp = -1,
    [int]$Duration = -1,
    [string]$UidsFile = "",
    [string]$Truststore = "",
    [string]$TruststorePassword = "",
    [string]$TruststoreType = "",
    [string]$ResultDir = "",
    [int]$QuotaUid = -1,
    [int]$UploadUid = -1,
    [int]$QuotaThreads = -1,
    [int]$QuotaRounds = -1,
    [int]$UploadThreads = -1,
    [int]$UploadRounds = -1,
    [int]$UploadCap = -1,
    [int]$UploadFileSize = -1,
    [int]$MediaUid = -1,
    [int]$JourneyUid = -1,
    [string]$HlsBaseUrl = "",
    [int]$HlsMaxPolls = -1,
    [double]$ErrorRateMax = -1,
    [double]$P95MaxMs = -1,
    [double]$LabelP95MaxMs = -1,
    [double]$P99MaxMs = -1,
    [double]$BucketSeconds = -1,
    [switch]$NoAnalyze,
    [string]$Jmeter = "",
    [string]$Python = ""
)

$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$propsPath = Join-Path $here "bench.properties"
if (-not (Test-Path -LiteralPath $propsPath)) { throw "bench.properties not found: $propsPath" }
$plan = Join-Path $here ($Scenario + ".jmx")
if (-not (Test-Path -LiteralPath $plan)) { throw "plan not found: $plan" }

# ── load bench.properties (simple key=value; # comments) ─────────────
$props = @{}
foreach ($line in Get-Content -LiteralPath $propsPath) {
    $t = $line.Trim()
    if ($t.Length -eq 0 -or $t.StartsWith("#")) { continue }
    $eq = $t.IndexOf("=")
    if ($eq -lt 1) { continue }
    $props[$t.Substring(0, $eq).Trim()] = $t.Substring($eq + 1).Trim()
}
function Get-Prop {
    param([string]$Key, [string]$Default)
    if ($props.ContainsKey($Key) -and -not [string]::IsNullOrWhiteSpace($props[$Key])) { return $props[$Key] }
    return $Default
}
function Resolve-InputPath {
    param([string]$PathValue, [string]$What)
    $p = $PathValue
    if (-not [IO.Path]::IsPathRooted($p)) {
        $fromCwd = Join-Path (Get-Location).Path $p
        if (Test-Path -LiteralPath $fromCwd) { $p = $fromCwd } else { $p = Join-Path $here $p }
    }
    $p = [IO.Path]::GetFullPath($p)
    if (-not (Test-Path -LiteralPath $p)) { throw "$What not found: $p" }
    return $p
}

# ── target + analyzer thresholds ────────────────────────────────────
if ([string]::IsNullOrWhiteSpace($HostName)) { $HostName = Get-Prop "host" "127.0.0.1" }
if ($Port -lt 0) { $Port = [int](Get-Prop "port" "8007") }
if ([string]::IsNullOrWhiteSpace($Protocol)) { $Protocol = Get-Prop "protocol" "http" }
if ($Protocol -notin @("http", "https")) { throw "Protocol must be http or https (got '$Protocol')" }
if ($Port -lt 1 -or $Port -gt 65535) { throw "Port out of range: $Port" }

if ($ErrorRateMax -lt 0) { $ErrorRateMax = [double](Get-Prop "errorRateMax" "0.01") }
if ($P95MaxMs -lt 0) { $P95MaxMs = [double](Get-Prop "p95MaxMs" "2000") }
if ($LabelP95MaxMs -lt 0) { $LabelP95MaxMs = [double](Get-Prop "labelP95MaxMs" ([string]$P95MaxMs)) }
if ($P99MaxMs -lt 0) { $P99MaxMs = [double](Get-Prop "p99MaxMs" "5000") }
if ($BucketSeconds -lt 0) { $BucketSeconds = [double](Get-Prop "bucketSeconds" "15") }

# ── scenario shape ──────────────────────────────────────────────────
$jmeterProps = @()
if ($Scenario -eq "load" -or $Scenario -eq "stress") {
    $defThreads = if ($Scenario -eq "load") { 20 } else { 200 }
    $defRamp = if ($Scenario -eq "load") { 10 } else { 180 }
    $defDuration = if ($Scenario -eq "load") { 60 } else { 300 }
    if ($Threads -lt 0) { $Threads = [int](Get-Prop ($Scenario + "Threads") ([string]$defThreads)) }
    if ($Ramp -lt 0) { $Ramp = [int](Get-Prop ($Scenario + "Ramp") ([string]$defRamp)) }
    if ($Duration -lt 0) { $Duration = [int](Get-Prop ($Scenario + "Duration") ([string]$defDuration)) }
    if ($Threads -lt 1) { throw "Threads must be >= 1" }
    if ($Ramp -lt 0) { throw "Ramp must be >= 0" }
    if ($Duration -lt 1) { throw "Duration must be >= 1 second" }
    if ($Scenario -eq "stress" -and $Duration -le $Ramp) {
        Write-Warning "stress duration ($Duration s) <= ramp ($Ramp s): there is no plateau at peak threads; consider -Duration greater than -Ramp."
    }

    if ([string]::IsNullOrWhiteSpace($UidsFile)) {
        $UidsFile = Join-Path $here (Get-Prop "uidsFile" "seed/uids.csv")
    }
    $UidsFile = Resolve-InputPath $UidsFile "uids file"
    $jmeterProps += "-J$($Scenario)Threads=$Threads"
    $jmeterProps += "-J$($Scenario)Ramp=$Ramp"
    $jmeterProps += "-J$($Scenario)Duration=$Duration"
    $jmeterProps += "-JuidsFile=$UidsFile"
    $shapeText = "threads=$Threads ramp=$($Ramp)s duration=$($Duration)s uidsFile=$UidsFile"
} elseif ($Scenario -eq "concurrency") {
    if ($Ramp -ge 0 -or $Duration -ge 0) {
        Write-Warning "-Ramp/-Duration do not apply to the concurrency scenario (synchronized fixed loops); ignored."
    }
    if ($QuotaThreads -lt 0) {
        if ($Threads -ge 0) { $QuotaThreads = $Threads } else { $QuotaThreads = [int](Get-Prop "quotaThreads" "30") }
    }
    if ($QuotaRounds -lt 0) { $QuotaRounds = [int](Get-Prop "quotaRounds" "3") }
    if ($UploadThreads -lt 0) { $UploadThreads = [int](Get-Prop "uploadThreads" "12") }
    if ($UploadRounds -lt 0) { $UploadRounds = [int](Get-Prop "uploadRounds" "1") }
    if ($QuotaUid -lt 0) { $QuotaUid = [int](Get-Prop "quotaUid" "10001") }
    if ($UploadUid -lt 0) { $UploadUid = [int](Get-Prop "uploadUid" "10002") }
    if ($UploadFileSize -lt 0) { $UploadFileSize = [int](Get-Prop "uploadFileSize" "1048576") }
    if ($UploadCap -lt 0) { $UploadCap = [int](Get-Prop "uploadCap" "5") }
    if ($QuotaThreads -lt 2) { throw "QuotaThreads must be >= 2 so the barrier can synchronize" }
    if ($QuotaRounds -lt 1) { throw "QuotaRounds must be >= 1" }
    if ($UploadThreads -lt 1) { throw "UploadThreads must be >= 1" }
    if ($UploadRounds -lt 1) { throw "UploadRounds must be >= 1" }
    if ($UploadFileSize -lt 1) { throw "UploadFileSize must be >= 1 byte" }
    $jmeterProps += "-JquotaThreads=$QuotaThreads"
    $jmeterProps += "-JquotaRounds=$QuotaRounds"
    $jmeterProps += "-JuploadThreads=$UploadThreads"
    $jmeterProps += "-JuploadRounds=$UploadRounds"
    $jmeterProps += "-JquotaUid=$QuotaUid"
    $jmeterProps += "-JuploadUid=$UploadUid"
    $jmeterProps += "-JuploadFileSize=$UploadFileSize"
    $shapeText = "quota: uid=$QuotaUid threads=$QuotaThreads rounds=$QuotaRounds | upload: uid=$UploadUid threads=$UploadThreads rounds=$UploadRounds fileSize=$UploadFileSize cap=$UploadCap"
} else {
    # media | journey: sequential lifecycle scenarios (fixed 1 thread x 1 loop)
    if ($Threads -ge 0 -or $Ramp -ge 0 -or $Duration -ge 0) {
        Write-Warning "-Threads/-Ramp/-Duration do not apply to the $Scenario scenario (fixed 1 thread x 1 loop); ignored."
    }
    $videoProp = Get-Prop "mediaVideoAsset" "assets/sample.mp4"
    if (-not [IO.Path]::IsPathRooted($videoProp)) { $videoProp = Join-Path $here $videoProp }
    $mediaVideoAsset = Resolve-InputPath $videoProp "media video asset"
    if ($Scenario -eq "media") {
        if ($MediaUid -lt 0) { $MediaUid = [int](Get-Prop "mediaUid" "10102") }
        if ($MediaUid -lt 1) { throw "MediaUid must be a positive integer" }
        if ([string]::IsNullOrWhiteSpace($HlsBaseUrl)) { $HlsBaseUrl = Get-Prop "hlsBaseUrl" "http://127.0.0.1:19000/drive-videos" }
        $HlsBaseUrl = $HlsBaseUrl.TrimEnd("/")
        if ($HlsMaxPolls -lt 0) { $HlsMaxPolls = [int](Get-Prop "hlsMaxPolls" "120") }
        if ($HlsMaxPolls -lt 1) { throw "HlsMaxPolls must be >= 1" }
        $docProp = Get-Prop "mediaDocAsset" "assets/sample.txt"
        if (-not [IO.Path]::IsPathRooted($docProp)) { $docProp = Join-Path $here $docProp }
        $mediaDocAsset = Resolve-InputPath $docProp "media doc asset"
        $jmeterProps += "-JmediaUid=$MediaUid"
        $jmeterProps += "-JhlsBaseUrl=$HlsBaseUrl"
        $jmeterProps += "-JhlsMaxPolls=$HlsMaxPolls"
        $jmeterProps += "-JmediaVideoAsset=$mediaVideoAsset"
        $jmeterProps += "-JmediaDocAsset=$mediaDocAsset"
        $shapeText = "media: uid=$MediaUid hlsBaseUrl=$HlsBaseUrl hlsMaxPolls=$HlsMaxPolls videoAsset=$mediaVideoAsset docAsset=$mediaDocAsset"
    } else {
        if ($JourneyUid -lt 0) { $JourneyUid = [int](Get-Prop "journeyUid" "10101") }
        if ($JourneyUid -lt 1) { throw "JourneyUid must be a positive integer" }
        $noteProp = Get-Prop "journeyNoteAsset" "assets/journey-note.md"
        if (-not [IO.Path]::IsPathRooted($noteProp)) { $noteProp = Join-Path $here $noteProp }
        $journeyNoteAsset = Resolve-InputPath $noteProp "journey note asset"
        $jmeterProps += "-JjourneyUid=$JourneyUid"
        $jmeterProps += "-JmediaVideoAsset=$mediaVideoAsset"
        $jmeterProps += "-JjourneyNoteAsset=$journeyNoteAsset"
        $shapeText = "journey: uid=$JourneyUid videoAsset=$mediaVideoAsset noteAsset=$journeyNoteAsset"
    }
}

# ── optional truststore (self-signed dev TLS) ───────────────────────
if ([string]::IsNullOrWhiteSpace($Truststore) -and $env:BENCH_TRUSTSTORE) { $Truststore = $env:BENCH_TRUSTSTORE }
if ([string]::IsNullOrWhiteSpace($TruststorePassword)) {
    if ($env:BENCH_TRUSTSTORE_PASSWORD) { $TruststorePassword = $env:BENCH_TRUSTSTORE_PASSWORD } else { $TruststorePassword = "changeit" }
}
if ([string]::IsNullOrWhiteSpace($TruststoreType) -and $env:BENCH_TRUSTSTORE_TYPE) { $TruststoreType = $env:BENCH_TRUSTSTORE_TYPE }
$trustArgs = @()
if (-not [string]::IsNullOrWhiteSpace($Truststore)) {
    $Truststore = Resolve-InputPath $Truststore "truststore"
    $trustArgs += "-Djavax.net.ssl.trustStore=$Truststore"
    $trustArgs += "-Djavax.net.ssl.trustStorePassword=$TruststorePassword"
    if (-not [string]::IsNullOrWhiteSpace($TruststoreType)) { $trustArgs += "-Djavax.net.ssl.trustStoreType=$TruststoreType" }
}

# ── result directory (fresh or empty) ───────────────────────────────
if ([string]::IsNullOrWhiteSpace($ResultDir)) {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $ResultDir = Join-Path $here ("results/" + $Scenario + "-" + $stamp)
} elseif (-not [IO.Path]::IsPathRooted($ResultDir)) {
    $ResultDir = [IO.Path]::GetFullPath((Join-Path (Get-Location).Path $ResultDir))
}
if (Test-Path -LiteralPath $ResultDir) {
    if (@(Get-ChildItem -LiteralPath $ResultDir -Force).Count -gt 0) {
        throw "Result directory exists and is not empty: $ResultDir (pass a fresh -ResultDir)"
    }
} else {
    New-Item -ItemType Directory -Force -Path $ResultDir | Out-Null
}
$ResultDir = [IO.Path]::GetFullPath($ResultDir)
$jtl = Join-Path $ResultDir "results.jtl"
$logPath = Join-Path $ResultDir "jmeter.log"
$reportDir = Join-Path $ResultDir "html"
$summaryPath = Join-Path $ResultDir "summary.txt"

# ── executables ─────────────────────────────────────────────────────
if ([string]::IsNullOrWhiteSpace($Jmeter)) {
    if ($env:BENCH_JMETER) { $Jmeter = $env:BENCH_JMETER } else { $Jmeter = "jmeter" }
}
if (-not (Get-Command $Jmeter -ErrorAction SilentlyContinue) -and -not (Test-Path -LiteralPath $Jmeter)) {
    throw "JMeter executable not found: $Jmeter (pass -Jmeter <path> or set BENCH_JMETER)"
}
if ([string]::IsNullOrWhiteSpace($Python)) {
    if ($env:BENCH_PYTHON) { $Python = $env:BENCH_PYTHON } elseif ($env:PYTHON) { $Python = $env:PYTHON } else { $Python = "python" }
}
if (-not $NoAnalyze -and -not (Get-Command $Python -ErrorAction SilentlyContinue)) {
    throw "Python 3 executable not found: $Python (pass -Python <path> or set BENCH_PYTHON)"
}

# ── run JMeter ──────────────────────────────────────────────────────
$jmeterArgs = @(
    "-n", "-t", $plan, "-q", $propsPath,
    "-l", $jtl, "-j", $logPath, "-e", "-o", $reportDir,
    "-Jhost=$HostName", "-Jport=$Port", "-Jprotocol=$Protocol"
) + $jmeterProps + $trustArgs

Write-Host "app-cloud bench: scenario=$Scenario target=$($Protocol)://$($HostName):$($Port)"
Write-Host "  $shapeText"
Write-Host "  result dir: $ResultDir"
if ($Protocol -eq "https" -and $trustArgs.Count -eq 0) {
    Write-Host "  note: HTTPS without -Truststore/BENCH_TRUSTSTORE uses the JVM default truststore; self-signed dev certs need a truststore."
}
& $Jmeter @jmeterArgs
$jmeterCode = $LASTEXITCODE
if ($jmeterCode -ne 0 -and -not (Test-Path -LiteralPath $jtl)) {
    Write-Host "JMeter failed with exit code $jmeterCode; see $logPath"
    exit $jmeterCode
}
if ($jmeterCode -ne 0) {
    Write-Warning "JMeter exited with code $jmeterCode; analyzing the JTL it produced (see $logPath)."
}
Write-Host "JMeter JTL: $jtl"
Write-Host "JMeter HTML report: $(Join-Path $reportDir 'index.html')"

if ($NoAnalyze) {
    Write-Host "Analyzer skipped (-NoAnalyze)."
    exit 0
}

# ── analyze + enforce thresholds ────────────────────────────────────
$analyzerArgs = @(
    (Join-Path $here "analyze.py"),
    "--jtl", $jtl,
    "--scenario", $Scenario,
    "--error-rate-max", ([string]$ErrorRateMax),
    "--p95-max-ms", ([string]$P95MaxMs),
    "--label-p95-max-ms", ([string]$LabelP95MaxMs),
    "--p99-max-ms", ([string]$P99MaxMs),
    "--bucket-seconds", ([string]$BucketSeconds)
)
if ($Scenario -eq "concurrency" -and $UploadCap -gt 0) {
    $analyzerArgs += @("--upload-cap", ([string]$UploadCap))
}
$output = & $Python @analyzerArgs 2>&1
$analyzeCode = $LASTEXITCODE
$lines = @($output | ForEach-Object { $_.ToString() })
$lines | ForEach-Object { Write-Host $_ }
Set-Content -LiteralPath $summaryPath -Value $lines -Encoding utf8
Write-Host "Analyzer summary: $summaryPath"
if ($analyzeCode -eq 0) {
    Write-Host "RESULT: PASS (bench scenario $Scenario)"
} else {
    Write-Host "RESULT: FAIL / ERROR (analyzer exit $analyzeCode; bench scenario $Scenario)"
}
exit $analyzeCode
