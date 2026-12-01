$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$localDir = Join-Path $root '.local'
$port = 2801
$origin = "http://127.0.0.1:$port"
$entry = Join-Path $root 'server\start.mjs'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$arguments = '"--env-file={0}" "{1}"' -f (Join-Path $root '.env'), $entry

function Get-ListenerId {
    $ids = @(Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq $port |
        Select-Object -ExpandProperty OwningProcess -Unique)
    if ($ids.Count -gt 1) { throw "Multiple processes listen on port $port." }
    if ($ids.Count) { return $ids[0] }
}

function Get-Health {
    Invoke-RestMethod "$origin/api/health" -TimeoutSec 3
}

function Test-EntryPoints {
    $homePage = Invoke-WebRequest "$origin/index.html" -UseBasicParsing -TimeoutSec 5
    $statement = Invoke-WebRequest "$origin/statement.html" -UseBasicParsing -TimeoutSec 5
    if ($homePage.StatusCode -ne 200 -or $statement.Content -notmatch 'src="scripts/public-statement\.mjs"') {
        throw 'The application entry pages did not pass verification.'
    }
    $null = Invoke-WebRequest "$origin/scripts/public-statement.mjs" -UseBasicParsing -TimeoutSec 5
    # An invalid currency pair exercises the public route without a network quote.
    try {
        $null = Invoke-WebRequest "$origin/api/exchange-rate?date=2025-11-14&from=USD&to=USD" -UseBasicParsing -TimeoutSec 5
    } catch {
        if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 400) { return }
        throw
    }
    throw 'The exchange-rate route accepted an invalid currency pair.'
}

Push-Location -LiteralPath $root
try {
    # A second launcher must not inspect or replace a half-started service.
    $lockDeadline = [DateTime]::UtcNow.AddSeconds(45)
    do {
        try { $lock = [IO.File]::Open((Join-Path $localDir 'web-start.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
        catch [IO.IOException] {
            if (($_.Exception.HResult -band 0xffff) -ne 32 -or [DateTime]::UtcNow -ge $lockDeadline) { throw }
            Start-Sleep -Milliseconds 250
        }
    } until ($lock)
    $revision = & $node server/revision.mjs
    if ($LASTEXITCODE -ne 0 -or -not $revision) {
        throw 'Cannot identify the Git revision of this checkout.'
    }
    $changes = git status --porcelain --untracked-files=all -- server public package.json package-lock.json
    if ($LASTEXITCODE -ne 0 -or $changes) { throw 'Commit the runtime files before starting the daily app.' }

    $runningRevision = $null
    $listenerId = Get-ListenerId
    if ($listenerId) {
        $existing = Get-Process -Id $listenerId
        $null = $existing.Handle
        $info = Get-CimInstance Win32_Process -Filter "ProcessId=$listenerId"
        $managedCommands = @('"{0}" {1}' -f $node, $arguments) + @("$node $arguments")
        $command = $info.CommandLine.Trim()
        $tag = [regex]::Match($command, ' --expected-revision=([a-f0-9]{40}|[a-f0-9]{64})$')
        if ($tag.Success) {
            $runningRevision = $tag.Groups[1].Value
            $command = $command.Substring(0, $tag.Index)
        }
        if ($info.ExecutablePath -ne $node -or $managedCommands -notcontains $command) {
            throw "Port $port belongs to an unmanaged process (PID $listenerId). Verify its origin before stopping it."
        }
    }

    $pg = Join-Path $localDir 'pgsql\bin\pg_ctl.exe'
    $data = Join-Path $localDir 'postgres'
    & $pg -D $data status *> $null
    if ($LASTEXITCODE -ne 0) {
        & $pg -D $data -l (Join-Path $localDir 'postgres.log') -w start
        if ($LASTEXITCODE -ne 0) { throw 'Could not start the local PostgreSQL database.' }
    }

    if ($existing) {
        $health = Get-Health
        if ($health.ok -ne $true) { throw 'The existing service is unhealthy.' }
        # Older managed processes exposed their startup commit through the health response.
        if (-not $runningRevision) { $runningRevision = $health.revision }
        if ($runningRevision -ceq $revision) {
            Test-EntryPoints
            Write-Output "Bill Splitter $revision is running at $origin/ (PID $listenerId)."
            return
        }
    }

    $needsMigration = $true
    if ($existing -and $runningRevision -match '^(?:[0-9a-f]{40}|[0-9a-f]{64})$') {
        # A running, managed service already has the schema for its commit.
        $null = git rev-parse --verify --quiet "$runningRevision^{commit}"
        if ($LASTEXITCODE -eq 0) {
            git diff --quiet $runningRevision $revision -- server/schema.sql server/migrate.mjs server/database.mjs
            $needsMigration = $LASTEXITCODE -ne 0
        }
    }
    if ($needsMigration) {
        & $node --env-file=.env server/migrate.mjs
        if ($LASTEXITCODE -ne 0) { throw 'Database migration failed.' }
    }
    if ($existing) {
        if ($existing.HasExited -or (Get-ListenerId) -ne $listenerId) { throw 'The listener changed during startup.' }
        $existing.Kill()
        if (-not $existing.WaitForExit(10000)) { throw 'The previous service did not exit.' }
    }

    $env:PORT = "$port"
    $env:HOST = '127.0.0.1'
    $child = Start-Process -FilePath $node -ArgumentList "$arguments --expected-revision=$revision" -WorkingDirectory $root -WindowStyle Hidden -PassThru
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        do {
            if ($child.HasExited) { throw "The web service exited during startup (code $($child.ExitCode))." }
            try { $health = Get-Health } catch { $health = $null }
            if ($health -and $health.ok -eq $true) { break }
            Start-Sleep -Milliseconds 250
        } while ([DateTime]::UtcNow -lt $deadline)
        if ($health.ok -ne $true -or (Get-ListenerId) -ne $child.Id) {
            throw 'The started process did not pass its health check on the daily port.'
        }
        Test-EntryPoints
        Write-Output "Started Bill Splitter $revision at $origin/ (PID $($child.Id))."
    } catch {
        if (-not $child.HasExited) { $child.Kill(); $child.WaitForExit() }
        throw
    }
} finally {
    if ($lock) { $lock.Dispose() }
    Pop-Location
}
