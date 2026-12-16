"""Run from luminara-shell on an interactive X11 display with Pillow and python-xlib."""
import os, sys, json, time, subprocess
from pathlib import Path
from Xlib import display, X, Xatom
from Xlib.protocol import event

d=display.Display()
root=d.screen().root
w=root.create_window(30,30,360,150,0,d.screen().root_depth,X.InputOutput,X.CopyFromParent,
    background_pixel=d.screen().white_pixel,event_mask=X.ButtonPressMask|X.ButtonReleaseMask|X.KeyPressMask|X.KeyReleaseMask)
w.set_wm_name("Remy X11 fixture")
w.change_property(d.intern_atom("_NET_WM_PID"),Xatom.CARDINAL,32,[os.getpid()])
w.map()
d.sync()
time.sleep(.5)
program=Path("src/main/remy-posix.ts").read_text().split(chr(96))[1]
def request(stamp=None,g=None,failed=False):
    payload=dict(win=w.id,exclude=-1,stamp=stamp,g=g,key="Return")
    reply=subprocess.run([sys.executable,"-E","-P","-c",program],input=json.dumps(payload),text=True,capture_output=True,timeout=10)
    if failed:
        assert reply.returncode!=0
        return
    assert reply.returncode==0,reply.stderr
    return json.loads(reply.stdout)
try:
    state=request()
    assert state["pid"]==os.getpid() and state["png"].startswith("iVBOR")
    click=dict(kind="click",at=[500,500])
    request("expired",click,True)
    request(state["stamp"],click)
    request(state["stamp"],dict(kind="type",text="Test"))
    request(state["stamp"],dict(kind="drag",at=[50,50],to=[300,500]))
    d.sync()
    events=[d.next_event() for _ in range(d.pending_events())]
    assert len([e for e in events if e.type==X.ButtonPress])==2
    assert len([e for e in events if e.type==X.KeyPress])==4
    print("X11 capture, stale refusal, typing, click and drag passed")
finally:
    w.destroy()
    d.close()
