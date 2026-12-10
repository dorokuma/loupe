param([string]$Installer, [string]$InputCases)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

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
    # A real sheet container with a panel child: install inserts the managed
    # block after the panel, uninstall removes it - so the uninstall really
    # updates a config and must reload the running layout.
    [IO.File]::WriteAllText((Join-Path $testHome 'layouts\Magpie.json'), '{"version":1,"root":{"id":"sheet","type":"container","children":[{"id":"panel","type":"block","children":[]}]}}')
    [IO.File]::WriteAllText((Join-Path $testHome 'keys.json'), '{"global":{}}')

    $env:HERDR_APP_HOME = $testHome
    $env:TEMP = $tmp
    $env:TMP = $tmp
    $env:PATH = $binDir + [IO.Path]::PathSeparator + $origPath
    $env:LOUPE_STUB_PAYLOAD_B64 = [string]$case.payload
    $env:LOUPE_STUB_STATUS_RC = [string]$case.code
    $statusLog = Join-Path $testHome 'status.log'
    $doLog = Join-Path $testHome 'do.log'

    foreach ($action in @('install', 'uninstall')) {
      if (Test-Path -LiteralPath $statusLog) { Remove-Item -LiteralPath $statusLog -Force }
      if (Test-Path -LiteralPath $doLog) { Remove-Item -LiteralPath $doLog -Force }
      $installArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $Installer)
      if ($action -eq 'uninstall') { $installArgs += '-Uninstall' }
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
      if ($statusCount -ne 1) {
        throw ('{0}/{1}: expected exactly 1 status call, saw {2}' -f $case.name, $action, $statusCount)
      }

      $switches = @()
      if (Test-Path -LiteralPath $doLog) {
        $switches = @([IO.File]::ReadAllLines($doLog) | Where-Object { $_.Trim() } | ForEach-Object { ConvertFrom-Json $_ })
      }
      $wantSwitch = [bool]$case.shouldSwitch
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
    }
  }
  Write-Output ('install-layout fixture passed on ' + $engine)
} finally {
  $env:PATH = $origPath
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $binDir -Recurse -Force -ErrorAction SilentlyContinue
}
