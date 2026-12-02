# Windows PowerShell 5.1 launcher. Never authorize or elevate the installer here.
# The foreground broker exits after launching an independent WPF helper.
param([Parameter(Mandatory = $true)][string]$RequestPath)
$ErrorActionPreference = 'Stop'
$directory = Split-Path -Parent $PSCommandPath
$session = Split-Path -Leaf $directory
try {
    if ($session -notmatch '^[a-f0-9-]{36}$' -or
        [IO.Path]::GetFullPath($RequestPath) -cne (Join-Path $directory 'request.json')) {
        throw 'Invalid update launcher request.'
    }
    if ([IO.File]::Exists((Join-Path $directory 'cancel.json'))) { throw 'Update cancelled.' }
    $helper = Join-Path $directory 'windows-install.ps1'
    $powershell = Join-Path $PSHOME 'powershell.exe'
    if (-not [IO.File]::Exists($helper) -or -not [IO.File]::Exists($powershell) -or
        $helper.Contains('"') -or $RequestPath.Contains('"')) { throw 'Invalid helper path.' }
    $arguments = @('-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
        '-File', ('"' + $helper + '"'), '-RequestPath', ('"' + $RequestPath + '"'))
    # Do not use Node's DETACHED_PROCESS for powershell.exe. On real Windows
    # it exited 0 without running even a one-line probe. Start-Process creates
    # the independent console/process lifetime needed for WPF and NSIS.
    $child = Start-Process -FilePath $powershell -ArgumentList $arguments -WorkingDirectory $directory -WindowStyle Normal -PassThru
    $file = Join-Path $directory 'launcher.json'
    $temp = "$file.$PID.tmp"
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($temp, (@{ session = $session; helperPid = $child.Id } | ConvertTo-Json), $utf8)
    [IO.File]::Move($temp, $file)
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
