// Run on an interactive Windows desktop. Only the test application's PID can be targeted.
import assert from "node:assert/strict";
import { transform } from "esbuild";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
const legacyForm = `
Add-Type -AssemblyName System.Windows.Forms
$form=New-Object Windows.Forms.Form
$form.Text='Remy legacy fixture'
$field=New-Object Windows.Forms.TextBox
$field.UseSystemPasswordChar=$true
$field.Text='hiddenvalue'
$form.Controls.Add($field)
$form.Show()
$form.Hide()
$form.Show()
[Console]::WriteLine('ready')
[Windows.Forms.Application]::Run($form)
`;
const script = `
Add-Type -AssemblyName PresentationFramework
$form=New-Object Windows.Window
$form.Title='Remy accessibility fixture'
$form.Width=320
$form.Height=170
$tabs=New-Object Windows.Controls.TabControl
$a=New-Object Windows.Controls.TabItem
$a.Header='Overview'
$b=New-Object Windows.Controls.TabItem
$b.Header='Evidence'
$field=New-Object Windows.Controls.PasswordBox
$field.Password='hiddenvalue'
$panel=New-Object Windows.Controls.StackPanel
$panel.Children.Add($field) | Out-Null
$legacy=New-Object Windows.Controls.Border
[Windows.Automation.AutomationProperties]::SetName($legacy,'hiddenvalue')
$panel.Children.Add($legacy) | Out-Null
$a.Content=$panel
$tabs.Items.Add($a) | Out-Null
$tabs.Items.Add($b) | Out-Null
$form.Content=$tabs
$timer=New-Object Windows.Threading.DispatcherTimer
$timer.Interval=[TimeSpan]::FromSeconds(45)
$timer.add_Tick({$form.Close()})
$timer.Start()
$form.Show()
$form.Hide()
$form.add_ContentRendered({[Console]::WriteLine('ready')})
$form.ShowDialog() | Out-Null
`;
async function verify(script,legacy) {
  const fixture = spawn("powershell.exe",["-NoProfile","-NonInteractive","-STA","-Command",script],
    {windowsHide:true,stdio:["ignore","pipe","inherit"]});
  try {
    await once(fixture.stdout,"data",{signal:AbortSignal.timeout(12000)}); await wait(500);
    assert.ok(fixture.pid);
    // Production excludes shell processes. Restrict the test listing to this single WinForms host.
    const src=readFileSync("src/main/remy-windows.ts","utf8").replace(/\$_\.ProcessName -notmatch [^\n]+/,()=>`$_.Id -eq ${fixture.pid}`);
    assert.ok(src.includes(`$_.Id -eq ${fixture.pid}`));
    const {code}=await transform(src,{loader:"ts",format:"esm"});
    const {windows}=await import("data:text/javascript;base64,"+Buffer.from(code).toString("base64"));
    const signal=AbortSignal.timeout(36000);
    const win=(await windows(signal)).windows.find(w=>w.id.startsWith(fixture.pid+":"));
    assert.ok(win,"Fixture unavailable");
    const view=await windows(signal,win.id);
    assert.doesNotMatch(JSON.stringify(view),/hiddenvalue/);
    if(legacy) return;
    const i=view.choices.findIndex(c=>c.action==="Select tab" && c.label.includes("Evidence"));
    assert.ok(i>=0,"Missing tab in fixture");
    await assert.rejects(windows(signal,win.id,"stale",i));
    assert.match((await windows(signal,win.id,view.stamp,i)).result,/Verified/);
    console.log("Windows fixtures passed - password omission, stale rejection and tab selection");
  } finally {
    if(fixture.exitCode===null && !fixture.signalCode) {
      const ended=once(fixture,"exit"); fixture.kill(); await ended;
    }
  }

}
await verify(legacyForm,true);
await verify(script,false);
