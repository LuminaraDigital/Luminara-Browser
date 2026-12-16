// macOS requires PyObjC Quartz, X11 requires python-xlib. No shell or global input fallback.
export const posixInput=String.raw`
import sys,json,hashlib,base64,io,os
from PIL import Image
q=json.load(sys.stdin)
win=int(q["win"])
g=q.get("g")
def require(ok):
    if not ok: raise ValueError("Target unavailable or changed")
if sys.platform=="darwin":
    import Quartz as Q, subprocess, tempfile
    def info():
        rows=Q.CGWindowListCopyWindowInfo(Q.kCGWindowListOptionIncludingWindow,win)
        require(len(rows)==1 and rows[0].get("kCGWindowIsOnscreen"))
        row=rows[0]
        return int(row["kCGWindowOwnerPID"]),dict(row["kCGWindowBounds"])
    pid,bounds=info()
    require(pid!=q["exclude"])
    with tempfile.TemporaryDirectory() as folder:
        path=os.path.join(folder,"capture.png")
        subprocess.run(["/usr/sbin/screencapture","-x","-o","-l",str(win),path],check=True,timeout=5)
        image=Image.open(path).convert("RGB")
    def send(event):
        require(info()==(pid,bounds))
        Q.CGEventPostToPid(pid,event)
    def pos(p):
        return (bounds["X"]+p[0]*(bounds["Width"]-1)/1000,bounds["Y"]+p[1]*(bounds["Height"]-1)/1000)
    def action():
        # Require one visible normal window in the receiving process to avoid ambiguous key routing.
        rows=Q.CGWindowListCopyWindowInfo(Q.kCGWindowListOptionOnScreenOnly,0)
        require([r["kCGWindowNumber"] for r in rows if r["kCGWindowOwnerPID"]==pid and r["kCGWindowLayer"]==0]==[win])
        import ctypes
        services=ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
        services.AXIsProcessTrusted.restype=ctypes.c_bool
        require(services.AXIsProcessTrusted())
        if kind=="scroll":
            send(Q.CGEventCreateScrollWheelEvent(None,1,1,4 if g["up"] else -4))
        elif kind in ("key","type"):
            for down in (True,False):
                e=Q.CGEventCreateKeyboardEvent(None,q["key"],down)
                if kind=="type": Q.CGEventKeyboardSetUnicodeString(e,len(g["text"].encode("utf-16-le"))//2,g["text"])
                send(e)
        else:
            r=int(kind=="right")
            p=pos(g["at"])
            send(Q.CGEventCreateMouseEvent(None,5,p,0))
            if kind=="move":return
            for i in range(2 if kind=="double" else 1):
                def mouse(t,point):
                    ev=Q.CGEventCreateMouseEvent(None,t,point,r)
                    Q.CGEventSetIntegerValueField(ev,Q.kCGMouseEventClickState,i+1)
                    send(ev)
                mouse(1+2*r,p)
                if kind=="drag":
                    p=pos(g["to"])
                    mouse(6,p)
                mouse(2+2*r,p)
else:
    from Xlib import X,display,XK
    from Xlib.protocol import event
    require(not os.getenv("WAYLAND_DISPLAY"))
    d=display.Display()
    w=d.create_resource_object("window",win)
    def info():
        pid=int(w.get_full_property(d.intern_atom("_NET_WM_PID"),X.AnyPropertyType).value[0])
        a=w.get_geometry()
        require(w.get_attributes().map_state==X.IsViewable and a.depth==24)
        return pid,(a.width,a.height)
    pid,bounds=info()
    require(pid!=q["exclude"] and 0<bounds[0]*bounds[1]<=33000000)
    from Xlib.ext import composite
    require(d.has_extension("Composite"))
    pixmap=w.composite_name_window_pixmap()
    require(pixmap.get_geometry().width==bounds[0] and pixmap.get_geometry().height==bounds[1])
    raw=pixmap.get_image(0,0,*bounds,X.ZPixmap,0xffffffff)
    pixmap.free()
    image=Image.frombytes("RGB",bounds,raw.data,"raw","BGRX")
    def send(cls,detail,p=(500,500),state=0):
        require(info()==(pid,bounds))
        x,y=[int((n-1)*v/1000) for n,v in zip(bounds,p)]
        w.send_event(cls(time=X.CurrentTime,root=d.screen().root,window=w,child=X.NONE,
            root_x=0,root_y=0,event_x=x,event_y=y,state=state,detail=detail,same_screen=1))
        d.sync()
    def action():
        if kind in ("key","type"):
            symbols=[ord(c) for c in g["text"]] if kind=="type" else [XK.string_to_keysym(q["key"])]
            pairs=[next(((code,i) for code,i in d.keysym_to_keycodes(s) if i in (0,1)),None) for s in symbols]
            require(all(pairs))
            for code,i in pairs:
                send(event.KeyPress,code,state=i)
                send(event.KeyRelease,code,state=i)
        else:
            p=g.get("at",(500,500))
            b=(4 if g.get("up") else 5) if kind=="scroll" else 3 if kind=="right" else 1
            send(event.MotionNotify,0,p)
            if kind=="move":return
            for _ in range(2 if kind=="double" else 1):
                send(event.ButtonPress,b,p)
                if kind=="drag":
                    p=g["to"]
                    send(event.MotionNotify,0,p,X.Button1Mask)
                send(event.ButtonRelease,b,p,1<<(7+b))
require(info()==(pid,bounds))
stamp=hashlib.sha256(str((pid,bounds)).encode()+image.tobytes()).hexdigest()
if g:
    require(q["stamp"]==stamp)
    kind=g["kind"]
    action()
    print("{}")
else:
    image.thumbnail((1280,1000))
    buf=io.BytesIO()
    image.save(buf,format="PNG")
    print(json.dumps(dict(stamp=stamp,png=base64.b64encode(buf.getvalue()).decode(),pid=pid)))
`;
