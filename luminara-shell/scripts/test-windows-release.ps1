$ErrorActionPreference = 'Stop'
$gate = Join-Path $PSScriptRoot 'windows-release.ps1'
$tool = Get-ChildItem -Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" |
  Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
$publisher = (Get-AuthenticodeSignature $tool.FullName).SignerCertificate.Subject
$root = Join-Path ([IO.Path]::GetTempPath()) ('sign-test-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $root | Out-Null
$fixtures = @{
  'Luminara-Desktop-win64.zip' = @('LuminaraDesktop.exe')
  'Luminara-Browser-win64-portable.zip' = @('LuminaraBrowser.exe','App/chrome.exe','App/chrome_proxy.exe',
    'App/chrome_pwa_launcher.exe','App/elevated_tracing_service.exe','App/elevation_service.exe','App/notification_helper.exe')
}
function Assert-Rejected([string]$subject, [string]$pattern) {
  try {
    & $gate verify $root (Join-Path $root ([guid]::NewGuid().ToString())) -Publisher $subject | Out-Null
    throw "Unexpected acceptance for $pattern"
  } catch {
    if ($_.Exception.Message -notlike $pattern) { throw }
  }
}
try {
  foreach ($name in $fixtures.Keys) {
    $archive = [IO.Compression.ZipFile]::Open((Join-Path $root $name), 'Create')
    try {
      foreach ($file in $fixtures[$name]) {
        [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $tool.FullName, $file) | Out-Null
      }
    } finally { $archive.Dispose() }
  }
  $stage = Join-Path $root 'stage'
  & $gate extract $root $stage
  & $gate assemble $root $stage
  & $gate verify $root (Join-Path $root 'verified') -Publisher $publisher | Out-Null
  Assert-Rejected 'CN=Wrong Publisher' 'Unexpected publisher*'
  $target = Join-Path $stage 'LuminaraDesktop.exe'
  $bytes = [IO.File]::ReadAllBytes($target)
  $bytes[1024] = $bytes[1024] -bxor 1
  [IO.File]::WriteAllBytes($target, $bytes)
  & $gate assemble $root $stage
  Assert-Rejected $publisher 'Invalid embedded signature*'
  $zip = [IO.Compression.ZipFile]::Open((Join-Path $root 'Luminara-Desktop-win64.zip'), 'Update')
  try { $zip.GetEntry('LuminaraDesktop.exe').Delete() } finally { $zip.Dispose() }
  Assert-Rejected $publisher 'Missing executable*'
  Write-Output 'Windows gate passed signed, wrong publisher, tampered and missing EXE fixtures.'
} finally {
  $base = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
  if ((Split-Path $root -Parent).TrimEnd('\') -eq $base.TrimEnd('\') -and (Split-Path $root -Leaf) -match '^sign-test-[a-f0-9-]{36}$') {
    Remove-Item -LiteralPath $root -Recurse -Force
  }
}
