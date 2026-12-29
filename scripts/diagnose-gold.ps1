param(
    [string]$Wow = "C:\Program Files (x86)\World of Warcraft",
    [string]$AppData = ""
)

$ErrorActionPreference = "Stop"

function Get-Indent {
    param([string]$Line)
    if ($Line -match '^([\t ]*)') { return $Matches[1].Length }
    return 0
}

function Format-Copper {
    param($Copper)
    if ($null -eq $Copper) { return "MISSING" }
    $value = [Math]::Max(0, [int64][Math]::Floor([double]$Copper))
    return ("{0}g {1}s {2}c" -f [Math]::Floor($value / 10000), [Math]::Floor(($value % 10000) / 100), ($value % 100))
}

function ConvertTo-NonNegativeInt {
    param($Value)
    if ($null -eq $Value) { return $null }
    $text = ("$Value").Trim().Trim('"')
    if ($text -eq "") { return $null }
    $number = 0.0
    if (-not [double]::TryParse($text, [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$number)) { return $null }
    if ($number -lt 0) { return $null }
    return [int64][Math]::Floor($number)
}

function Get-LuaBraceDelta {
    param([string]$Line)
    $delta = 0
    $inString = $false
    $quote = [char]0
    $escape = $false
    for ($i = 0; $i -lt $Line.Length; $i++) {
        $ch = $Line[$i]
        if ($inString) {
            if ($escape) { $escape = $false }
            elseif ($ch -eq '\') { $escape = $true }
            elseif ($ch -eq $quote) { $inString = $false }
            continue
        }
        if ($ch -eq '"' -or $ch -eq "'") { $inString = $true; $quote = $ch; continue }
        if ($ch -eq '-' -and ($i + 1) -lt $Line.Length -and $Line[$i + 1] -eq '-') { break }
        if ($ch -eq '{') { $delta++ }
        elseif ($ch -eq '}') { $delta-- }
    }
    return $delta
}

# WoW Forever writes SavedVariables with no indentation, so track table depth
# with a small brace scanner instead of relying on leading whitespace.
# Depth 1 = inside SuppleCompanionBridgeDB, depth 2 = inside ["characters"],
# depth 3 = inside one character snapshot (where name/realm/level/money/savedAt live).
function Read-LuaCharacters {
    param([string]$Path)
    $lines = [System.IO.File]::ReadAllLines($Path)
    $snapshots = New-Object System.Collections.ArrayList
    $depth = 0
    $inCharacters = $false
    $inSnapshot = $false
    $currentKey = ""
    $currentFields = $null

    foreach ($rawLine in $lines) {
        $line = $rawLine.Trim()
        if ($line -eq "") { continue }
        $delta = Get-LuaBraceDelta $line

        if (-not $inCharacters -and $depth -eq 1 -and $line -match '^\["characters"\]\s*=\s*\{') {
            $inCharacters = $true
        } elseif ($inCharacters -and -not $inSnapshot -and $depth -eq 2 -and $line -match '^\["(?<key>(?:[^"\\]|\\.)+)"\]\s*=\s*\{\s*$') {
            $inSnapshot = $true
            $currentKey = $Matches['key']
            $currentFields = @{}
        } elseif ($inSnapshot -and $depth -eq 3 -and $delta -eq 0) {
            if ($line -match '^\["(?<key>\w+)"\]\s*=\s*(?<val>.+?),\s*$') {
                $fname = $Matches['key']
                $fval = $Matches['val'].Trim()
                if ($fval -match '^"((?:[^"\\]|\\.)*)"$') { $fval = $Matches[1] }
                if (-not $currentFields.ContainsKey($fname)) { $currentFields[$fname] = $fval }
            }
        }

        $depth += $delta

        if ($inSnapshot -and $depth -lt 3) {
            [void]$snapshots.Add([pscustomobject]@{ Key = $currentKey; Fields = $currentFields; File = $Path })
            $inSnapshot = $false
            $currentFields = $null
        }
        if ($inCharacters -and $depth -lt 2) {
            $inCharacters = $false
            break
        }
    }
    return $snapshots
}

function Find-CacheFile {
    param([string]$Start)
    $candidates = New-Object System.Collections.ArrayList
    if ($Start) {
        if (Test-Path -LiteralPath $Start -PathType Leaf) { [void]$candidates.Add((Resolve-Path -LiteralPath $Start).Path) }
        else {
            [void]$candidates.Add((Join-Path $Start "companion-data-cache.json"))
            [void]$candidates.Add((Join-Path $Start "companion-data.json"))
            [void]$candidates.Add((Join-Path $Start "app-data\companion-data-cache.json"))
            [void]$candidates.Add((Join-Path $Start "app-data\companion-data.json"))
        }
    }
    $repo = Split-Path -Parent $PSScriptRoot
    foreach ($base in @((Get-Location).Path, $repo, (Join-Path $repo "dist"))) {
        [void]$candidates.Add((Join-Path $base "app-data\companion-data-cache.json"))
        [void]$candidates.Add((Join-Path $base "app-data\companion-data.json"))
    }
    [void]$candidates.Add((Join-Path $env:APPDATA "gg.wowforever.companion.remote\companion-data-cache.json"))
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
    }
    return $null
}

Write-Host "=== Supple Companion gold diagnostic (PowerShell) ===" -ForegroundColor Cyan
Write-Host ""

# --- Addon SavedVariables ---
$forever = $Wow
if ((Split-Path $Wow -Leaf) -ne "_forever_") { $forever = Join-Path $Wow "_forever_" }
$snapshotFiles = @()
$accountDir = Join-Path $forever "WTF\Account"
if (Test-Path -LiteralPath $accountDir) {
    $snapshotFiles = @(Get-ChildItem -LiteralPath $accountDir -Recurse -Filter "SuppleCompanionBridge.lua" -File -ErrorAction SilentlyContinue)
}

$snapshots = @()
Write-Host "Addon SavedVariables files:"
if ($snapshotFiles.Count -eq 0) {
    Write-Host "  None found under $accountDir" -ForegroundColor Red
    Write-Host "  Check the WoW folder (-Wow) or log out / /reload in WoW first."
} else {
    foreach ($file in $snapshotFiles) {
        $parsed = @(Read-LuaCharacters -Path $file.FullName)
        Write-Host ("  {0}  (modified {1}, {2} character snapshot(s))" -f $file.FullName, $file.LastWriteTime.ToString("yyyy-MM-dd HH:mm"), $parsed.Count)
        foreach ($snap in $parsed) { $snapshots += $snap }
    }
}

Write-Host ""
Write-Host "Addon snapshots:"
if ($snapshots.Count -eq 0) {
    Write-Host "  No character snapshots parsed." -ForegroundColor Yellow
    if ($snapshotFiles.Count -gt 0) {
        Write-Host "  First lines of $($snapshotFiles[0].FullName):" -ForegroundColor DarkGray
        Get-Content -LiteralPath $snapshotFiles[0].FullName -TotalCount 25 | ForEach-Object { Write-Host ("    " + $_) -ForegroundColor DarkGray }
    }
} else {
    foreach ($snap in $snapshots) {
        $f = $snap.Fields
        $money = $null
        if ($f.ContainsKey("money")) { $money = ConvertTo-NonNegativeInt $f["money"] }
        $savedText = "unknown"
        if ($f.ContainsKey("savedAt")) {
            $savedEpoch = ConvertTo-NonNegativeInt $f["savedAt"]
            if ($null -ne $savedEpoch) { $savedText = [DateTimeOffset]::FromUnixTimeSeconds($savedEpoch).LocalDateTime.ToString("yyyy-MM-dd HH:mm") }
        }
        $goldText = if ($null -eq $money) { "MISSING" } else { Format-Copper $money }
        $extra = ""
        if (-not $f.ContainsKey("money")) { $extra = "  <-- no money field" }
        elseif ($money -eq 0) { $extra = "  <-- money is 0" }
        Write-Host ("  - key=`"{0}`" name=`"{1}`" realm=`"{2}`" level={3} saved={4}  addon gold={5} (money={6}){7}" -f $snap.Key, $f["name"], $f["realm"], $f["level"], $savedText, $goldText, $(if ($f.ContainsKey("money")) { $f["money"] } else { "missing" }), $extra)
    }
}

# --- Companion cache ---
Write-Host ""
$cacheFile = Find-CacheFile -Start $AppData
$companionChars = @()
if (-not $cacheFile) {
    Write-Host "Companion data: not found. Pass -AppData `"<folder containing companion-data-cache.json>`"." -ForegroundColor Yellow
} else {
    Write-Host "Companion data: $cacheFile"
    try {
        $parsedJson = Get-Content -LiteralPath $cacheFile -Raw | ConvertFrom-Json
        $doc = $parsedJson.document
        if ($null -eq $doc) { $doc = $parsedJson }
        if ($doc.characters) { $companionChars = @($doc.characters) }
        foreach ($chr in $companionChars) {
            $cur = $chr.currency
            $curText = "none"
            if ($cur) { $curText = ("{0}g {1}s {2}c" -f $cur.gold, $cur.silver, $cur.copper) }
            Write-Host ("  - {0} [{1}] status={2} level={3} companion gold={4}" -f $chr.name, $chr.faction, $chr.status, $chr.level, $curText)
        }
    } catch {
        Write-Host ("  Could not read companion data: {0}" -f $_.Exception.Message) -ForegroundColor Red
    }
}

# --- Match helper ---
function Find-BestSnapshot {
    param([string]$Name)
    $wanted = $Name.Trim().ToLowerInvariant()
    if ($wanted -eq "") { return $null }
    $wantedFirst = ($wanted -split '\s+')[0]
    $best = $null
    $bestScore = -1
    $bestTs = -1.0
    foreach ($snap in $snapshots) {
        $snapName = ("{0}" -f $snap.Fields["name"]).Trim().ToLowerInvariant()
        if ($snapName -eq "") { continue }
        $first = ($snapName -split '\s+')[0]
        $nameRank = 0
        if ($snapName -eq $wanted) { $nameRank = 2 }
        elseif ($first -eq $wantedFirst) { $nameRank = 1 }
        if ($nameRank -eq 0) { continue }
        $ts = 0.0
        if ($snap.Fields.ContainsKey("savedAt")) {
            $parsedTs = ConvertTo-NonNegativeInt $snap.Fields["savedAt"]
            if ($null -ne $parsedTs) { $ts = [double]$parsedTs }
        }
        $score = $nameRank * 3
        if ($null -eq $best -or $score -gt $bestScore -or ($score -eq $bestScore -and $ts -ge $bestTs)) {
            $best = $snap
            $bestScore = $score
            $bestTs = $ts
        }
    }
    return $best
}

if ($companionChars.Count -gt 0 -and $snapshots.Count -gt 0) {
    Write-Host ""
    Write-Host "Gold comparison (companion vs addon snapshot):"
    $missingMoney = @()
    $zeroMoney = @()
    $mismatch = @()
    $noMatch = @()
    foreach ($chr in $companionChars) {
        $snap = Find-BestSnapshot -Name ("{0}" -f $chr.name)
        $compCopper = 0
        if ($chr.currency) { $compCopper = ([int64]$chr.currency.gold) * 10000 + ([int64]$chr.currency.silver) * 100 + ([int64]$chr.currency.copper) }
        if ($null -eq $snap) {
            $noMatch += $chr.name
            Write-Host ("  NO MATCH  {0} [{1}]  companion gold={2}" -f $chr.name, $chr.faction, (Format-Copper $compCopper)) -ForegroundColor Yellow
            continue
        }
        $moneyRaw = $snap.Fields["money"]
        $addonCopper = $null
        if ($snap.Fields.ContainsKey("money")) { $addonCopper = ConvertTo-NonNegativeInt $moneyRaw }
        if ($null -eq $addonCopper) {
            $missingMoney += $chr.name
            Write-Host ("  ADDON MISSING GOLD  {0} [{1}]  companion gold={2}  addon money=missing" -f $chr.name, $chr.faction, (Format-Copper $compCopper)) -ForegroundColor Yellow
            continue
        }
        if ($addonCopper -eq 0) { $zeroMoney += $chr.name }
        if ($addonCopper -gt 0 -and $compCopper -ne $addonCopper) { $mismatch += $chr.name }
        $flag = ""
        if ($addonCopper -gt 0 -and $compCopper -ne $addonCopper) { $flag = "  <-- companion differs from addon" }
        elseif ($addonCopper -eq 0) { $flag = "  <-- addon money is 0" }
        Write-Host ("  MATCH  {0} [{1}]  companion gold={2}  addon gold={3} (money={4}){5}" -f $chr.name, $chr.faction, (Format-Copper $compCopper), (Format-Copper $addonCopper), $moneyRaw, $flag)
    }

    Write-Host ""
    Write-Host "What this means:"
    if ($noMatch.Count -gt 0) {
        Write-Host ("  * No addon snapshot matched: {0}. Log into those characters with the addon enabled, /reload or log out, then pull." -f ($noMatch -join ", ")) -ForegroundColor Yellow
    }
    if ($missingMoney.Count -gt 0) {
        Write-Host ("  * Snapshot has no money field: {0}. The addon did not capture gold for these characters; log in, /reload or log out, then pull again." -f ($missingMoney -join ", ")) -ForegroundColor Yellow
    }
    if ($zeroMoney.Count -gt 0) {
        Write-Host ("  * Addon saved money = 0 for: {0}. In game on one of them run: /run print(`"money`", GetMoney())" -f ($zeroMoney -join ", ")) -ForegroundColor Yellow
        Write-Host "    If that prints 0/nil/errors the addon cannot read gold on WoW Forever; if it prints a number, the snapshot is stale (log out or /reload first) or the wrong snapshot matched."
    }
    if ($mismatch.Count -gt 0) {
        Write-Host ("  * Addon has gold but companion differs for: {0}. Check that the latest app (v0.4.13+) is running Pull All from Game again." -f ($mismatch -join ", ")) -ForegroundColor Yellow
    }
    if ($noMatch.Count -eq 0 -and $missingMoney.Count -eq 0 -and $zeroMoney.Count -eq 0 -and $mismatch.Count -eq 0) {
        Write-Host "  All matched characters have gold in both the addon snapshot and the companion." -ForegroundColor Green
    }
} elseif ($snapshots.Count -gt 0 -and $companionChars.Count -eq 0) {
    Write-Host ""
    Write-Host "Companion characters were not read; pass -AppData or run near the app-data folder." -ForegroundColor Yellow
}
