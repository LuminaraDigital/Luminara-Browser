# Run after building the desktop app. The launcher keeps client credentials out of command arguments and files.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet("Gmail","Outlook")][string]$Provider,
  [string]$GoogleClientFile,
  [string]$ExpectedProject,
  [switch]$CheckOnly,
  [switch]$Delivery
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root "node_modules\electron\dist\electron.exe"
$bundle = Join-Path $root "dist\main\index.js"
if (!(Test-Path -LiteralPath $electron) -or !(Test-Path -LiteralPath $bundle) -or
    !(Select-String -LiteralPath $bundle -SimpleMatch "LUMINARA_TRIAL_RECIPIENT" -Quiet)) {
  throw "Build this checkout with npm run build before starting a trial."
}
$key = "LUMINARA_" + $Provider.ToUpperInvariant() + "_DELIVERY"
if ($Delivery -and [Environment]::GetEnvironmentVariable($key) -cne "reviewed") {
  throw "Delivery requires an independently reviewed build and the existing provider release flag. Run without -Delivery for a read-only trial."
}
if ($GoogleClientFile -or $ExpectedProject -or $CheckOnly) {
  if ($Provider -ne "Gmail" -or !$GoogleClientFile -or !$ExpectedProject) {
    throw "Supply both the Google desktop JSON file and expected test project ID for Gmail."
  }
  try {
    $google = (Get-Content -LiteralPath $GoogleClientFile -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop).installed
  } catch { throw "Could not read Google desktop credentials. Select the downloaded JSON file." }
  if (!$google -or $google.project_id -cne $ExpectedProject -or
      $google.client_id -cnotmatch '^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$' -or
      $google.client_secret -isnot [string] -or $google.client_secret -notmatch '^[a-zA-Z0-9_-]+$') {
    throw "Expected a Desktop app credential for the designated test project. Check the download and project."
  }
  if ($CheckOnly) {
    Write-Host "Desktop credential structure and project match. No sign-in or network request made."
    return
  }
}
$sender = (Read-Host "Primary email address of the dedicated test mailbox").Trim()
$recipient = (Read-Host "Address of the second controlled mailbox").Trim()
foreach ($address in @($sender,$recipient)) {
  if ($address -notmatch '^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$') { throw "Use a plain email address." }
}
if ($sender -eq $recipient) { throw "Use two distinct test accounts." }
$id = if ($GoogleClientFile) { $google.client_id } else { (Read-Host "Desktop client ID").Trim() }
if (!$id) {throw "A desktop client ID is required."}
$profile = Join-Path $env:LOCALAPPDATA ("Luminara-Trials\" + [guid]::NewGuid().ToString("N"))
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.FileName = $electron
$info.WorkingDirectory = $root
$info.Arguments = '. --user-data-dir="' + $profile + '"'
$info.UseShellExecute = $false
$child = $info.EnvironmentVariables
foreach ($name in @($child.Keys)) {
  if ($name -match '^(LUMINARA_|ELECTRON_|NODE_OPTIONS$|NODE_TLS_REJECT_UNAUTHORIZED$)') { $child.Remove($name) }
}
$child["LUMINARA_MAIL_TRIAL"] = "1"
$child["LUMINARA_TRIAL_SENDER"] = $sender
$child["LUMINARA_TRIAL_RECIPIENT"] = $recipient
if ($Delivery) { $child[$key] = "reviewed" }
if ($Provider -eq "Outlook") {
  $child["LUMINARA_OUTLOOK_CLIENT_ID"] = $id
} elseif ($GoogleClientFile) {
  $child["LUMINARA_GMAIL_CLIENT_ID"] = $id
  $child["LUMINARA_GMAIL_CLIENT_SECRET"] = $google.client_secret
  $google = $null
} else {
  $child["LUMINARA_GMAIL_CLIENT_ID"] = $id
  $secret = Read-Host "Google desktop client secret (never your password)" -AsSecureString
  if (!$secret.Length) {throw "Client secret required."}
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
  try {
    $child["LUMINARA_GMAIL_CLIENT_SECRET"] = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    $secret.Dispose()
  }
}
try {
  Write-Host "New isolated trial profile at $profile"
  Write-Host "Disconnect Mail before exiting. Remove the trial profile after closing the app."
  $process = [Diagnostics.Process]::Start($info)
} finally {
  $child.Remove("LUMINARA_GMAIL_CLIENT_SECRET")
}
$process.WaitForExit()
if ($process.ExitCode -ne 0) {throw "The trial app exited with an error."}
