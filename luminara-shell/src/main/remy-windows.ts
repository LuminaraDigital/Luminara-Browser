import { execFile } from "node:child_process";
import path from "node:path";
import type { Choice } from "../shared/remy";

// Fixed Windows PowerShell program. Window names, request data and model output are never code.
const program = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$q=[Console]::ReadLine() | ConvertFrom-Json
function emit($data) { [Console]::WriteLine((ConvertTo-Json -InputObject $data -Depth 5 -Compress)) }
function identity($p) { "$($p.Id):$($p.StartTime.Ticks):$($p.MainWindowHandle.ToInt64())" }
$windows=@(Get-Process | Where-Object {
  $_.MainWindowHandle -ne 0 -and $_.Id -ne $q.exclude -and
  $_.ProcessName -notmatch '^(CredentialUIBroker|LogonUI|consent|KeePass.*|1Password|Bitwarden|LockApp|WindowsTerminal|powershell.*|cmd|pwsh|electron|LuminaraDesktop)$'
})
if (!$q.target) {
  $list=@(foreach ($p in $windows) {
    try { if ($p.StartTime) { @{id=(identity $p);label="$($p.ProcessName) · $($p.MainWindowTitle)" } } } catch {}
  })
  emit @{windows=$list}
  exit
}
$p=$windows | Where-Object { try { (identity $_) -ceq $q.target } catch { $false } } | Select-Object -First 1
if (!$p) { throw 'No matching window' }
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root=[Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
$walker=[Windows.Automation.TreeWalker]::ControlViewWalker
$queue=[Collections.Queue]::new()
$queue.Enqueue($root)
$rows=[Collections.ArrayList]::new()
$handlers=[Collections.ArrayList]::new()
$notes=[Collections.ArrayList]::new()
function offer($action,$label,$pattern) {
  $null=$rows.Add(@{ action=$action;label=$label;key=(($node.GetRuntimeId() -join '.') + '|' + $c.BoundingRectangle + '|' + $pattern.Current.IsSelected + '|' + $pattern.Current.VerticalScrollPercent) })
  $null=$handlers.Add($pattern)
}
$count=0
while ($queue.Count -and $count++ -lt 240 -and $rows.Count -lt 80) {
  $node=$queue.Dequeue()
  $c=$node.Current
  if ($c.ProcessId -ne $p.Id -or $c.IsPassword -or $c.IsOffscreen) { continue }
  $kind=$c.ControlType.ProgrammaticName.Split('.')[-1]
  if ($kind -in 'Edit','ComboBox' -or $c.ClassName -match 'Edit|Password|TextBox') { continue }
  $name=''
  if ($kind -in 'Window','Text','Button','ListItem','TreeItem','Hyperlink','TabItem','Document','Heading') {
    $name=($c.Name -replace '\s+',' ').Trim()
  }
  if ($name.Length -gt 180) { $name=$name.Substring(0,180) }
  if ($name -and $notes.Count -lt 65) { $null=$notes.Add($name) }
  $label="$kind $name".Trim()
  $pattern=$null
  if ($c.IsEnabled) {
    if ($node.TryGetCurrentPattern([Windows.Automation.ScrollPattern]::Pattern,[ref]$pattern) -and $pattern.Current.VerticallyScrollable) {
      offer 'Scroll down' $label $pattern
      offer 'Scroll up' $label $pattern
    }
    if ($name -and $kind -eq 'TabItem' -and $node.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) {
      offer 'Select tab' $label $pattern
    }
    if ($name -and $kind -eq 'TreeItem' -and $node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern,[ref]$pattern)) {
      if ($pattern.Current.ExpandCollapseState -eq 'Collapsed') { offer 'Expand' $label $pattern }
    }
    if ($name -and $c.IsKeyboardFocusable -and $kind -in 'Document','ListItem','TreeItem','Button','Hyperlink') {
      offer 'Focus' $label $node
    }
  }
  $child=$walker.GetFirstChild($node)
  while ($child -and ($queue.Count + $count) -lt 240) {
    $queue.Enqueue($child)
    $child=$walker.GetNextSibling($child)
  }
}
$record=[ordered]@{title=$p.MainWindowTitle;notes=@($notes);rows=@($rows | ForEach-Object { "$($_.key)|$($_.action)|$($_.label)" })}
$bytes=[Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $record -Compress -Depth 4))
$stamp=[Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($bytes))
if ($q.stamp) {
  $p.Refresh()
  $i=[int]$q.index
  if ((identity $p) -cne $q.target -or $stamp -cne $q.stamp -or $i -lt 0 -or $i -ge $rows.Count) { throw 'Stale observation' }
  $op=$handlers[$i]
  $ok=$false
  switch ($rows[$i].action) {
    'Focus' { $op.SetFocus(); $ok=$op.Current.HasKeyboardFocus }
    'Select tab' { $op.Select(); $ok=$op.Current.IsSelected }
    'Expand' { $op.Expand(); $ok=$op.Current.ExpandCollapseState -eq 'Expanded' }
    default {
      $old=$op.Current.VerticalScrollPercent
      $delta=if ($rows[$i].action -eq 'Scroll up') {'LargeDecrement'} else {'LargeIncrement'}
      $op.Scroll('NoAmount',$delta)
      $ok=$op.Current.VerticalScrollPercent -ne $old
    }
  }
  emit @{result=$(if ($ok) {'Verified by Windows accessibility'} else {'Sent · change unconfirmed'})}
} else {
  emit @{stamp=$stamp;title=$record.title;text=($notes -join [Environment]::NewLine);choices=@($rows)}
}
`;

interface Response {
  windows: { id: string; label: string }[];
  title: string; stamp: string; text: string; choices: Choice[]; result: string;
}

export function windows(signal: AbortSignal, target = "", stamp = "", index = -1): Promise<Response> {
  if (process.platform !== "win32") throw Error("Windows required");
  const exe = path.join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  return new Promise((resolve,reject) => {
    const child = execFile(exe, ["-NoLogo","-NonInteractive","-NoProfile","-EncodedCommand",
      Buffer.from(program,"utf16le").toString("base64")],
      { windowsHide: true, timeout: 9000, maxBuffer: 512000, signal }, (error,stdout) => {
        if (error) return reject(Error("Window unavailable or changed"));
        try { resolve(JSON.parse(stdout)); } catch { reject(Error("Windows returned no observation")); }
      });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify({ target, stamp, index, exclude: process.pid }) + "\n");
  });
}
