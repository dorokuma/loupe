param([string]$Installer, [string]$InputCases)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Exercise the actual reload function on each PowerShell engine without
# running a live Herdr instance or editing its configuration.
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
if ($errors) { throw ($errors -join [Environment]::NewLine) }
$definitions = $ast.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -in @('Read-StrictStatusLayout', 'Update-RunningLayout')
}, $true)
foreach ($definition in $definitions) { . ([scriptblock]::Create($definition.Extent.Text)) }

$HerdrAppBin = 'test-herdr-app.exe'
function Start-Process($FilePath, [string[]]$ArgumentList, [switch]$Wait, [switch]$NoNewWindow,
    [switch]$PassThru, $RedirectStandardOutput, $RedirectStandardError) {
  $record.Calls += ,$ArgumentList
  if ($ArgumentList[0] -eq 'status') {
    $record.Files = @($RedirectStandardOutput, $RedirectStandardError)
    [IO.File]::WriteAllBytes($RedirectStandardOutput, [Convert]::FromBase64String($case.payload))
    [IO.File]::WriteAllText($RedirectStandardError, 'noise on stderr')
    return @{ ExitCode = $case.code }
  }
  return @{ ExitCode = 0 }
}

foreach ($case in ([IO.File]::ReadAllText($InputCases) | ConvertFrom-Json)) {
  $record = @{ Calls = @(); Files = @() }
  $null = Update-RunningLayout
  $want = if ($case.shouldSwitch) { 2 } else { 1 }
  if ($record.Calls.Count -ne $want -or $record.Calls[0].Count -ne 1 -or $record.Calls[0][0] -cne 'status') {
    throw ('{0}: expected {1} process calls, saw [{2}]' -f $case.name, $want, ($record.Calls -join '; '))
  }
  if ($case.shouldSwitch) {
    $switchArgs = $record.Calls[1]
    if ($switchArgs.Count -ne 3 -or ($switchArgs -join ' ') -cne 'do layout.switch {\"name\":\"Magpie\"}') {
      throw ('{0}: unexpected layout.switch arguments' -f $case.name)
    }
  }
  foreach ($file in $record.Files) {
    if (Test-Path -LiteralPath $file) { throw ('{0}: status temporary file survived' -f $case.name) }
  }
}
