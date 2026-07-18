'use strict';

const { PS1_FILENAME } = require('./confhomeMirror/transShPatch');

function psSingleQuote(value) {
  return String(value == null ? '' : value).replace(/'/g, "''");
}

function buildPowerShell({ password, rdpPort = 3389, callbackUrl, maxMinutes = 10 }) {
  const pwd = psSingleQuote(password);
  const callback = psSingleQuote(callbackUrl);
  const port = Number(rdpPort) || 3389;
  const minutes = Math.max(3, Math.min(20, Number(maxMinutes) || 10));

  return String.raw`$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Password = '${pwd}'
$RdpPort = ${port}
$CallbackUrl = '${callback}'
$TaskName = 'RdpBotFinalize'
$Root = Join-Path $env:ProgramData 'RdpReady'
$Log = Join-Path $Root 'finalize.log'
New-Item -ItemType Directory -Force -Path $Root | Out-Null

function Write-ReadyLog([string]$Message) {
  try { Add-Content -LiteralPath $Log -Value (('[{0:u}] {1}' -f (Get-Date), $Message)) } catch {}
}

$native = @"
using System;
using System.Runtime.InteropServices;
public static class RdpCredentialVerifier {
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool LogonUser(string username, string domain, string password, int logonType, int logonProvider, out IntPtr token);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr token);
}
"@
try { Add-Type -TypeDefinition $native -ErrorAction Stop } catch { }

function Get-BuiltinAdministratorName {
  $account = $null
  try {
    $account = Get-CimInstance Win32_UserAccount -Filter "LocalAccount=True" -ErrorAction Stop |
      Where-Object { [string]$_.SID -match '-500$' } | Select-Object -First 1
  } catch {
    try {
      $account = Get-WmiObject Win32_UserAccount -Filter "LocalAccount=True" -ErrorAction Stop |
        Where-Object { [string]$_.SID -match '-500$' } | Select-Object -First 1
    } catch { }
  }
  if ($account -and $account.Name) { return [string]$account.Name }
  return 'Administrator'
}

function Set-AdministratorReady([string]$AdminName) {
  $user = [ADSI]("WinNT://./{0},user" -f $AdminName)
  $user.SetPassword($Password)
  $flags = [int]$user.UserFlags.Value
  $user.UserFlags = ($flags -band (-bnot 2))
  $user.SetInfo()
  & net.exe user "$AdminName" /active:yes | Out-Null
  & net.exe user "$AdminName" /passwordchg:yes | Out-Null
  & net.exe accounts /maxpwage:unlimited | Out-Null
}

function Set-RdpReady {
  & reg.exe add 'HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server' /v fDenyTSConnections /t REG_DWORD /d 0 /f | Out-Null
  & reg.exe add 'HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' /v UserAuthentication /t REG_DWORD /d 1 /f | Out-Null
  & reg.exe add 'HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' /v SecurityLayer /t REG_DWORD /d 1 /f | Out-Null
  & reg.exe add 'HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp' /v PortNumber /t REG_DWORD /d $RdpPort /f | Out-Null
  & sc.exe config TermService start= auto | Out-Null
  try {
    $svc = Get-Service -Name TermService -ErrorAction Stop
    if ($svc.Status -eq 'Running') { Restart-Service -Name TermService -Force -ErrorAction Stop }
    else { Start-Service -Name TermService -ErrorAction Stop }
  } catch {
    & sc.exe start TermService | Out-Null
  }
  & netsh.exe advfirewall firewall delete rule name='RDP Bot Managed Port' | Out-Null
  & netsh.exe advfirewall firewall add rule name='RDP Bot Managed Port' dir=in action=allow protocol=TCP localport=$RdpPort profile=any | Out-Null
  try { Enable-NetFirewallRule -DisplayGroup 'Remote Desktop' -ErrorAction SilentlyContinue | Out-Null } catch { }
}

function Test-Credential([string]$AdminName) {
  $token = [IntPtr]::Zero
  # LOGON32_LOGON_INTERACTIVE (2) proves the exact local password can create
  # an interactive token, which is the closest local proof to an RDP sign-in.
  $ok = [RdpCredentialVerifier]::LogonUser($AdminName, $env:COMPUTERNAME, $Password, 2, 0, [ref]$token)
  if ($token -ne [IntPtr]::Zero) { [RdpCredentialVerifier]::CloseHandle($token) | Out-Null }
  return [bool]$ok
}

function Test-RdpListener {
  try {
    $conn = Get-NetTCPConnection -State Listen -LocalPort $RdpPort -ErrorAction Stop | Select-Object -First 1
    if ($conn) { return $true }
  } catch { }
  $pattern = ':${port}\s+.*LISTENING'
  return [bool]((& netstat.exe -ano -p tcp 2>$null | Select-String -Pattern $pattern | Select-Object -First 1))
}

function Get-OsCaption {
  try {
    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
    return [string]$os.Caption
  } catch {
    try { return [string](Get-WmiObject Win32_OperatingSystem -ErrorAction Stop).Caption } catch { return '' }
  }
}

function Send-Proof([hashtable]$Payload) {
  $json = $Payload | ConvertTo-Json -Compress
  try {
    Invoke-RestMethod -Method Post -Uri $CallbackUrl -ContentType 'application/json' -Body $json -TimeoutSec 20 | Out-Null
    return $true
  } catch {
    try {
      $wc = New-Object System.Net.WebClient
      $wc.Headers['Content-Type'] = 'application/json'
      $wc.UploadString($CallbackUrl, 'POST', $json) | Out-Null
      return $true
    } catch {
      Write-ReadyLog ('callback failed: ' + $_.Exception.Message)
      return $false
    }
  }
}

function Cleanup-Finalizer {
  try { & schtasks.exe /Delete /TN $TaskName /F | Out-Null } catch { }
  try { Remove-Item -LiteralPath (Join-Path $env:SystemDrive 'windows-rdp-finalize.bat') -Force -ErrorAction SilentlyContinue } catch { }
  try {
    $self = $MyInvocation.MyCommand.Path
    if (-not $self) { $self = $PSCommandPath }
    if ($self) {
      Start-Process -WindowStyle Hidden -FilePath 'cmd.exe' -ArgumentList '/c', ('ping 127.0.0.1 -n 3 >nul & del /f /q "{0}"' -f $self) | Out-Null
    }
  } catch { }
}

$Deadline = (Get-Date).AddMinutes(${minutes})
$LastError = ''
$AdminName = Get-BuiltinAdministratorName
Write-ReadyLog ("finalizer started; administrator={0}; port={1}" -f $AdminName, $RdpPort)
# SetupComplete has already launched us asynchronously. A short settling delay
# lets the network configuration scripts and Windows services finish applying.
Start-Sleep -Seconds 8
while ((Get-Date) -lt $Deadline) {
  try {
    $AdminName = Get-BuiltinAdministratorName
    Set-AdministratorReady $AdminName
    Set-RdpReady
    Start-Sleep -Seconds 4

    $account = [ADSI]("WinNT://./{0},user" -f $AdminName)
    $accountEnabled = (([int]$account.UserFlags.Value -band 2) -eq 0)
    $credentialVerified = Test-Credential $AdminName
    $service = Get-Service -Name TermService -ErrorAction Stop
    $termServiceRunning = ($service.Status -eq 'Running')
    $rdpListening = Test-RdpListener
    $osCaption = Get-OsCaption

    Write-ReadyLog ("checks admin={0} account={1} credential={2} service={3} listener={4}" -f $AdminName, $accountEnabled, $credentialVerified, $termServiceRunning, $rdpListening)
    if ($accountEnabled -and $credentialVerified -and $termServiceRunning -and $rdpListening) {
      $proof = @{
        status = 'ok'
        adminUsername = $AdminName
        accountEnabled = $true
        credentialVerified = $true
        termServiceRunning = $true
        rdpListening = $true
        rdpPort = $RdpPort
        computerName = $env:COMPUTERNAME
        windowsVersion = [Environment]::OSVersion.VersionString
        osCaption = $osCaption
        checkedAt = (Get-Date).ToUniversalTime().ToString('o')
      }
      if (Send-Proof $proof) {
        Write-ReadyLog 'proof accepted by bot; finalizer completed'
        Cleanup-Finalizer
        exit 0
      }
    }
  } catch {
    $LastError = $_.Exception.Message
    Write-ReadyLog ('attempt failed: ' + $LastError)
  }
  Start-Sleep -Seconds 8
}

try {
  Send-Proof @{
    status = 'failed'
    adminUsername = $AdminName
    accountEnabled = $false
    credentialVerified = $false
    termServiceRunning = $false
    rdpListening = $false
    rdpPort = $RdpPort
    osCaption = (Get-OsCaption)
    error = $(if ($LastError) { $LastError } else { 'Windows finalizer deadline reached without all readiness checks passing.' })
    checkedAt = (Get-Date).ToUniversalTime().ToString('o')
  } | Out-Null
} catch { }
Write-ReadyLog 'finalizer timed out'
Cleanup-Finalizer
exit 1
`;
}

// Tiny, non-blocking SetupComplete/GPO launcher. The large PowerShell program
// is downloaded as a separate .ps1 file, avoiding cmd.exe's ~8191-character
// command-line limit. A SYSTEM scheduled task survives an extra Windows reboot;
// `/Run` starts it immediately, while `start /b` is a fallback if Task Scheduler
// is not ready yet. The launcher returns 0 so it never blocks later setup work.
function buildWindowsFinalizeBat() {
  return [
    '@echo off',
    'setlocal EnableExtensions',
    'set "TASK=RdpBotFinalize"',
    `set "PS1=%SystemDrive%\\${PS1_FILENAME}"`,
    'set "LOG=%ProgramData%\\RdpReady\\launcher.log"',
    'if not exist "%ProgramData%\\RdpReady" mkdir "%ProgramData%\\RdpReady"',
    'echo [%DATE% %TIME%] registering asynchronous finalizer>>"%LOG%"',
    'if not exist "%PS1%" (echo [%DATE% %TIME%] ERROR missing %PS1%>>"%LOG%" & exit /b 91)',
    'schtasks.exe /Create /TN "%TASK%" /SC ONSTART /RU SYSTEM /RL HIGHEST /F /TR "powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File %PS1%" >>"%LOG%" 2>&1',
    'set "CREATE_RC=%ERRORLEVEL%"',
    'if "%CREATE_RC%"=="0" schtasks.exe /Run /TN "%TASK%" >>"%LOG%" 2>&1',
    'if not "%CREATE_RC%"=="0" start "" /b powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%PS1%" >>"%LOG%" 2>&1',
    'echo [%DATE% %TIME%] launcher complete create_rc=%CREATE_RC%>>"%LOG%"',
    'exit /b 0',
    '',
  ].join('\r\n');
}

module.exports = { buildPowerShell, buildWindowsFinalizeBat };
