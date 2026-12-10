param([string]$Installer, [string]$InputCases, [string]$BinDir)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Drive the REAL install.ps1 entry points (install, then -Uninstall over the
# installed state) on this PowerShell engine, with an isolated HERDR_APP_HOME
# and the real test subprocess in $BinDir standing in for herdr-app. The stub
# records the argv it ACTUALLY receives - reconstructed with CommandLineToArgvW,
# the same parse a native exe undergoes - so a missing layout.switch call, or a
# JSON argument that lost its quotes in the real command line, fails this
# fixture instead of passing silently.

$engine = (Get-Process -Id $PID).Path
$cases = [IO.File]::ReadAllText($InputCases) | ConvertFrom-Json
$root = Join-Path ([IO.Path]::GetTempPath()) ('loupe-fixture-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $root | Out-Null
try {
  foreach ($case in $cases) {
    $home = Join-Path $root ('home-' + $case.name)
    $tmp = Join-Path $home 'tmp'
    New-Item -ItemType Directory -Force -Path $tmp, (Join-Path $home 'layouts') | Out-Null
    # A real sheet container with a panel child: install inserts the managed
    # block after the panel, uninstall removes it - so the uninstall really
    # updates a config and must reload the running layout.
    [IO.File]::WriteAllText((Join-Path $home 'layouts\Magpie.json'), '{"version":1,"root":{"id":"sheet","type":"container","children":[{"id":"panel","type":"block","children":[]}]}}')
    [IO.File]::WriteAllText((Join-Path $home 'keys.json'), '{"global":{}}')

    $log = Join-Path $home 'calls.jsonl'
    $env:HERDR_APP_HOME = $home
    $env:TEMP = $tmp
    $env:TMP = $tmp
    $env:PATH = $BinDir + [IO.Path]::PathSeparator + $env:PATH
    $env:LOUPE_STUB_LOG = $log
    $env:LOUPE_STUB_PAYLOAD_B64 = [string]$case.payload
    $env:LOUPE_STUB_STATUS_RC = [string]$case.code

    foreach ($action in @('install', 'uninstall')) {
      [IO.File]::WriteAllText($log, '')
      $installArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $Installer)
      if ($action -eq 'uninstall') { $installArgs += '-Uninstall' }
      & $engine @installArgs
      if ($LASTEXITCODE -ne 0) { throw ('{0}/{1}: install.ps1 exited {2}' -f $case.name, $action, $LASTEXITCODE) }

      $lines = @([IO.File]::ReadAllLines($log)) | Where-Object { $_.Trim() }
      $switches = @($lines | ForEach-Object { ConvertFrom-Json $_ } | Where-Object { $_[0] -eq 'do' })
      $wantSwitch = [bool]$case.shouldSwitch
      if ($wantSwitch -and $switches.Count -ne 1) {
        throw ('{0}/{1}: expected exactly 1 layout.switch, saw {2}' -f $case.name, $action, $switches.Count)
      }
      if (-not $wantSwitch -and $switches.Count -ne 0) {
        throw ('{0}/{1}: expected 0 layout.switch, saw {2}' -f $case.name, $action, $switches.Count)
      }
      if ($wantSwitch) {
        $sw = $switches[0]
        if ($sw.Count -ne 3 -or $sw[0] -cne 'do' -or $sw[1] -cne 'layout.switch' -or $sw[2] -cne '{"name":"Magpie"}') {
          throw ('{0}/{1}: layout.switch argv not intact: {2}' -f $case.name, $action, ($sw -join ' '))
        }
      }
      # Update-RunningLayout must clean up its status temp files.
      $leftovers = @(Get-ChildItem -LiteralPath $tmp -Filter 'loupe-status-*' -Force -ErrorAction SilentlyContinue)
      if ($leftovers.Count -ne 0) {
        throw ('{0}/{1}: status temp file survived: {2}' -f $case.name, $action, ($leftovers.Name -join ', '))
      }
    }
  }
  Write-Output ('install-layout fixture passed on ' + $engine)
} finally {
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
