param([string]$Installer, [string]$InputCases)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# StrictMode-safe property reads for the fixture's own assertions.
function Get-PropSafe($Obj, $Name) {
  if ($null -eq $Obj) { return $null }
  if ($null -ne $Obj.PSObject.Properties[$Name]) { return $Obj.$Name }
  return $null
}
function Get-PropPath($Obj, $Name, $Sub) {
  $v = Get-PropSafe $Obj $Name
  if ($null -eq $v) { return $null }
  if ($null -ne $v.PSObject.Properties[$Sub]) { return $v.$Sub }
  return $null
}
function Count-ById($Nodes, $Id) {
  return @(@($Nodes) | Where-Object { $null -ne $_ -and (Get-PropSafe $_ 'id') -eq $Id }).Count
}

# Drive the REAL install.ps1 entry points (install, then -Uninstall over the
# installed state) on this PowerShell engine. The stub herdr-app is a minimal
# NATIVE console exe compiled once with Add-Type, so it undergoes the same
# argv parse a real herdr-app.exe undergoes (no .cmd/CommandLineToArgvW
# reconstruction) and records the argv the OS actually delivered it. Works on
# Windows PowerShell 5.1 and PowerShell 7.x alike.

$cs = @'
using System;
using System.IO;

public static class HerdrAppStub
{
    public static int Main(string[] args)
    {
        string verb = args.Length > 0 ? args[0] : "";
        string home = Environment.GetEnvironmentVariable("HERDR_APP_HOME") ?? "";
        if (verb == "check") return 0;
        if (verb == "status")
        {
            File.AppendAllText(Path.Combine(home, "status.log"), "status" + Environment.NewLine);
            byte[] bytes = Convert.FromBase64String(Environment.GetEnvironmentVariable("LOUPE_STUB_PAYLOAD_B64") ?? "");
            Stream stdout = Console.OpenStandardOutput();
            stdout.Write(bytes, 0, bytes.Length);
            stdout.Flush();
            Console.Error.Write("LOUPE_STDERR_SENTINEL");
            Console.Error.Flush();
            return int.Parse(Environment.GetEnvironmentVariable("LOUPE_STUB_STATUS_RC") ?? "0");
        }
        if (verb == "do")
        {
            string log = Path.Combine(home, "do.log");
            string[] quoted = new string[args.Length];
            for (int i = 0; i < args.Length; i++) quoted[i] = JsonString(args[i]);
            string line = "{\"argv\":[" + string.Join(",", quoted) + "]}";
            File.AppendAllText(log, line + Environment.NewLine);
            return 0;
        }
        return 9;
    }

    private static string JsonString(string s)
    {
        var sb = new System.Text.StringBuilder();
        sb.Append('"');
        foreach (char c in s)
        {
            switch (c)
            {
                case '"': sb.Append('\\'); sb.Append('"'); break;
                case '\\': sb.Append('\\'); sb.Append('\\'); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
                    else sb.Append(c);
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }
}
'@

# Compile the stub in an isolated bin dir. $binDir is a local, not a parameter
# (not $BIN, which PowerShell treats as read-only).
$binDir = Join-Path ([IO.Path]::GetTempPath()) ('loupe-stub-bin-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$exePath = Join-Path $binDir 'herdr-app.exe'
$cscCandidates = @(
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if ($csc) {
  # PS 7+ Add-Type output lacks .runtimeconfig.json and cannot run standalone;
  # the .NET Framework 4.x csc.exe produces a directly runnable exe.
  $csPath = Join-Path $binDir 'herdr-app.cs'
  [IO.File]::WriteAllText($csPath, $cs)
  & $csc /nologo /target:exe ('/out:' + $exePath) $csPath
  if ($LASTEXITCODE -ne 0) { throw ('stub csc.exe compile failed with exit {0}' -f $LASTEXITCODE) }
} else {
  Add-Type -TypeDefinition $cs -OutputType ConsoleApplication -OutputAssembly $exePath
}

$engine = (Get-Process -Id $PID).Path
$cases = [IO.File]::ReadAllText($InputCases) | ConvertFrom-Json
$origPath = $env:PATH
$root = Join-Path ([IO.Path]::GetTempPath()) ('loupe-fixture-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $root | Out-Null
try {
  foreach ($case in $cases) {
    # $testHome, never $HOME: PowerShell's built-in $HOME collides in 5.1.
    $testHome = Join-Path $root ('home-' + $case.name)
    $tmp = Join-Path $testHome 'tmp'
    New-Item -ItemType Directory -Force -Path $tmp, (Join-Path $testHome 'layouts') | Out-Null
    # A real sheet container with a panel child AND a sidebar-footer: install
    # inserts the managed block after the panel and wraps the footer into
    # loupe-footer-row; uninstall removes the block and unwraps the row.
    [IO.File]::WriteAllText((Join-Path $testHome 'layouts\Magpie.json'), '{"version":1,"root":{"id":"sheet","type":"container","children":[{"id":"panel","type":"block","children":[]},{"id":"sidebar-footer","type":"block","size":{"px":32},"content":{"mod":"statusbar"}}]}}')
    [IO.File]::WriteAllText((Join-Path $testHome 'keys.json'), '{"global":{}}')

    $env:HERDR_APP_HOME = $testHome
    $env:TEMP = $tmp
    $env:TMP = $tmp
    $env:PATH = $binDir + [IO.Path]::PathSeparator + $origPath
    $env:LOUPE_STUB_PAYLOAD_B64 = [string]$case.payload
    $env:LOUPE_STUB_STATUS_RC = [string]$case.code
    $statusLog = Join-Path $testHome 'status.log'
    $doLog = Join-Path $testHome 'do.log'

    # install -> reinstall -> uninstall over the installed state. The status
    # probe count differs per step: install/uninstall rewrite configs (1 probe
    # + possibly layout.switch), the idempotent reinstall rewrites NOTHING.
    $layoutPath = Join-Path $testHome 'layouts\Magpie.json'
    $manifestPath = Join-Path $testHome 'data\loupe\install-manifest.json'
    $afterInstallText = $null
    $steps = @(
      @{ name = 'install';   uninstall = $false; statusCalls = 1 },
      @{ name = 'reinstall'; uninstall = $false; statusCalls = 0 },
      @{ name = 'uninstall'; uninstall = $true;  statusCalls = 1 }
    )
    foreach ($step in $steps) {
      $action = $step.name
      if (Test-Path -LiteralPath $statusLog) { Remove-Item -LiteralPath $statusLog -Force }
      if (Test-Path -LiteralPath $doLog) { Remove-Item -LiteralPath $doLog -Force }
      $installArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $Installer)
      if ($step.uninstall) { $installArgs += '-Uninstall' }
      $outFile = Join-Path $root ('out-' + $case.name + '-' + $action + '.txt')
      $errFile = Join-Path $root ('err-' + $case.name + '-' + $action + '.txt')
      $ErrorActionPreference = 'Continue' # 5.1 raises NativeCommandError on redirected native stderr; the exit code below is the real signal.
      $out = & $engine @installArgs > $outFile 2> $errFile
      $ErrorActionPreference = 'Stop'
      $errText = [IO.File]::ReadAllText($errFile)
      if ($LASTEXITCODE -ne 0) { throw ('{0}/{1}: install.ps1 exited {2}' -f $case.name, $action, $LASTEXITCODE) }
      # Capture BOTH streams separately: the stub's stderr sentinel must never
      # leak onto either the installer's stdout or its stderr.
      $outText = [IO.File]::ReadAllText($outFile)
      if ($outText.Contains('LOUPE_STDERR_SENTINEL')) {
        throw ('{0}/{1}: installer stdout leaked the stderr sentinel' -f $case.name, $action)
      }
      if ($errText.Contains('LOUPE_STDERR_SENTINEL')) {
        throw ('{0}/{1}: installer stderr leaked the stderr sentinel' -f $case.name, $action)
      }

      $statusCount = 0
      if (Test-Path -LiteralPath $statusLog) {
        $statusCount = @([IO.File]::ReadAllLines($statusLog)) | Where-Object { $_.Trim() -eq 'status' } | Measure-Object | Select-Object -ExpandProperty Count
      }
      if ($statusCount -ne $step.statusCalls) {
        throw ('{0}/{1}: expected {2} status call(s), saw {3}' -f $case.name, $action, $step.statusCalls, $statusCount)
      }

      $switches = @()
      if (Test-Path -LiteralPath $doLog) {
        $switches = @([IO.File]::ReadAllLines($doLog) | Where-Object { $_.Trim() } | ForEach-Object { ConvertFrom-Json $_ })
      }
      # The idempotent reinstall changes no config, so it never probes nor switches.
      $wantSwitch = [bool]$case.shouldSwitch -and ($action -ne 'reinstall')
      if ($wantSwitch -and $switches.Count -ne 1) {
        throw ('{0}/{1}: expected exactly 1 layout.switch, saw {2}' -f $case.name, $action, $switches.Count)
      }
      if (-not $wantSwitch -and $switches.Count -ne 0) {
        throw ('{0}/{1}: expected 0 layout.switch, saw {2}' -f $case.name, $action, $switches.Count)
      }
      if ($wantSwitch) {
        $sw = @($switches[0].argv)
        if ($sw.Count -ne 3 -or
            ![string]::Equals([string]$sw[0], 'do', [StringComparison]::Ordinal) -or
            ![string]::Equals([string]$sw[1], 'layout.switch', [StringComparison]::Ordinal) -or
            ![string]::Equals([string]$sw[2], '{"name":"Magpie"}', [StringComparison]::Ordinal)) {
          throw ('{0}/{1}: layout.switch argv not intact: {2}' -f $case.name, $action, ($sw -join ' '))
        }
      }
      # Update-RunningLayout must clean up its status temp files.
      $leftovers = @(Get-ChildItem -LiteralPath $tmp -Filter 'loupe-status-*' -Force -ErrorAction SilentlyContinue)
      if ($leftovers.Count -ne 0) {
        throw ('{0}/{1}: status temp file survived: {2}' -f $case.name, $action, ($leftovers.Name -join ', '))
      }

      # ---- persistent footer ownership assertions ----
      $layout = [IO.File]::ReadAllText($layoutPath) | ConvertFrom-Json
      $rootKids = @($layout.root.children)
      if ($action -eq 'install') {
        $rows = @($rootKids | Where-Object { $null -ne $_ -and (Get-PropSafe $_ 'id') -eq 'loupe-footer-row' })
        if ($rows.Count -ne 1) { throw ('{0}/install: expected exactly 1 loupe-footer-row, saw {1}' -f $case.name, $rows.Count) }
        $rk = @($rows[0].children)
        if ($rk.Count -ne 2) { throw ('{0}/install: row must hold footer + trigger, saw {1} children' -f $case.name, $rk.Count) }
        if ((Get-PropSafe $rk[0] 'id') -ne 'sidebar-footer') { throw ('{0}/install: first child is not sidebar-footer' -f $case.name) }
        if ((Get-PropPath $rk[0] 'size' 'weight') -ne 1) { throw ('{0}/install: wrapped footer must flex to weight 1' -f $case.name) }
        if ((Get-PropSafe $rk[1] 'id') -ne 'loupe-trigger') { throw ('{0}/install: second child is not loupe-trigger' -f $case.name) }
        if ((Get-PropPath $rk[1] 'content' 'mod') -ne 'loupe') { throw ('{0}/install: trigger mod wrong' -f $case.name) }
        if ((Get-PropPath $rk[1] 'size' 'px') -ne 43) { throw ('{0}/install: trigger width is not 43px' -f $case.name) }
        if (-not (Test-Path -LiteralPath $manifestPath)) { throw ('{0}/install: manifest missing' -f $case.name) }
        $mf = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
        $fo = Get-PropSafe $mf 'footer'
        if ((Get-PropSafe $fo 'rowId') -ne 'loupe-footer-row' -or (Get-PropSafe $fo 'triggerId') -ne 'loupe-trigger' -or (Get-PropSafe $fo 'wrappedId') -ne 'sidebar-footer') {
          throw ('{0}/install: manifest footer ownership not recorded' -f $case.name)
        }
        if ((Get-PropPath $fo 'origSize' 'px') -ne 32) { throw ('{0}/install: manifest lost the pre-install footer size' -f $case.name) }
        $afterInstallText = [IO.File]::ReadAllText($layoutPath)
      }
      elseif ($action -eq 'reinstall') {
        if ([IO.File]::ReadAllText($layoutPath) -ne $afterInstallText) { throw ('{0}/reinstall: layout was rewritten' -f $case.name) }
        if ((Count-ById $rootKids 'loupe-footer-row') -ne 1) { throw ('{0}/reinstall: rows duplicated or lost' -f $case.name) }
        $rows = @($rootKids | Where-Object { $null -ne $_ -and (Get-PropSafe $_ 'id') -eq 'loupe-footer-row' })
        $rk = @($rows[0].children)
        if ($rk.Count -ne 2 -or (Count-ById $rk 'loupe-trigger') -ne 1) { throw ('{0}/reinstall: trigger nested or duplicated' -f $case.name) }
        if ((Get-PropSafe $rk[0] 'id') -ne 'sidebar-footer') { throw ('{0}/reinstall: sidebar-footer lost from the row' -f $case.name) }
        # The reinstall must CARRY the proven footer ownership into the new
        # manifest: losing it would orphan the trigger on a later uninstall.
        if (-not (Test-Path -LiteralPath $manifestPath)) { throw ('{0}/reinstall: manifest missing' -f $case.name) }
        $mf2 = [IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json
        $fo2 = Get-PropSafe $mf2 'footer'
        if ((Get-PropSafe $fo2 'rowId') -ne 'loupe-footer-row' -or (Get-PropSafe $fo2 'triggerId') -ne 'loupe-trigger' -or (Get-PropSafe $fo2 'wrappedId') -ne 'sidebar-footer') {
          throw ('{0}/reinstall: manifest lost footer ownership' -f $case.name)
        }
        if ((Get-PropPath $fo2 'origSize' 'px') -ne 32) { throw ('{0}/reinstall: manifest lost the pre-install footer size' -f $case.name) }
      }
      else {
        if ((Count-ById $rootKids 'loupe-footer-row') -ne 0) { throw ('{0}/uninstall: loupe-footer-row survived' -f $case.name) }
        if ((Count-ById $rootKids 'loupe-trigger') -ne 0) { throw ('{0}/uninstall: loupe-trigger survived' -f $case.name) }
        $footers = @($rootKids | Where-Object { $null -ne $_ -and (Get-PropSafe $_ 'id') -eq 'sidebar-footer' })
        if ($footers.Count -ne 1) { throw ('{0}/uninstall: sidebar-footer not restored, saw {1}' -f $case.name, $footers.Count) }
        if ((Get-PropPath $footers[0] 'size' 'px') -ne 32) { throw ('{0}/uninstall: restored footer lost its original size' -f $case.name) }
      }
    }
  }
  # Drive the reinstall path directly with an owned legacy row and manifest.
  $testHome = Join-Path $root 'home-trigger-upgrade'
  $tmp = Join-Path $testHome 'tmp'
  $layouts = Join-Path $testHome 'layouts'
  $data = Join-Path $testHome 'data\loupe'
  New-Item -ItemType Directory -Force -Path $tmp, $layouts, $data | Out-Null
  $env:HERDR_APP_HOME = $testHome
  $env:TEMP = $tmp
  $env:TMP = $tmp
  $layoutPath = Join-Path $layouts 'Magpie.json'
  $manifestPath = Join-Path $data 'install-manifest.json'
  [IO.File]::WriteAllText((Join-Path $testHome 'keys.json'), '{"global":{"ctrl-shift-i":"layout.toggle:loupe"}}')
  $legacyLayout = @'
{"link_handlers":["loupe"],"root":{"id":"custom","type":"container","children":[
  {"id":"loupe-footer-row","type":"row","size":{"px":32},"children":[
    {"id":"sidebar-footer","type":"block","size":{"weight":1},"content":{"mod":"statusbar"}},
    {"id":"__TRIGID__","type":"block","size":{"px":__TRIGSIZE__},"hidden":true,"content":{"mod":"__OWNER__","props":{"mode":"trigger"}}}
  ]}
]}}
'@
  $reinstallCases = @(
    @{ id = 'loupe-trigger'; owner = 'loupe';    px = 78; migrate = $true },
    @{ id = 'loupe-trigger'; owner = 'loupe';    px = 34; migrate = $true },
    @{ id = 'loupe-trigger'; owner = 'loupe';    px = 58; migrate = $true },
    @{ id = 'loupe-trigger'; owner = 'Loupe';    px = 78; migrate = $false },
    @{ id = 'Loupe-Trigger'; owner = 'othermod'; px = 52; migrate = $false }
  )
  foreach ($case in $reinstallCases) {
    $inputLayout = $legacyLayout.Replace('__TRIGID__', $case.id).Replace('__OWNER__', $case.owner).Replace('__TRIGSIZE__', [string]$case.px)
    [IO.File]::WriteAllText($manifestPath, '{"version":3,"mod":"loupe","footer":{"rowId":"loupe-footer-row","triggerId":"loupe-trigger","wrappedId":"sidebar-footer","origSize":{"px":32}}}')
    [IO.File]::WriteAllText($layoutPath, $inputLayout)
    & $engine -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Installer
    if ($LASTEXITCODE -ne 0) { throw ('trigger reinstall ({0}): install.ps1 exited {1}' -f $case.id, $LASTEXITCODE) }
    $layout = [IO.File]::ReadAllText($layoutPath) | ConvertFrom-Json
    $rowKids = @($layout.root.children[0].children)
    if ($rowKids.Count -ne 2) { throw ('trigger reinstall ({0}): row grew to {1} children, expected 2' -f $case.id, $rowKids.Count) }
    $trigger = $rowKids[1]
    $expected = ($inputLayout | ConvertFrom-Json).root.children[0].children[1]
    if ($case.migrate) { $expected.size.px = 43 }
    $actualJson = $trigger | ConvertTo-Json -Depth 10 -Compress
    $expectedJson = $expected | ConvertTo-Json -Depth 10 -Compress
    if ($actualJson -cne $expectedJson) {
      throw ('trigger reinstall ({0}): expected {1}, got {2}' -f $case.id, $expectedJson, $actualJson)
    }
  }
  Write-Output ('install-layout fixture passed on ' + $engine)
} finally {
  $env:PATH = $origPath
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $binDir -Recurse -Force -ErrorAction SilentlyContinue
}
