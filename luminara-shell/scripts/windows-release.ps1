[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('extract','assemble','verify')] [string]$Mode,
  [Parameter(Mandatory)][string]$Packages,
  [Parameter(Mandatory)][string]$Executables,
  [string]$Publisher = $env:WINDOWS_PUBLISHER_SUBJECT
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression.FileSystem
$targets = @{
  'Luminara-Desktop-win64.zip' = @('LuminaraDesktop.exe')
  'Luminara-Browser-win64-portable.zip' = @(
    'LuminaraBrowser.exe', 'App/chrome.exe', 'App/chrome_proxy.exe',
    'App/chrome_pwa_launcher.exe', 'App/elevated_tracing_service.exe',
    'App/elevation_service.exe', 'App/notification_helper.exe'
  )
}
if ($Mode -eq 'verify') {
  if ([string]::IsNullOrWhiteSpace($Publisher)) { throw 'Missing WINDOWS_PUBLISHER_SUBJECT' }
  $tool = Get-ChildItem -Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" |
    Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
  if (!$tool) { throw 'Windows SDK SignTool missing' }
}
if ($Mode -ne 'assemble') {
  New-Item -ItemType Directory -Path $Executables -ErrorAction Stop | Out-Null
}
foreach ($name in $targets.Keys) {
  $path = (Resolve-Path -LiteralPath (Join-Path $Packages $name)).Path
  $access = if ($Mode -eq 'assemble') { 'Update' } else { 'Read' }
  $zip = [IO.Compression.ZipFile]::Open($path, $access)
  try {
    $seen = @{}
    foreach ($entry in @($zip.Entries)) {
      $rel = $entry.FullName.Replace('\','/')
      if ($rel -notmatch '\.exe$') { continue }
      if ($rel -cnotin $targets[$name] -or $seen.ContainsKey($rel)) {
        throw "Unexpected or duplicate executable in $name - $rel"
      }
      $seen[$rel] = $true
      $file = [IO.Path]::GetFullPath((Join-Path $Executables ([IO.Path]::GetFileName($rel))))
      if ($Mode -eq 'assemble') {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing signed file $rel" }
        $entry.Delete()
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file, $rel) | Out-Null
        continue
      }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $file, $false)
      if ($Mode -eq 'verify') {
        $signature = Get-AuthenticodeSignature -LiteralPath $file
        if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode') {
          throw "Invalid embedded signature on $rel ($($signature.Status))"
        }
        $cert = $signature.SignerCertificate
        if ($cert.Subject -cne $Publisher -or $cert.Subject -eq $cert.Issuer) {
          throw "Unexpected publisher on $rel"
        }
        if (!$signature.TimeStamperCertificate) { throw "Missing timestamp on $rel" }
        & $tool.FullName verify /pa /all /tw /v $file
        if ($LASTEXITCODE -ne 0) { throw "SignTool verification failed for $rel" }
        Write-Output "Verified $rel publisher $Publisher certificate $($cert.Thumbprint)"
      }
    }
    foreach ($expected in $targets[$name]) {
      if (!$seen.ContainsKey($expected)) { throw "Missing executable $expected in $name" }
    }
  } finally { $zip.Dispose() }
}
