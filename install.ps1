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
  function Write-Utf8NoBom($Path, $Text) {
    # Same-directory temp + replace: a crash can never leave a truncated config.
    $enc = New-Object System.Text.UTF8Encoding($false)
    $tmp = "$Path.tmp-$([Guid]::NewGuid().ToString('N'))"
    try {
      [IO.File]::WriteAllText($tmp, $Text, $enc)
      if ([IO.File]::Exists($Path)) { [IO.File]::Replace($tmp, $Path, $null) } else { [IO.File]::Move($tmp, $Path) }
    } finally {
      if ([IO.File]::Exists($tmp)) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    }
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
    if ($a -is [PSCustomObject] -or $b -is [PSCustomObject]) {
      $ka = @($a.PSObject.Properties.Name)
      $kb = @($b.PSObject.Properties.Name)
      if ($ka.Count -ne $kb.Count) { return $false }
      foreach ($k in $ka) {
        if (-not ($kb -contains $k)) { return $false }
        if (-not (Test-DeepEqual $a.$k $b.$k)) { return $false }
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
        if (($n.PSObject.Properties.Name -contains 'id') -and $n.id -eq $Id -and ($n.PSObject.Properties.Name -contains 'children')) {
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
        if ($null -ne $n -and ($n.PSObject.Properties.Name -contains 'id') -and $n.id -eq $ModName) {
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

  $Tmp = $null
  $Stage = $null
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
      $manifest = Read-JsonConfig $ManifestRel ([PSCustomObject]@{})
      if ($manifest.PSObject.Properties.Name -contains 'version' -and [int]$manifest.version -lt 3) {
        $manifest = [PSCustomObject]@{ version = 3; mod = $ModName; linkHandler = $null; blocks = @(); keys = @() }
      }

      $layout = Read-JsonConfig $LayoutRel $null
      if ($null -ne $layout) {
        $before = $layout | ConvertTo-Json -Depth 40
        if ($manifest.PSObject.Properties.Name -contains 'linkHandler' -and $manifest.linkHandler -eq $ModName -and ($layout.PSObject.Properties.Name -contains 'link_handlers') -and $null -ne $layout.link_handlers) {
          $layout.link_handlers = @($layout.link_handlers | Where-Object { $_ -ne $ModName })
          if (@($layout.link_handlers).Count -eq 0) { $layout.PSObject.Properties.Remove('link_handlers') }
        }
        $cands = @(Get-IdCandidates $layout)
        $blocks = @($manifest.blocks | Where-Object { $null -ne $_ })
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
        if (($layout | ConvertTo-Json -Depth 40) -ne $before) {
          Write-Utf8NoBom (Join-Path $HerdrHome $LayoutRel) ($layout | ConvertTo-Json -Depth 40)
        }
      }

      $keys = Read-JsonConfig $KeysRel $null
      if ($null -ne $keys -and ($keys.PSObject.Properties.Name -contains 'global') -and $null -ne $keys.global) {
        $before = $keys | ConvertTo-Json -Depth 40
        foreach ($k in @($manifest.keys)) {
          if ($null -ne $k -and $k.key -eq 'ctrl-shift-i' -and $k.value -eq "layout.toggle:$ModName" -and $keys.global.'ctrl-shift-i' -eq $k.value) {
            $keys.global.PSObject.Properties.Remove('ctrl-shift-i')
          }
        }
        if (($keys | ConvertTo-Json -Depth 40) -ne $before) {
          Write-Utf8NoBom (Join-Path $HerdrHome $KeysRel) ($keys | ConvertTo-Json -Depth 40)
        }
      }

      foreach ($d in @("mods\$ModName", "data\$ModName")) {
        $p = Join-Path $HerdrHome $d
        if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }
      }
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
    $old = Read-JsonConfig $ManifestRel ([PSCustomObject]@{})
    $missing = @()
    if ($null -eq $layout) { $missing += $LayoutRel }
    if ($null -eq $keys) { $missing += $KeysRel }

    $manifest = [ordered]@{
      version = 3; mod = $ModName
      linkHandler = $(if ($old.PSObject.Properties.Name -contains 'linkHandler' -and $old.linkHandler -eq $ModName) { $ModName } else { $null })
      blocks = @(); keys = @()
      installedAt = $(if ($old.PSObject.Properties.Name -contains 'installedAt' -and $old.installedAt) { $old.installedAt } else { (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') })
      updatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    }

    if ($null -ne $layout) {
      $before = $layout | ConvertTo-Json -Depth 40
      if (-not ($layout.PSObject.Properties.Name -contains 'link_handlers') -or $null -eq $layout.link_handlers) {
        $layout | Add-Member -NotePropertyName link_handlers -NotePropertyValue @() -Force
      }
      if (-not (@($layout.link_handlers) -contains $ModName)) {
        $layout.link_handlers = @($layout.link_handlers) + $ModName
        $manifest.linkHandler = $ModName
      }
      $cands = @(Get-IdCandidates $layout)
      $legal = @($old.blocks | Where-Object { $null -ne $_ })
      $managed = @()
      if ($cands.Count -eq 1 -and $legal.Count -eq 1) {
        $b = $legal[0]; $c = $cands[0]
        if ($c.containerId -eq $b.containerId -and $c.index -eq $b.index -and (Test-CanonicalNode $c.node $c.containerId) -and (Test-DeepEqual $c.node $b.node)) {
          $managed = @($b)
        }
      }
      $manifest.blocks = $managed
      $container = $null; $containerId = $null
      foreach ($cid in @('sheet', 'work-body')) {
        $found = Get-Container $layout $cid
        if ($null -ne $found) { $container = $found; $containerId = $cid; break }
      }
      if ($null -ne $container -and $managed.Count -eq 0 -and $cands.Count -eq 0) {
        $block = New-Block ($containerId -eq 'sheet')
        $kids = @($container.children)
        $panelIdx = -1
        for ($i = 0; $i -lt $kids.Count; $i++) { if ($null -ne $kids[$i] -and ($kids[$i].PSObject.Properties.Name -contains 'id') -and $kids[$i].id -eq 'panel') { $panelIdx = $i } }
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
        Write-Utf8NoBom (Join-Path $HerdrHome $LayoutRel) ($layout | ConvertTo-Json -Depth 40)
      }
    }

    if ($null -ne $keys) {
      $before = $keys | ConvertTo-Json -Depth 40
      if (-not ($keys.PSObject.Properties.Name -contains 'global') -or $null -eq $keys.global) {
        $keys | Add-Member -NotePropertyName global -NotePropertyValue ([PSCustomObject]@{}) -Force
      }
      $WANT = 'ctrl-shift-i'; $VALUE = "layout.toggle:$ModName"
      $owned = @()
      foreach ($k in @($old.keys)) {
        if ($null -ne $k -and $k.key -eq $WANT -and $k.value -eq $VALUE -and $keys.global.$WANT -eq $VALUE) { $owned += $k }
      }
      $manifest.keys = $owned
      if (-not ($keys.global.PSObject.Properties.Name -contains $WANT)) {
        $taken = $false
        foreach ($p in $keys.global.PSObject.Properties) { if ([string]$p.Value -match [regex]::Escape($ModName)) { $taken = $true } }
        if (-not $taken) {
          $keys.global | Add-Member -NotePropertyName $WANT -NotePropertyValue $VALUE -Force
          if (-not (@($manifest.keys) | Where-Object { $_.key -eq $WANT })) {
            $manifest.keys = @($manifest.keys) + [ordered]@{ key = $WANT; value = $VALUE }
          }
        }
      }
      if (($keys | ConvertTo-Json -Depth 40) -ne $before) {
        Write-Utf8NoBom (Join-Path $HerdrHome $KeysRel) ($keys | ConvertTo-Json -Depth 40)
      }
    }

    # Publish the mod directory (replace any old copy), then the manifest.
    $destMod = Join-Path $HerdrHome "mods\$ModName"
    if (Test-Path -LiteralPath $destMod) { Remove-Item -LiteralPath $destMod -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Join-Path $HerdrHome 'mods') | Out-Null
    Move-Item -LiteralPath (Join-Path $Stage 'mod') -Destination $destMod -Force
    New-Item -ItemType Directory -Force -Path (Join-Path $HerdrHome 'data\loupe') | Out-Null
    Write-Utf8NoBom (Join-Path $HerdrHome $ManifestRel) ($manifest | ConvertTo-Json -Depth 40)

    if ($missing.Count -gt 0) {
      Write-Output 'warning: herdr-app has not written these files yet:'
      foreach ($rel in $missing) { Write-Output "  - $rel" }
      Write-Output '  Start herdr-app once so it writes them, then run this installer again to'
      Write-Output '  add the Loupe panel and shortcut. The mod files are already in place.'
      Write-Output "Mod files installed: $destMod (panel and shortcut pending)"
    } else {
      Write-Output "Install complete: $destMod"
    }
    Write-Output "Run 'herdr-app check $destMod' to verify the installed copy."
  } finally {
    if ($null -ne $Stage -and (Test-Path -LiteralPath $Stage)) {
      Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $Tmp -and (Test-Path -LiteralPath $Tmp)) {
      Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  $global:LASTEXITCODE = 0
  return
} $PSScriptRoot $args