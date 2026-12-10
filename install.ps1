#requires -Version 5.1
# install.ps1 — install / uninstall the Loupe mod on Windows.
#
# The install.sh counterpart, with zero Node.js dependency: Magpie.json,
# keys.json and the manifest are patched with the native ConvertFrom-Json /
# ConvertTo-Json, and written back as BOM-free UTF-8 so herdr-app reads them.
#
# Two modes, picked automatically:
#   local   run from a clone or an unpacked release: the script sits next to
#           mods\loupe, and that tree is what gets installed.
#   remote  piped into PowerShell (irm https://dorokuma.github.io/loupe.ps1 | iex):
#           there is no tree, so the release archive is downloaded with
#           System32\curl.exe, verified with Get-FileHash, unpacked with
#           System32\tar.exe, and only then installed.
#
# The whole body sits inside one script block so a failure throws without ever
# calling `exit`: inside irm | iex a bare exit would close the person's window.
# Strict mode and every variable stay inside that block, so an interactive
# session is left exactly as it was found.

& { param($InstallerScriptRoot, [string[]]$CliArgs)
  Set-StrictMode -Version Latest
  $ErrorActionPreference = 'Stop'

  $ModName = 'loupe'
  $ManifestRel = 'data\loupe\install-manifest.json'

  $Uninstall = $false
  # $env:LOUPE_UNINSTALL=1 works through irm | iex, where CLI args cannot bind.
  if ([string]$env:LOUPE_UNINSTALL -eq '1') { $Uninstall = $true }
  if ($null -ne $CliArgs) {
    foreach ($arg in $CliArgs) {
      if ($arg -ieq '--uninstall' -or $arg -ieq '-Uninstall') { $Uninstall = $true }
    }
  }

  # Where herdr-app looks for mods, in the order its own src/mods.rs resolves it.
  if (-not [string]::IsNullOrEmpty($env:HERDR_APP_HOME)) {
    $HerdrHome = $env:HERDR_APP_HOME
  } elseif (-not [string]::IsNullOrEmpty($env:XDG_CONFIG_HOME)) {
    $HerdrHome = Join-Path $env:XDG_CONFIG_HOME 'herdr-app'
  } else {
    if ([string]::IsNullOrEmpty($env:USERPROFILE)) {
      throw 'install.ps1: USERPROFILE is unset and neither HERDR_APP_HOME nor XDG_CONFIG_HOME is set. Set USERPROFILE or HERDR_APP_HOME and run again.'
    }
    $HerdrHome = Join-Path (Join-Path $env:USERPROFILE '.config') 'herdr-app'
  }
  if ([string]::IsNullOrEmpty($HerdrHome) -or $HerdrHome -eq '\' -or $HerdrHome -eq '/') {
    throw "install.ps1: refusing to install into '$HerdrHome'."
  }

  # A helper to write UTF-8 without a BOM (PowerShell 5.1's Set-Content -Encoding
  # UTF8 writes a BOM that breaks herdr-app's JSON parse).
  # Atomic raw-byte write: same-directory temp + Replace, so a crash can never
  # leave a truncated config. PowerShell 5.1 binds a BARE `$null` argument to
  # the EMPTY STRING (not a null pointer) and File.Replace then throws
  # ArgumentException for that invalid backup path. Pass a real, valid temp
  # backup path instead and delete it right after the swap — this works on both
  # Windows PowerShell 5.1 and PowerShell 7 (never a naked $null).
  function Write-BytesAtomic($Path, [byte[]]$Bytes) {
    $tmp = "$Path.tmp-$([Guid]::NewGuid().ToString('N'))"
    $bak = "$Path.bak-$([Guid]::NewGuid().ToString('N'))"
    try {
      [IO.File]::WriteAllBytes($tmp, $Bytes)
      if ([IO.File]::Exists($Path)) { [IO.File]::Replace($tmp, $Path, $bak) }
      else { [IO.File]::Move($tmp, $Path) }
    } finally {
      if ([IO.File]::Exists($bak)) { Remove-Item -LiteralPath $bak -Force -ErrorAction SilentlyContinue }
      if ([IO.File]::Exists($tmp)) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    }
  }

  function Write-Utf8NoBom($Path, $Text) {
    $enc = New-Object System.Text.UTF8Encoding($false)
    Write-BytesAtomic $Path $enc.GetBytes($Text)
  }

  # A complete, well-formed default manifest. Under Set-StrictMode Latest,
  # reading a property that does not exist throws — so a fallback empty object
  # (or a user manifest missing `blocks`/`keys`) must never be read raw.
  function New-EmptyManifest {
    return [PSCustomObject]@{
      version = 3; mod = $ModName; linkHandler = $null; blocks = @(); keys = @()
    }
  }

  # StrictMode-safe property access: returns $default when $obj is null, not a
  # PSCustomObject, or lacks the named property. All optional-manifest/JSON
  # reads go through these so first-install / uninstall never throws.
  # Index the property COLLECTION directly. Under StrictMode Latest, reading
  # `.Name` off an empty property collection throws — a `{}` layout, an empty
  # `global` object or a user who deleted the last key all reach this path.
  function Get-Prop($Obj, $Name, $Default) {
    if ($null -eq $Obj) { return $Default }
    if ($null -ne $Obj.PSObject.Properties[$Name]) { return $Obj.$Name }
    if (($Obj -is [System.Collections.IDictionary]) -and $Obj.Contains($Name)) { return $Obj[$Name] }
    return $Default
  }
  function Test-HasProp($Obj, $Name) {
    if ($null -eq $Obj) { return $false }
    return ($null -ne $Obj.PSObject.Properties[$Name]) -or (($Obj -is [System.Collections.IDictionary]) -and $Obj.Contains($Name))
  }

  # Deep structural equality, key-order independent, so an unchanged file is
  # never rewritten (and a user-edited file is compared faithfully).
  function Test-DeepEqual($a, $b) {
    if ($null -eq $a -and $null -eq $b) { return $true }
    if ($null -eq $a -or $null -eq $b) { return $false }
    if ($a -is [string] -or $b -is [string]) { return ([string]$a -ceq [string]$b) }
    if ($a -is [System.Collections.IList] -or $b -is [System.Collections.IList]) {
      if (@($a).Count -ne @($b).Count) { return $false }
      for ($i = 0; $i -lt @($a).Count; $i++) {
        if (-not (Test-DeepEqual $a[$i] $b[$i])) { return $false }
      }
      return $true
    }
    # ConvertFrom-Json yields PSCustomObject: compare its own properties only.
    # Enumerate the property collection element-by-element (never `.Name` on an
    # empty collection, which throws under StrictMode Latest).
    if ($a -is [PSCustomObject] -or $b -is [PSCustomObject]) {
      if (-not ($a -is [PSCustomObject]) -or -not ($b -is [PSCustomObject])) { return $false }
      $pa = @($a.PSObject.Properties)
      $pb = @($b.PSObject.Properties)
      if ($pa.Count -ne $pb.Count) { return $false }
      foreach ($prop in $pa) {
        $other = $b.PSObject.Properties[$prop.Name]
        if ($null -eq $other) { return $false }
        if (-not (Test-DeepEqual $prop.Value $other.Value)) { return $false }
      }
      return $true
    }
    return ($a -eq $b)
  }

  # Read a JSON config through lstat-equivalent checks: a directory or a
  # reparse point (symlink/junction) is refused rather than followed.
  function Read-JsonConfig($Rel, $Fallback) {
    $p = Join-Path $HerdrHome $Rel
    if (-not (Test-Path -LiteralPath $p)) { return $Fallback }
    $item = Get-Item -LiteralPath $p -Force
    if ($item.PSIsContainer) { throw "refusing to read a directory as config: $Rel" }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "refusing to read a reparse point as config: $Rel" }
    $raw = [IO.File]::ReadAllText($p)
    try { return ($raw | ConvertFrom-Json) } catch { throw "invalid JSON: $Rel : $($_.Exception.Message)" }
  }

  function Get-Container($Obj, $Id) {
    # Iterative depth-first walk; no nested function, no $script: scope trick.
    $stack = New-Object System.Collections.Stack
    $stack.Push($Obj)
    $found = $null
    while ($stack.Count -gt 0) {
      $n = $stack.Pop()
      if ($null -eq $n -or $n -is [string]) { continue }
      if ($n -is [System.Collections.IList]) {
        foreach ($c in $n) { $stack.Push($c) }
        continue
      }
      if ($n -is [PSCustomObject]) {
        if ((Test-HasProp $n 'id') -and $n.id -eq $Id -and (Test-HasProp $n 'children')) {
          $found = $n
        }
        foreach ($p in $n.PSObject.Properties) {
          if ($null -ne $p.Value -and ($p.Value -is [PSCustomObject] -or $p.Value -is [System.Collections.IList])) { $stack.Push($p.Value) }
        }
      }
    }
    return $found
  }

  function Get-IdCandidates($Obj) {
    $out = @()
    foreach ($cid in @('sheet', 'work-body')) {
      $c = Get-Container $Obj $cid
      if ($null -eq $c -or $null -eq $c.children) { continue }
      for ($i = 0; $i -lt @($c.children).Count; $i++) {
        $n = $c.children[$i]
        if ($null -ne $n -and (Test-HasProp $n 'id') -and $n.id -eq $ModName) {
          $out += [PSCustomObject]@{ containerId = $cid; index = $i; node = $n }
        }
      }
    }
    return $out
  }

  function New-Block($Bare) {
    $b = [ordered]@{
      id = $ModName; type = 'block'; hidden = $false
      size = [ordered]@{ px = 340 }; min = 240; max = 760
      content = [ordered]@{ mod = $ModName }
    }
    if ($Bare) { $b.content['props'] = [ordered]@{ bare = $true } }
    return ($b | ConvertTo-Json -Depth 20 | ConvertFrom-Json)
  }

  function Test-CanonicalNode($Node, $ContainerId) {
    if ($null -eq $Node) { return $false }
    return (Test-DeepEqual $Node (New-Block ($ContainerId -eq 'sheet')))
  }

  # ---- persistent Loupe trigger (sidebar-footer embedding) ----
  function Get-LayoutRoot($Obj) {
    if ($Obj -is [PSCustomObject]) {
      if ((Test-HasProp $Obj 'children') -and ($null -ne $Obj.children) -and ($Obj.children -is [System.Collections.IList])) {
        return $Obj
      }
      if ((Test-HasProp $Obj 'root') -and ($Obj.root -is [PSCustomObject]) -and (Test-HasProp $Obj.root 'children') -and ($null -ne $Obj.root.children) -and ($Obj.root.children -is [System.Collections.IList])) {
        return $Obj.root
      }
    }
    return $null
  }

  # Locate the first node with the given id inside the REAL layout tree: start
  # ONLY from a supported layout root - the top-level object itself when it
  # carries a `children` array, else its `root` wrapper - and recurse ONLY
  # along layout nodes' `children` arrays. Arbitrary fields (content, props,
  # options, ...) and unrelated lists are NEVER traversed, so mod custom data
  # such as a `content.props.children` list can never be mistaken for a real
  # layout node. Returns [PSCustomObject]@{ Children = <the children array>; Index; Node } or $null.
  function Find-ChildNodeInLayout($Obj, $NodeId) {
    $root = Get-LayoutRoot $Obj
    if ($null -eq $root) { return $null }
    $stack = New-Object System.Collections.Stack
    $stack.Push($root)
    while ($stack.Count -gt 0) {
      $n = $stack.Pop()
      if ($null -eq $n -or $n -isnot [PSCustomObject]) { continue }
      if (-not ((Test-HasProp $n 'children') -and $null -ne $n.children -and ($n.children -is [System.Collections.IList]))) { continue }
      $kids = @($n.children)
      for ($i = 0; $i -lt $kids.Count; $i++) {
        $c = $kids[$i]
        if ($null -eq $c) { continue }
        if ($c -is [PSCustomObject] -and (Test-HasProp $c 'id') -and $c.id -eq $NodeId) {
          return [PSCustomObject]@{ Children = $n.children; Index = $i; Node = $c }
        }
        $stack.Push($c)
      }
    }
    return $null
  }

  function Test-RowShape($Node) {
    # The trigger row we wrap the footer into: a `row` with a children array.
    return ($null -ne $Node -and $Node -is [PSCustomObject] -and
      (Test-HasProp $Node 'type') -and $Node.type -eq 'row' -and
      (Test-HasProp $Node 'children') -and $null -ne $Node.children -and
      ($Node.children -is [System.Collections.IList]))
  }

  function Test-BlockShape($Node) {
    # A real footer block: `type` must be "block" before we wrap it.
    return ($null -ne $Node -and $Node -is [PSCustomObject] -and
      (Test-HasProp $Node 'type') -and $Node.type -eq 'block')
  }

  function Test-FooterOwnership($Footer) {
    # True only when the manifest explicitly records our structured footer
    # ownership (rowId + triggerId). Without that record we never touch any
    # node: user content is left exactly as it is.
    return ($null -ne $Footer -and $Footer -is [PSCustomObject] -and
      (Test-HasProp $Footer 'rowId') -and $Footer.rowId -eq 'loupe-footer-row' -and
      (Test-HasProp $Footer 'triggerId') -and ($Footer.triggerId -is [string]) -and $Footer.triggerId)
  }

  function New-TriggerBlockNode {
    $b = [ordered]@{
      id = 'loupe-trigger'; type = 'block'; size = [ordered]@{ px = 43 }
      content = [ordered]@{ mod = $ModName; props = [ordered]@{ mode = 'trigger' } }
    }
    return ($b | ConvertTo-Json -Depth 20 | ConvertFrom-Json)
  }

  # Set (or replace) one property on a parsed JSON node.
  function Set-NodeProp($Node, $Name, $Value) {
    if (Test-HasProp $Node $Name) { $Node.$Name = $Value }
    else { $Node | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force }
  }

  # A deep, key-order-preserving clone through the JSON round trip.
  function Clone-Node($Node) {
    return ($Node | ConvertTo-Json -Depth 40 | ConvertFrom-Json)
  }

  # The herdr-app binary: on PATH first, then the Windows install folder.
  $HerdrAppBin = $null
  $cmd = Get-Command herdr-app -ErrorAction SilentlyContinue
  if ($null -ne $cmd) {
    $HerdrAppBin = $cmd.Source
  } elseif (-not [string]::IsNullOrEmpty($env:LOCALAPPDATA)) {
    $candidate = Join-Path (Join-Path $env:LOCALAPPDATA 'Programs\herdr-app') 'herdr-app.exe'
    if (Test-Path -LiteralPath $candidate) { $HerdrAppBin = $candidate }
  }

  function Invoke-Check($ModDir) {
    if ($null -eq $HerdrAppBin) { return }
    $proc = Start-Process -FilePath $HerdrAppBin -ArgumentList @('check', "`"$ModDir`"") -Wait -NoNewWindow -PassThru
    if ($proc.ExitCode -ne 0) { throw "herdr-app check failed for $ModDir (exit $($proc.ExitCode))" }
  }

  # PS 5.1's ConvertFrom-Json accepts single quotes. Instead, lex RFC 8259
  # tokens strictly at the current offset and parse the container grammar.
  # Decode only top-level keys and the selected string; nested values must
  # still parse completely. Like JsonDocument, the last exact key wins.
  function Read-StrictStatusLayout([string]$Text) {
    $lex = [regex]'\G[ \t\r\n]*(?<token>"(?>[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null|[{}\[\]:,])'
    $endOfText = [regex]'\G[ \t\r\n]*\z'
    $state = @{ Offset = 0; Token = ''; Layout = $null }

    function Read-StatusToken {
      $match = $lex.Match($Text, $state.Offset)
      if (-not $match.Success) { throw 'Invalid status JSON.' }
      $state.Offset += $match.Length
      $state.Token = $match.Groups['token'].Value
    }

    function Decode-StatusString([string]$Literal) {
      $inner = $Literal.Substring(1, $Literal.Length - 2)
      return [regex]::Replace($inner, '\\(?:u[0-9a-fA-F]{4}|.)', [Text.RegularExpressions.MatchEvaluator]{
        param($match)
        switch -CaseSensitive ($match.Value[1]) {
          'u' { return [string][char]([Convert]::ToInt32($match.Value.Substring(2), 16)) }
          'b' { return [string][char]8 }
          'f' { return [string][char]12 }
          'n' { return [string][char]10 }
          'r' { return [string][char]13 }
          't' { return [string][char]9 }
          default { return [string]$match.Value[1] }
        }
      })
    }

    function Read-StatusValue([int]$Depth) {
      $kind = $state.Token[0]
      if ($kind -ne '{' -and $kind -ne '[') {
        if ('}]:,'.Contains([string]$kind)) { throw 'Invalid status JSON value.' }
        return
      }
      if ($Depth -gt 64) { throw 'Status JSON nesting limit exceeded.' }
      $isObject = $kind -eq '{'
      $end = if ($isObject) { '}' } else { ']' }
      Read-StatusToken
      if ($state.Token[0] -eq $end) { return }
      while ($true) {
        if ($isObject) {
          if ($state.Token[0] -ne '"') { throw 'Invalid status JSON key.' }
          $isLayout = $Depth -eq 1 -and [string]::Equals((Decode-StatusString $state.Token), 'layout', [StringComparison]::Ordinal)
          Read-StatusToken
          if ($state.Token[0] -ne ':') { throw 'Missing colon in status JSON.' }
          Read-StatusToken
          if ($isLayout) {
            $state.Layout = if ($state.Token[0] -eq '"') { Decode-StatusString $state.Token } else { $null }
          }
        }
        Read-StatusValue ($Depth + 1)
        Read-StatusToken
        if ($state.Token[0] -eq $end) { return }
        if ($state.Token[0] -ne ',') { throw 'Missing separator in status JSON.' }
        Read-StatusToken
      }
    }

    Read-StatusToken
    if ($state.Token[0] -ne '{') { return }
    Read-StatusValue 1
    if (-not $endOfText.IsMatch($Text, $state.Offset)) { throw 'Trailing characters in status JSON.' }
    return $state.Layout
  }

  # A running herdr-app keeps the layout it loaded: writing layouts\Magpie.json
  # alone leaves the person pressing Ctrl+Shift+I against the OLD tree ("no node
  # loupe in the shown layout", terminal links stay plain) until they switch or
  # restart. Ask the running window to reload Magpie. Best effort by design: no
  # window, another shown layout, or an older herdr-app all mean "nothing to do"
  # and never fail the install.
  function Update-RunningLayout {
    if ($null -eq $HerdrAppBin) { return }
    $out = Join-Path ([IO.Path]::GetTempPath()) ("loupe-status-" + [Guid]::NewGuid().ToString('N') + '.txt')
    $errFile = "$out.err"
    try {
      # Start-Process -Wait -NoNewWindow is the reliable way to run a
      # GUI-subsystem herdr-app.exe and read its exit code under 5.1.
      $proc = Start-Process -FilePath $HerdrAppBin -ArgumentList @('status') -Wait -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $errFile
      # A non-zero status (no window, older herdr-app) means nothing to reload;
      # stderr is redirected away so the JSON stays clean.
      if ($proc.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $out)) { return }
      # Resolve the type safely on 5.1, where System.Text.Json is absent.
      try {
        $raw = [Text.UTF8Encoding]::new($false, $true).GetString([IO.File]::ReadAllBytes($out))
        $JsonType = 'System.Text.Json.JsonDocument' -as [type]
        if ($null -ne $JsonType) {
          $doc = $JsonType::Parse($raw)
          try {
            if (-not [string]::Equals($doc.RootElement.ValueKind.ToString(), 'Object', [StringComparison]::Ordinal)) { return }
            # JsonElement is a STRUCT: PowerShell 7 cannot bind $null to an
            # [ref] out parameter of a value type, so TryGetProperty would
            # throw a method-binding exception that the catch below swallows.
            # Pre-create an instance for the out ref instead.
            $JsonElemType = 'System.Text.Json.JsonElement' -as [type]
            $prop = [Activator]::CreateInstance($JsonElemType)
            if (-not $doc.RootElement.TryGetProperty('layout', [ref]$prop)) { return }
            if (-not [string]::Equals($prop.ValueKind.ToString(), 'String', [StringComparison]::Ordinal)) { return }
            $layout = $prop.GetString()
          } finally {
            $doc.Dispose()
          }
        } else {
          $layout = Read-StrictStatusLayout $raw
        }
      } catch { return }
      if (-not [string]::Equals($layout, 'Magpie', [StringComparison]::Ordinal)) { return }
      # Start-Process -ArgumentList joins the array into a command line and is
      # NOT controlled by $PSNativeCommandArgumentPassing. Windows command-line
      # escaping (\" keeps the quotes through both 5.1's and 7.3+ native argv)
      # means the child always receives the valid JSON {"name":"Magpie"}.
      $sw = Start-Process -FilePath $HerdrAppBin -ArgumentList @('do', 'layout.switch', '{\"name\":\"Magpie\"}') -Wait -NoNewWindow -PassThru
      if ($sw.ExitCode -eq 0) {
        Write-Output 'Reloaded the running herdr-app layout (Magpie).'
      } else {
        Write-Warning 'could not reload the running herdr-app layout; switch layouts or restart Herdr if Loupe does not show up.'
      }
    } catch {
      Write-Warning "could not reload the running herdr-app layout: $($_.Exception.Message)"
    } finally {
      if (Test-Path -LiteralPath $out) { Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $errFile) { Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue }
    }
  }

  $Tmp = $null
  $Stage = $null
  $OldModBackup = $null
  # On-disk copy of the ORIGINAL config bytes, kept until the transaction (or a
  # full rollback) succeeds. An in-memory snapshot dies with the process: if the
  # manifest write fails on a full disk, restoring from RAM can fail the same
  # way and the original bytes would be gone. This directory is the recovery
  # source and is only removed once the live tree is confirmed good.
  $BackupDir = Join-Path (Join-Path $HerdrHome 'mods') ".$ModName-backup-$([Guid]::NewGuid().ToString('N'))"
  # Conservative default: KEEP. It is cleared ONLY when the publish fully
  # succeeded or Restore-Transaction confirmed every step was undone, so a
  # Ctrl+C in the middle of the transaction — or of the rollback itself — can
  # never let the finally block below delete the only copy of the original
  # config bytes.
  $KeepBackup = $true
  # rel -> { Existed=[bool], Bytes=[byte[]|null], BackupPath=[string|null] }.
  # Snapshot the ORIGINAL BYTES (not text): BOM, encoding and newline style are
  # preserved byte-for-byte on restore. $DoneSteps is the publish journal,
  # appended as each mutation COMMITS, and undone in strict reverse order.
  $FileBackups = @{}
  $DoneSteps = @()

  function Backup-Config($Rel) {
    if ($FileBackups.ContainsKey($Rel)) { return }
    $p = Join-Path $HerdrHome $Rel
    # Same shape as the live tree, under the persistent backup directory.
    $bak = Join-Path $BackupDir $Rel
    $bakDir = Split-Path -Parent $bak
    if (-not (Test-Path -LiteralPath $bakDir)) { New-Item -ItemType Directory -Force -Path $bakDir | Out-Null }
    if (Test-Path -LiteralPath $p) {
      # ReadAllBytes keeps BOM / original encoding / newline bytes intact; the
      # SAME bytes are written to disk so a failed rollback can still recover.
      $bytes = [IO.File]::ReadAllBytes($p)
      [IO.File]::WriteAllBytes($bak, $bytes)
      $FileBackups[$Rel] = [PSCustomObject]@{ Existed = $true; Bytes = $bytes; BackupPath = $bak }
    } else {
      # Absent before the transaction: a marker file records that fact.
      [IO.File]::WriteAllBytes("$bak.absent", [byte[]]@())
      $FileBackups[$Rel] = [PSCustomObject]@{ Existed = $false; Bytes = $null; BackupPath = $null }
    }
  }

  # Undo exactly what this transaction actually did, in reverse order. A step
  # is recorded only AFTER it succeeds, so a pre-snapshot failure or a failed
  # first `Move-Item` never reaches a restore that could delete the old mod
  # still sitting at the destination.
  function Restore-Transaction {
    # $true only when EVERY recorded step was undone; a failed step leaves the
    # on-disk backup directory in place for manual recovery.
    $ok = $true
    for ($i = $DoneSteps.Count - 1; $i -ge 0; $i--) {
      $step = $DoneSteps[$i]
      try {
        switch ($step) {
          'published-new-mod' {
            # Only a mod WE published may be deleted. It lives at $dest now.
            $dest = Join-Path $HerdrHome "mods\$ModName"
            if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
          }
          'moved-old-mod' {
            # Move the backed-up old mod back; never delete anything in place.
            if ($null -ne $OldModBackup -and (Test-Path -LiteralPath $OldModBackup)) {
              $dest = Join-Path $HerdrHome "mods\$ModName"
              if (Test-Path -LiteralPath $dest) { Remove-Item -LiteralPath $dest -Recurse -Force }
              Move-Item -LiteralPath $OldModBackup -Destination $dest -Force
            }
          }
          'wrote-layout'  { Restore-ConfigBytes 'layouts\Magpie.json' }
          'wrote-keys'    { Restore-ConfigBytes 'keys.json' }
          'wrote-manifest'{ Restore-ConfigBytes $ManifestRel }
        }
      } catch {
        $ok = $false
        # Warning stream (not output) so the returned flag stays a clean bool.
        Write-Warning "could not undo '$step' during rollback: $($_.Exception.Message)"
      }
    }
    return $ok
  }

  # Restore one config from its captured byte snapshot. Only called for files
  # this transaction actually wrote; an untouched file is never rewritten.
  function Restore-ConfigBytes($Rel) {
    if (-not $FileBackups.ContainsKey($Rel)) { return }
    $snap = $FileBackups[$Rel]
    $p = Join-Path $HerdrHome $Rel
    if (-not $snap.Existed) {
      if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
      return
    }
    $dir = Split-Path -Parent $p
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Write-BytesAtomic $p $snap.Bytes
  }

  try {
    # ---------------------------------------------------------- source tree --
    $ModSrc = $null
    if (-not [string]::IsNullOrEmpty($InstallerScriptRoot)) {
      $cand = Join-Path $InstallerScriptRoot "mods\$ModName"
      if (Test-Path -LiteralPath $cand) { $ModSrc = $cand }
    }

    if ($null -eq $ModSrc) {
      # remote bootstrap
      $ReleaseBase = if (-not [string]::IsNullOrEmpty($env:LOUPE_RELEASE_BASE)) { $env:LOUPE_RELEASE_BASE } else { 'https://github.com/dorokuma/loupe/releases' }
      $CurlProtoArgs = if ($ReleaseBase -match '^https://') { @('--proto', '=https', '--proto-redir', '=https') } else { @() }
      $V = $env:LOUPE_VERSION
      $Curl = Join-Path $env:SystemRoot 'System32\curl.exe'
      $Tar = Join-Path $env:SystemRoot 'System32\tar.exe'
      if ([string]::IsNullOrEmpty($V)) {
        $Url = & $Curl -fsSLI @CurlProtoArgs -o NUL -w '%{url_effective}' --max-time 30 '--' "$ReleaseBase/latest"
        if ($LASTEXITCODE -ne 0) { throw "install.ps1: could not resolve the latest release (curl exit $LASTEXITCODE)" }
        if (([string]$Url) -match '/tag/v([0-9]+\.[0-9]+\.[0-9]+)$') { $V = $Matches[1] }
      }
      if ([string]::IsNullOrEmpty($V) -or $V -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
        throw 'install.ps1: could not resolve a valid release version. Set LOUPE_VERSION=X.Y.Z and run again.'
      }
      $Tmp = Join-Path ([IO.Path]::GetTempPath()) ('loupe-' + [Guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
      function Get-File($Timeout, $Out, $Url) {
        for ($n = 0; $n -lt 3; $n++) {
          & $Curl -fsSL @CurlProtoArgs --max-time $Timeout -o "$Out" '--' $Url
          if ($LASTEXITCODE -eq 0) { return }
          Start-Sleep -Seconds 2
        }
        throw "install.ps1: download failed: $Url"
      }
      $TarballUrl = "$ReleaseBase/download/v$V/loupe-$V.tar.gz"
      Get-File 120 (Join-Path $Tmp 'pkg.tgz') $TarballUrl
      Get-File 30 (Join-Path $Tmp 'pkg.sha256') ($TarballUrl + '.sha256')
      $Want = (([string](Get-Content -Raw -LiteralPath (Join-Path $Tmp 'pkg.sha256'))).Trim() -split '\s+')[0].ToLowerInvariant()
      $Got = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Tmp 'pkg.tgz')).Hash.ToLowerInvariant()
      if ([string]::IsNullOrEmpty($Want) -or $Want -ne $Got) {
        throw "install.ps1: checksum mismatch for loupe-$V.tar.gz (published: $Want, actual: $Got). Nothing was installed."
      }
      $X = Join-Path $Tmp 'x'
      New-Item -ItemType Directory -Force -Path $X | Out-Null
      & $Tar xzf (Join-Path $Tmp 'pkg.tgz') -C $X
      if ($LASTEXITCODE -ne 0) { throw "install.ps1: could not unpack the release (tar exit $LASTEXITCODE)" }
      $ModSrc = Join-Path (Join-Path (Join-Path $X "loupe-$V") 'mods') $ModName
      if (-not (Test-Path -LiteralPath $ModSrc)) { throw 'install.ps1: the release is missing its mod; nothing was installed.' }
    }

    $LayoutRel = 'layouts\Magpie.json'
    $KeysRel = 'keys.json'

    # -------------------------------------------------------------- uninstall --
    if ($Uninstall) {
      Write-Output "Uninstalling $ModName from $HerdrHome ..."
      $manifest = Read-JsonConfig $ManifestRel (New-EmptyManifest)
      if (-not (Test-HasProp $manifest 'version') -or [int](Get-Prop $manifest 'version' 0) -lt 3) {
        $manifest = New-EmptyManifest
      }

      # Set when this uninstall really rewrote a config: only then does the
      # running window need to reload the layout.
      $configUpdated = $false
      $layout = Read-JsonConfig $LayoutRel $null
      if ($null -ne $layout) {
        $before = $layout | ConvertTo-Json -Depth 40
        if ((Get-Prop $manifest 'linkHandler' $null) -eq $ModName -and (Test-HasProp $layout 'link_handlers') -and $null -ne (Get-Prop $layout 'link_handlers' $null)) {
          $layout.link_handlers = @((Get-Prop $layout 'link_handlers' @()) | Where-Object { $_ -ne $ModName })
          if (@($layout.link_handlers).Count -eq 0) { $layout.PSObject.Properties.Remove('link_handlers') }
        }
        $cands = @(Get-IdCandidates $layout)
        $blocks = @((Get-Prop $manifest 'blocks' @()) | Where-Object { $null -ne $_ })
        if ($cands.Count -eq 1 -and $blocks.Count -eq 1) {
          $b = $blocks[0]; $c = $cands[0]
          if ($c.containerId -eq $b.containerId -and $c.index -eq $b.index -and (Test-CanonicalNode $c.node $c.containerId) -and (Test-DeepEqual $c.node $b.node)) {
            $container = Get-Container $layout $b.containerId
            if ($null -ne $container) {
              $kids = @($container.children)
              $newKids = @()
              for ($i = 0; $i -lt $kids.Count; $i++) { if ($i -ne $b.index) { $newKids += $kids[$i] } }
              $container.children = $newKids
            }
          }
        }
        # Unwrap the persistent trigger row using the manifest's STRUCTURED
        # ownership (rowId/triggerId/wrappedId/origSize). Without that record we
        # never touch the row. We remove only our own trigger node; the row is
        # unwrapped and the footer restored in place with its recorded original
        # size ONLY when nothing conflicts: exactly the wrapped footer remains,
        # the row still has the exact shape the installer wrote (id/type/size/
        # children, size px 32), and the footer's size is still the weight-1
        # flex we set. Any deviation (a same-row control, a resized row, an
        # edited footer size) means the user owns the row now: keep it and its
        # edits and remove ONLY our own trigger.
        $footer = Get-Prop $manifest 'footer' $null
        $rowRef = Find-ChildNodeInLayout $layout 'loupe-footer-row'
        if ((Test-FooterOwnership $footer) -and ($null -ne $rowRef) -and (Test-RowShape $rowRef.Node)) {
          $row = $rowRef.Node
          $triggerId = $footer.triggerId
          $wrappedId = if ((Test-HasProp $footer 'wrappedId') -and ($footer.wrappedId -is [string]) -and $footer.wrappedId) { $footer.wrappedId } else { 'sidebar-footer' }
          $origSize = Get-Prop $footer 'origSize' $null
          $kids = @($row.children)
          $remaining = @()
          foreach ($k in $kids) {
            $isOurs = ($null -ne $k -and $k -is [PSCustomObject] -and (Test-HasProp $k 'id') -and $k.id -eq $triggerId -and
              (Test-HasProp $k 'content') -and ($null -ne $k.content) -and ($k.content -is [PSCustomObject]) -and
              (Test-HasProp $k.content 'mod') -and $k.content.mod -eq $ModName)
            if (-not $isOurs) { $remaining += $k }
          }
          if ($remaining.Count -lt $kids.Count) {
            $only = if ($remaining.Count -eq 1) { $remaining[0] } else { $null }
            # The row is untouched ONLY in the exact shape the installer wrote:
            # id/type/size/children and nothing else, size px 32.
            $rowNames = @($row.PSObject.Properties.Name)
            $rowPristine = (($rowNames.Count -eq 4) -and
              (@($rowNames | Where-Object { $_ -notin @('id', 'type', 'size', 'children') }).Count -eq 0) -and
              (Test-HasProp $row 'size') -and
              (Test-DeepEqual $row.size ([PSCustomObject]@{ px = 32 })))
            # The wrapped footer still flexes at the weight-1 size we set.
            $childPristine = ($null -ne $only -and $only -is [PSCustomObject] -and (Test-HasProp $only 'id') -and $only.id -eq $wrappedId -and
              (Test-HasProp $only 'size') -and (Test-DeepEqual $only.size ([PSCustomObject]@{ weight = 1 })))
            if ($rowPristine -and $childPristine) {
              $node = Clone-Node $only
              if ($null -ne $origSize) { Set-NodeProp $node 'size' $origSize }
              elseif (Test-HasProp $node 'size') { $node.PSObject.Properties.Remove('size') }
              $rowRef.Children[$rowRef.Index] = $node
            }
            else { $row.children = $remaining }
          }
        }
        if (($layout | ConvertTo-Json -Depth 40) -ne $before) {
          Write-Utf8NoBom (Join-Path $HerdrHome $LayoutRel) ($layout | ConvertTo-Json -Depth 40)
          $configUpdated = $true
        }
      }

      $keys = Read-JsonConfig $KeysRel $null
      if ($null -ne $keys -and (Test-HasProp $keys 'global') -and $null -ne $keys.global) {
        $before = $keys | ConvertTo-Json -Depth 40
        $glob = Get-Prop $keys 'global' $null
        foreach ($k in @(Get-Prop $manifest 'keys' @())) {
          $kkey = Get-Prop $k 'key' $null; $kval = Get-Prop $k 'value' $null
          if ($null -ne $k -and $kkey -eq 'ctrl-shift-i' -and $kval -eq "layout.toggle:$ModName" -and (Get-Prop $glob 'ctrl-shift-i' $null) -eq $kval) {
            if (Test-HasProp $glob 'ctrl-shift-i') { $glob.PSObject.Properties.Remove('ctrl-shift-i') }
          }
        }
        if (($keys | ConvertTo-Json -Depth 40) -ne $before) {
          Write-Utf8NoBom (Join-Path $HerdrHome $KeysRel) ($keys | ConvertTo-Json -Depth 40)
          $configUpdated = $true
        }
      }

      foreach ($d in @("mods\$ModName", "data\$ModName")) {
        $p = Join-Path $HerdrHome $d
        if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }
      }
      if ($configUpdated) { Update-RunningLayout }
      Write-Output 'Uninstall complete.'
      $global:LASTEXITCODE = 0
      return
    }

    # ---------------------------------------------------------------- install --
    Invoke-Check $ModSrc

    $Stage = Join-Path $HerdrHome "mods\.$ModName-stage-$([Guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Force -Path (Join-Path $Stage 'mod\icons') | Out-Null
    foreach ($f in @(Get-ChildItem -LiteralPath $ModSrc -Filter '*.js' -File -Force)) {
      Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $Stage 'mod') -Force
    }
    Copy-Item -LiteralPath (Join-Path $ModSrc 'mod.json') -Destination (Join-Path $Stage 'mod') -Force
    if (Test-Path -LiteralPath (Join-Path $ModSrc 'VERSION')) {
      Copy-Item -LiteralPath (Join-Path $ModSrc 'VERSION') -Destination (Join-Path $Stage 'mod') -Force
    }
    Get-ChildItem -LiteralPath (Join-Path $ModSrc 'icons') -Filter '*.svg' -File | ForEach-Object {
      Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $Stage 'mod\icons') -Force
    }
    Invoke-Check (Join-Path $Stage 'mod')

    # ------------------------------------------------------ config patching --
    $layout = Read-JsonConfig $LayoutRel $null
    $keys = Read-JsonConfig $KeysRel $null
    $old = Read-JsonConfig $ManifestRel (New-EmptyManifest)
    if (-not (Test-HasProp $old 'version') -or [int](Get-Prop $old 'version' 0) -lt 3) { $old = New-EmptyManifest }
    $missing = @()
    $newLayoutText = $null
    $newKeysText = $null
    if ($null -eq $layout) { $missing += $LayoutRel }
    if ($null -eq $keys) { $missing += $KeysRel }

    $oldFooterRaw = Get-Prop $old 'footer' $null
    $manifest = [ordered]@{
      version = 3; mod = $ModName
      linkHandler = $(if ((Get-Prop $old 'linkHandler' $null) -eq $ModName) { $ModName } else { $null })
      blocks = @(); keys = @()
      # Carry over ONLY a proven structured ownership record; anything else
      # (legacy junk, absent) starts as null and is re-derived below.
      footer = $(if (Test-FooterOwnership $oldFooterRaw) { $oldFooterRaw } else { $null })
      installedAt = $(if (Get-Prop $old 'installedAt' $null) { Get-Prop $old 'installedAt' $null } else { (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') })
      updatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    }

    if ($null -ne $layout) {
      $before = $layout | ConvertTo-Json -Depth 40
      if (-not (Test-HasProp $layout 'link_handlers') -or $null -eq $layout.link_handlers) {
        $layout | Add-Member -NotePropertyName link_handlers -NotePropertyValue @() -Force
      }
      if (-not (@($layout.link_handlers) -contains $ModName)) {
        $layout.link_handlers = @($layout.link_handlers) + $ModName
        $manifest.linkHandler = $ModName
      }
      $cands = @(Get-IdCandidates $layout)
      $legal = @((Get-Prop $old 'blocks' @()) | Where-Object { $null -ne $_ })
      $managed = @()
      if ($cands.Count -eq 1 -and $legal.Count -eq 1) {
        $b = $legal[0]; $c = $cands[0]
        if ($c.containerId -eq $b.containerId -and $c.index -eq $b.index -and (Test-CanonicalNode $c.node $c.containerId) -and (Test-DeepEqual $c.node $b.node)) {
          $managed = @($b)
        }
      }
      $manifest.blocks = $managed
      # ---- persistent Loupe trigger: wrap sidebar-footer into a 32px row ----
      # Done BEFORE the panel-block insert so the recorded block index stays
      # valid. Only nodes in a layout `children` array can be wrapped or maintained,
      # and both shapes must match (footer = block, row = row with children). The
      # manifest records STRUCTURED ownership (rowId/triggerId/wrappedId/
      # origSize): an idempotent reinstall only re-adds a MISSING trigger or
      # updates a legacy 78px/34px/58px own trigger to the current 43px spec IN
      # PLACE without rewriting
      # its other fields or the row's other children.
      $footerRef = Find-ChildNodeInLayout $layout 'sidebar-footer'
      $rowRef = Find-ChildNodeInLayout $layout 'loupe-footer-row'
      $layoutRoot = Get-LayoutRoot $layout
      $rootIsRowId = (Test-HasProp $layoutRoot 'id') -and ($layoutRoot.id -is [string]) -and ($layoutRoot.id -ceq 'loupe-footer-row')
      $oldFooter = Get-Prop $old 'footer' $null
      $owned = Test-FooterOwnership $oldFooter
      $legacyNode = Get-Prop $oldFooter 'node' $null
      if ($null -ne $legacyNode -and $legacyNode -isnot [PSCustomObject]) { $legacyNode = $null }
      if ($null -ne $rowRef -and (Test-RowShape $rowRef.Node)) {
        # A `loupe-footer-row` is OURS to maintain only when the manifest
        # proves it: a valid structured footer record, or a legacy footer.node
        # migration. Without that proof the row is a user/manual row: never
        # claim it, never modify it, never register it, and never append an
        # orphan trigger into it.
        if ($owned -or ($null -ne $legacyNode)) {
          $row = $rowRef.Node
          $kids = @($row.children)
          $triggerId = 'loupe-trigger'
          # Placeholder test stays case-insensitive: any node whose id equals
          # the trigger id under -eq counts as an existing trigger, so we NEVER
          # append a second button beside it.
          $hasTrigger = $false
          foreach ($k in $kids) {
            if ($k -is [PSCustomObject] -and (Test-HasProp $k 'id') -and
                ($k.id -is [string]) -and $k.id -eq $triggerId) { $hasTrigger = $true; break }
          }
          # Only an EXACT match (ordinal id, ordinal mod 'loupe', legacy size
          # { px = 78 }, { px = 34 } or { px = 58 }) is authorized for in-place migration to 43px.
          $exactTrig = $null
          foreach ($k in $kids) {
            if ($k -is [PSCustomObject] -and (Test-HasProp $k 'id') -and
                ($k.id -is [string]) -and [string]::Equals($k.id, $triggerId, [StringComparison]::Ordinal)) { $exactTrig = $k; break }
          }
          if (-not $hasTrigger) { $row.children = @($kids + (New-TriggerBlockNode)) }
          if ($null -ne $exactTrig) {
            $kt = $exactTrig
            if ((Test-HasProp $kt 'content') -and ($kt.content -is [PSCustomObject]) -and (Test-HasProp $kt.content 'mod') -and
                (Test-HasProp $kt 'size') -and ($kt.size -is [PSCustomObject])) {
              $m = $kt.content.mod
              $sizeProps = @($kt.size.PSObject.Properties)
              if (($m -is [string]) -and [string]::Equals($m, 'loupe', [StringComparison]::Ordinal) -and
                  $sizeProps.Count -eq 1 -and [string]::Equals($sizeProps[0].Name, 'px', [StringComparison]::Ordinal)) {
                $px = $sizeProps[0].Value
                if (($px -is [int] -or $px -is [long]) -and ($px -eq 78 -or $px -eq 34 -or $px -eq 58)) { $kt.size.px = 43 }
              }
            }
          }
          if (-not $owned) {
            # Legacy migration: record the proven old ownership as the
            # structured record. The saved node supplies the true pre-wrap
            # size when present.
            $wrapped = $null
            foreach ($k in $kids) {
              if ($null -ne $k -and $k -is [PSCustomObject] -and (Test-HasProp $k 'id') -and $k.id -eq 'sidebar-footer' -and (Test-BlockShape $k)) { $wrapped = $k; break }
            }
            $sizeSrc = if ($null -ne $legacyNode) { $legacyNode } else { $wrapped }
            if ($null -ne $sizeSrc) {
              $origSize = if (Test-HasProp $sizeSrc 'size') { Clone-Node $sizeSrc.size } else { $null }
              $manifest['footer'] = [ordered]@{
                rowId = 'loupe-footer-row'; triggerId = 'loupe-trigger'; wrappedId = 'sidebar-footer'
                origSize = $origSize
              }
            }
          }
        }
      } elseif ($null -eq $rowRef -and (-not $rootIsRowId) -and $null -ne $footerRef -and (Test-BlockShape $footerRef.Node)) {
        # First wrap only when the id is free both at the real root and
        # among its descendants.
        $nodeToWrap = $footerRef.Node
        $origSize = if (Test-HasProp $nodeToWrap 'size') { Clone-Node $nodeToWrap.size } else { $null }
        $manifest['footer'] = [ordered]@{
          rowId = 'loupe-footer-row'; triggerId = 'loupe-trigger'; wrappedId = 'sidebar-footer'
          origSize = $origSize
        }
        $clone = Clone-Node $nodeToWrap
        Set-NodeProp $clone 'size' ([PSCustomObject]@{ weight = 1 })
        $footerRef.Children[$footerRef.Index] = [PSCustomObject]@{
          id = 'loupe-footer-row'; type = 'row'; size = [PSCustomObject]@{ px = 32 }
          children = @($clone, (New-TriggerBlockNode))
        }
      }
      $container = $null; $containerId = $null
      foreach ($cid in @('sheet', 'work-body')) {
        $found = Get-Container $layout $cid
        if ($null -ne $found) { $container = $found; $containerId = $cid; break }
      }
      if ($null -ne $container -and $managed.Count -eq 0 -and $cands.Count -eq 0) {
        $block = New-Block ($containerId -eq 'sheet')
        $kids = @($container.children)
        $panelIdx = -1
        for ($i = 0; $i -lt $kids.Count; $i++) { if ($null -ne $kids[$i] -and (Test-HasProp $kids[$i] 'id') -and $kids[$i].id -eq 'panel') { $panelIdx = $i } }
        $index = if ($panelIdx -ge 0) { $panelIdx + 1 } else { $kids.Count }
        $newKids = @()
        for ($i = 0; $i -lt $kids.Count; $i++) {
          if ($i -eq $index) { $newKids += $block }
          $newKids += $kids[$i]
        }
        if ($index -ge $kids.Count) { $newKids += $block }
        $container.children = $newKids
        $manifest.blocks = @([ordered]@{ containerId = $containerId; index = $index; node = $block })
      }
      if (($layout | ConvertTo-Json -Depth 40) -ne $before) {
        $newLayoutText = $layout | ConvertTo-Json -Depth 40
      }
    }

    if ($null -ne $keys) {
      $before = $keys | ConvertTo-Json -Depth 40
      if (-not (Test-HasProp $keys 'global') -or $null -eq $keys.global) {
        $keys | Add-Member -NotePropertyName global -NotePropertyValue ([PSCustomObject]@{}) -Force
      }
      $WANT = 'ctrl-shift-i'; $VALUE = "layout.toggle:$ModName"
      $glob = Get-Prop $keys 'global' $null
      $owned = @()
      foreach ($k in @(Get-Prop $old 'keys' @())) {
        $kkey = Get-Prop $k 'key' $null; $kval = Get-Prop $k 'value' $null
        if ($null -ne $k -and $kkey -eq $WANT -and $kval -eq $VALUE -and (Get-Prop $glob $WANT $null) -eq $VALUE) { $owned += $k }
      }
      $manifest.keys = $owned
      if (-not (Test-HasProp $glob $WANT)) {
        $taken = $false
        foreach ($p in $glob.PSObject.Properties) { if ([string]$p.Value -match [regex]::Escape($ModName)) { $taken = $true } }
        if (-not $taken) {
          $glob | Add-Member -NotePropertyName $WANT -NotePropertyValue $VALUE -Force
          if (-not (@($manifest.keys) | Where-Object { $_.key -eq $WANT })) {
            $manifest.keys = @($manifest.keys) + [ordered]@{ key = $WANT; value = $VALUE }
          }
        }
      }
      if (($keys | ConvertTo-Json -Depth 40) -ne $before) {
        $newKeysText = $keys | ConvertTo-Json -Depth 40
      }
    }

    # ------------------------------------------------- transactional publish --
    # All live mutations happen inside this try. We snapshot configs and move
    # the old mod dir aside FIRST; any failure restores in reverse order so the
    # user never loses the previous version or their config (#10).
    $newManifestText = $manifest | ConvertTo-Json -Depth 40
    $destMod = Join-Path $HerdrHome "mods\$ModName"
    try {
      # Snapshot the ORIGINAL BYTES of every config we are about to write.
      # A failure here happens BEFORE any live mutation: DoneSteps is still
      # empty, so Restore-Transaction cannot touch the old mod.
      Backup-Config $LayoutRel
      Backup-Config $KeysRel
      Backup-Config $ManifestRel
      # Move the old mod aside to a temp name in the same parent (atomic on
      # NTFS). Record the step ONLY after the move actually succeeded.
      if (Test-Path -LiteralPath $destMod) {
        $OldModBackup = Join-Path $HerdrHome "mods\.$ModName-old-$([Guid]::NewGuid().ToString('N'))"
        Move-Item -LiteralPath $destMod -Destination $OldModBackup -Force
        $DoneSteps += 'moved-old-mod'
      }
      # Publish new Mod, then configs (manifest LAST, matching install.sh).
      New-Item -ItemType Directory -Force -Path (Join-Path $HerdrHome 'mods') | Out-Null
      Move-Item -LiteralPath (Join-Path $Stage 'mod') -Destination $destMod -Force
      $DoneSteps += 'published-new-mod'
      if ($null -ne $newLayoutText) {
        Write-Utf8NoBom (Join-Path $HerdrHome $LayoutRel) $newLayoutText
        $DoneSteps += 'wrote-layout'
      }
      if ($null -ne $newKeysText) {
        Write-Utf8NoBom (Join-Path $HerdrHome $KeysRel) $newKeysText
        $DoneSteps += 'wrote-keys'
      }
      New-Item -ItemType Directory -Force -Path (Join-Path $HerdrHome 'data\loupe') | Out-Null
      Write-Utf8NoBom (Join-Path $HerdrHome $ManifestRel) $newManifestText
      $DoneSteps += 'wrote-manifest'
      # Old dir survived every publish step: retire its backup.
      if ($null -ne $OldModBackup -and (Test-Path -LiteralPath $OldModBackup)) {
        Remove-Item -LiteralPath $OldModBackup -Recurse -Force -ErrorAction SilentlyContinue
        $OldModBackup = $null
      }
      # Transaction committed: the original config bytes are no longer needed.
      if (Test-Path -LiteralPath $BackupDir) { Remove-Item -LiteralPath $BackupDir -Recurse -Force -ErrorAction SilentlyContinue }
      $BackupDir = $null
      $KeepBackup = $false
    } catch {
      $restoreOk = Restore-Transaction
      if ($restoreOk) {
        # Every mutation was undone, so the live tree matches its pre-transaction
        # state and the on-disk copy of the old config bytes can go.
        if (Test-Path -LiteralPath $BackupDir) { Remove-Item -LiteralPath $BackupDir -Recurse -Force -ErrorAction SilentlyContinue }
        $BackupDir = $null
        $KeepBackup = $false
      } else {
        # Keep the ORIGINAL config bytes on disk and report where they are: an
        # in-memory snapshot dies with this process.
        $KeepBackup = $true
        [Console]::Error.WriteLine("install.ps1: rollback FAILED. Original config bytes were KEPT for manual recovery at: $BackupDir")
        if ($null -ne $OldModBackup -and (Test-Path -LiteralPath $OldModBackup)) {
          [Console]::Error.WriteLine("install.ps1: the previous mod directory was KEPT at: $OldModBackup")
        }
      }
      throw
    }

    if ($missing.Count -gt 0) {
      Write-Output 'warning: herdr-app has not written these files yet:'
      foreach ($rel in $missing) { Write-Output "  - $rel" }
      Write-Output '  Start herdr-app once so it writes them, then run this installer again to'
      Write-Output '  add the Loupe panel and shortcut. The mod files are already in place.'
      Write-Output "Mod files installed: $destMod (panel and shortcut pending)"
    } else {
      Write-Output "Install complete: $destMod"
    }
    if ($null -ne $newLayoutText -or $null -ne $newKeysText) {
      Update-RunningLayout
      Write-Output 'If the Loupe panel or Ctrl+Shift+I does not show up yet, switch layouts or restart Herdr.'
    }
    Write-Output "Run 'herdr-app check $destMod' to verify the installed copy."
  } finally {
    if ($null -ne $Stage -and (Test-Path -LiteralPath $Stage)) {
      Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $Tmp -and (Test-Path -LiteralPath $Tmp)) {
      Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
    # A kept backup directory is the ONLY copy of the original config bytes:
    # never reap it when the rollback did not fully succeed.
    if (-not $KeepBackup -and $null -ne $BackupDir -and (Test-Path -LiteralPath $BackupDir)) {
      Remove-Item -LiteralPath $BackupDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  $global:LASTEXITCODE = 0
  return
} $PSScriptRoot $args