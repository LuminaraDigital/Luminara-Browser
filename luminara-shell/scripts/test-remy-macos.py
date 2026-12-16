"""Opt-in native fixture for a logged-in macOS session. Run from luminara-shell."""
import os, sys, json, subprocess
from pathlib import Path
import AppKit as A
from Foundation import NSDate, NSRunLoop

app=A.NSApplication.sharedApplication()
app.setActivationPolicy_(A.NSApplicationActivationPolicyRegular)
w=A.NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
    ((100,100),(420,240)),A.NSWindowStyleMaskTitled,A.NSBackingStoreBuffered,False)
w.setTitle_("Remy fixture")
w.setReleasedWhenClosed_(False)
w.makeKeyAndOrderFront_(None)
app.activateIgnoringOtherApps_(True)
def pump():
    NSRunLoop.currentRunLoop().runUntilDate_(NSDate.dateWithTimeIntervalSinceNow_(0.5))
program=Path("src/main/remy-posix.ts").read_text().split(chr(96))[1]
def request(stamp=None):
    payload=dict(win=w.windowNumber(),exclude=-1,stamp=stamp,g=dict(kind="move",at=[500,500]) if stamp else None)
    return subprocess.run([sys.executable,"-E","-P","-c",program],input=json.dumps(payload),text=True,capture_output=True,timeout=12)
try:
    w.setBackgroundColor_(A.NSColor.blueColor())
    pump()
    state=json.loads(request().stdout)
    assert state["pid"]==os.getpid() and state["png"].startswith("iVBOR")
    w.setBackgroundColor_(A.NSColor.greenColor())
    pump()
    assert json.loads(request().stdout)["stamp"]!=state["stamp"]
    assert request(state["stamp"]).returncode!=0
    print("macOS capture and stale refusal passed")
finally:
    w.close()
