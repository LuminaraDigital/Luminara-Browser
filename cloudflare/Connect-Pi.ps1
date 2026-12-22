# Run from a trusted Windows session with the existing Cloudflare deployment environment.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
if (!$env:CLOUDFLARE_API_TOKEN -or $env:CLOUDFLARE_ACCOUNT_ID -notmatch '^[a-f0-9]{32}$') {
    [System.Windows.Forms.MessageBox]::Show('The current session needs the Cloudflare account ID and API token.', 'Pi setup')
    exit 1
}
$form = [System.Windows.Forms.Form]@{
    Text = 'Luminara Browser | Connect Pi'
    ClientSize = [System.Drawing.Size]::new(490,325)
    StartPosition = 'CenterScreen'
    FormBorderStyle = 'FixedDialog'
    MaximizeBox = $false
    Font = [System.Drawing.Font]::new('Segoe UI',10)
}
$form.Controls.Add([System.Windows.Forms.Label]@{
    Text = "Enter replacement keys for the luminara-browser Worker. Leave a field blank to keep its current setting."
    Left = 18; Top = 14; Width = 450; Height = 45
})
$boxes = [ordered]@{}
$top = 65
foreach ($name in 'GROQ_API_KEY','NVIDIA_API_KEY') {
    $form.Controls.Add([System.Windows.Forms.Label]@{Text=$name;Left=18;Top=$top;Width=420})
    $boxes[$name] = [System.Windows.Forms.TextBox]@{
        Left=18; Top=($top+25); Width=450; UseSystemPasswordChar=$true
    }
    $form.Controls.Add($boxes[$name])
    $top += 65
}
$publish = [System.Windows.Forms.CheckBox]@{
    Text='Also publish this workspace to browser.luminarasuite.com'
    Left=18; Top=200; Width=450; Height=30
}
$form.Controls.Add($publish)
$status = [System.Windows.Forms.Label]@{Left=18;Top=235;Width=455;Height=28}
$form.Controls.Add($status)
$save = [System.Windows.Forms.Button]@{Text='Save to Cloudflare';Left=295;Top=270;Width=170;Height=36}
$form.Controls.Add($save)
$save.Add_Click({
    $save.Enabled = $false
    $stage = 'Saving secrets'
    $saved = 0
    try {
        foreach ($name in $boxes.Keys) {
            $box = $boxes[$name]
            if (!$box.Text.Trim()) { continue }
            $prefix = if ($name -eq 'GROQ_API_KEY') { 'gsk_' } else { 'nvapi-' }
            if (!$box.Text.Trim().StartsWith($prefix)) {
                $status.Text = "Check the format of $name."
                return
            }
        }
        foreach ($name in $boxes.Keys) {
            $box = $boxes[$name]
            if (!$box.Text.Trim()) { continue }
            $status.Text = "Saving $name..."
            $form.Refresh()
            $params = @{
                Uri = "https://api.cloudflare.com/client/v4/accounts/$env:CLOUDFLARE_ACCOUNT_ID/workers/scripts/luminara-browser/secrets"
                Method = 'Put'
                MaximumRedirection = 0
                Headers = @{ Authorization = "Bearer $env:CLOUDFLARE_API_TOKEN" }
                ContentType = 'application/json'
                Body = (@{ name=$name; text=$box.Text.Trim(); type='secret_text' } | ConvertTo-Json -Compress)
            }
            $result = Invoke-RestMethod @params
            if (!$result.success) { throw 'Save failed' }
            $saved++
            $box.Clear()
        }
        if (!$saved -and !$publish.Checked) {
            $status.Text = 'Enter at least one key.'
            return
        }
        if ($publish.Checked) {
            $stage = 'Publishing the Worker'
            $status.Text = 'Publishing the Worker...'
            $form.Refresh()
            Push-Location (Split-Path -Parent $PSScriptRoot)
            try {
                & npx.cmd --offline --yes wrangler@4.176.2 deploy --keep-vars *> $null
                if ($LASTEXITCODE -ne 0) { throw 'Deploy failed' }
            } finally { Pop-Location }
        }
        $status.Text = "Done. $saved secret(s) updated."
        $publish.Checked = $false
    } catch {
        $status.Text = "$stage failed. $saved secret(s) updated."
    } finally {
        $params = $null
        $save.Enabled = $true
    }
})
try { [void]$form.ShowDialog() } finally { $form.Dispose() }
