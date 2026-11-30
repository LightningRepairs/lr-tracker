#!/usr/bin/env python3
"""
LR iOS Cleaner — the iPhone half of the tracker's iOS Cleaner app (LR Apps → iOS Cleaner).

Web pages can't reach an iPhone over USB, so this small helper runs on the shop PC and does the phone work.
The tracker page draws everything itself (same look as the Android Cleaner) and calls this helper on
http://127.0.0.1:8766 for: the connected iPhones, their apps + icons, and uninstalling. Ticket lookup,
safe list, keywords and ticket notes all stay in the tracker. The helper also still has its own page
(open http://127.0.0.1:8766) for use without the tracker.

Requirements
  * Windows: Apple Devices app (Microsoft Store) or iTunes installed (provides the USB driver)
  * Python 3.9+ and:  pip install pymobiledevice3      (not needed for the built .exe)
  * iPhone unlocked, "Trust This Computer" accepted

Usage
  python ios_cleaner.py               start + open its own page (also registers lrios:// links)
  python ios_cleaner.py --demo        fake iPhone, for trying it without a device
  python ios_cleaner.py --register    register lrios:// links only
  python ios_cleaner.py --unregister  remove lrios:// registration
  python ios_cleaner.py --allow-origin http://localhost:8888   also trust this site (this run only; testing)
  lrios://open?embed=1                (from the tracker) start in the background, no tab
"""
import asyncio
import json
import os
import re
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, urlencode

APP_NAME = "LR iOS Cleaner"
VERSION = "0.2.1"
PORT = 8766
SCHEME = "lrios"
FROZEN = getattr(sys, "frozen", False)
DEMO = "--demo" in sys.argv

BUNDLE_RE = re.compile(r"^[A-Za-z0-9\-]+(\.[A-Za-z0-9\-_]+)*$")
UDID_RE = re.compile(r"^[A-Za-z0-9\-]{8,64}$")
TICKET_RE = re.compile(r"^\d{1,10}$")
ORIGIN_RE = re.compile(r"^https?://[A-Za-z0-9.\-]+(:\d+)?$")

# The tracker's own addresses — always allowed, whatever Settings says.
BUILTIN_ORIGINS = {"https://lrtoolkit.netlify.app", "https://lightningrepairs.netlify.app"}
# Sites allowed for this run only (--allow-origin URL, can repeat). Not saved.
EXTRA_ORIGINS = set()
for _i, _a in enumerate(sys.argv):
    if _a == "--allow-origin" and _i + 1 < len(sys.argv) and ORIGIN_RE.match(sys.argv[_i + 1].rstrip("/")):
        EXTRA_ORIGINS.add(sys.argv[_i + 1].rstrip("/"))

# ---------------------------------------------------------------- storage
if os.name == "nt" and os.environ.get("APPDATA"):
    DATA_DIR = os.path.join(os.environ["APPDATA"], APP_NAME)
else:
    DATA_DIR = os.path.join(os.path.expanduser("~"), ".lr_ios_cleaner")
ICON_DIR = os.path.join(DATA_DIR, "icons")
CONFIG_FILE = os.path.join(DATA_DIR, "config.json")
os.makedirs(ICON_DIR, exist_ok=True)

if sys.stdout is None:  # pythonw / windowed exe: no console
    sys.stdout = sys.stderr = open(os.path.join(DATA_DIR, "ios_cleaner.log"), "a", encoding="utf-8")


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


DEFAULT_CONFIG = {
    "rs_subdomain": "lightningrepair",
    "rs_api_key": "",
    "tech": "",
    "hidden_note": True,
    "allowed_origins": [],   # extra sites (Settings); the tracker's own addresses are always allowed
}
_cfg_lock = threading.Lock()


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    try:
        with open(CONFIG_FILE, encoding="utf-8") as f:
            cfg.update(json.load(f))
    except Exception:
        pass
    return cfg


def save_config(cfg):
    tmp = CONFIG_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2)
    os.replace(tmp, CONFIG_FILE)


CONFIG = load_config()


# ---------------------------------------------------------------- iPhone backend
FRIENDLY_ERRORS = {
    "PairingDialogResponsePendingError": "Tap \"Trust\" on the iPhone (enter passcode if asked).",
    "UserDeniedPairingError": "Trust was denied on the iPhone. Unplug, replug, and tap Trust.",
    "PasswordRequiredError": "Unlock the iPhone.",
    "NotPairedError": "iPhone isn't paired. Unlock it and tap Trust.",
    "ConnectionFailedToUsbmuxdError": "Apple Mobile Device service not found. Install the Apple Devices app (Microsoft Store) or iTunes.",
    "MuxException": "Couldn't talk to the Apple Mobile Device service. Is the Apple Devices app / iTunes installed?",
}
# Errors that just mean "waiting on the person holding the phone" (the tracker keeps checking by itself).
WAITING_ERRORS = {"PairingDialogResponsePendingError", "PasswordRequiredError", "NotPairedError"}


def friendly(e):
    return FRIENDLY_ERRORS.get(type(e).__name__, f"{type(e).__name__}: {e}")


def run(coro):
    return asyncio.run(coro)


async def _lockdown(udid):
    from pymobiledevice3.lockdown import create_using_usbmux
    return await create_using_usbmux(serial=udid, connection_type="USB", pair_timeout=10)


class RealBackend:
    async def devices(self):
        from pymobiledevice3.usbmux import list_devices
        out, seen = [], set()
        for d in await list_devices():
            if not d.is_usb or d.serial in seen:
                continue
            seen.add(d.serial)
            dev = {"udid": d.serial, "ok": False}
            try:
                ld = await _lockdown(d.serial)
                try:
                    v, allv = ld.short_info, ld.all_values
                    imeis = [x for x in (allv.get("InternationalMobileEquipmentIdentity"), allv.get("InternationalMobileEquipmentIdentity2")) if x]
                    dev.update(ok=True, name=v.get("DeviceName") or "iPhone",
                               model=ld.display_name or v.get("ProductType") or "",
                               ios=v.get("ProductVersion") or "",
                               serial=allv.get("SerialNumber", ""),
                               imeis=imeis)
                finally:
                    await ld.close()
            except Exception as e:
                dev["error"] = friendly(e)
                dev["waiting"] = type(e).__name__ in WAITING_ERRORS
            out.append(dev)
        return out

    async def apps(self, udid):
        from pymobiledevice3.services.installation_proxy import InstallationProxyService
        ld = await _lockdown(udid)
        svc = InstallationProxyService(lockdown=ld)
        try:
            res = await svc.get_apps(application_type="User", calculate_sizes=True)
        finally:
            await svc.close()
            await ld.close()
        apps = []
        for bid, a in res.items():
            static, dyn = int(a.get("StaticDiskUsage") or 0), int(a.get("DynamicDiskUsage") or 0)
            apps.append({
                "bundle": bid,
                "name": a.get("CFBundleDisplayName") or a.get("CFBundleName") or bid,
                "version": a.get("CFBundleShortVersionString") or a.get("CFBundleVersion") or "",
                "app": static, "data": dyn, "size": static + dyn,
            })
        return apps

    async def icons(self, udid, bundles):
        from pymobiledevice3.services.springboard import SpringBoardServicesService
        ld = await _lockdown(udid)
        sb = SpringBoardServicesService(lockdown=ld)
        try:
            for b in bundles:
                p = os.path.join(ICON_DIR, b + ".png")
                if os.path.isfile(p):
                    continue
                try:
                    data = await sb.get_icon_pngdata(b)
                    if data and data[:4] == b"\x89PNG":
                        with open(p, "wb") as f:
                            f.write(data)
                except Exception as e:
                    log("icon failed", b, e)
        finally:
            await sb.close()
            await ld.close()

    async def uninstall(self, udid, bundle):
        from pymobiledevice3.services.installation_proxy import InstallationProxyService
        ld = await _lockdown(udid)
        svc = InstallationProxyService(lockdown=ld)
        try:
            await svc.uninstall(bundle)
        finally:
            await svc.close()
            await ld.close()


class DemoBackend:
    def __init__(self):
        mb = 1024 * 1024
        self._apps = [
            {"bundle": "com.facebook.Facebook", "name": "Facebook", "version": "480.0", "app": 310 * mb, "data": 820 * mb},
            {"bundle": "com.zhiliaoapp.musically", "name": "TikTok", "version": "41.2.0", "app": 450 * mb, "data": 2900 * mb},
            {"bundle": "com.burbn.instagram", "name": "Instagram", "version": "355.0", "app": 280 * mb, "data": 640 * mb},
            {"bundle": "com.amazon.Amazon", "name": "Amazon Shopping", "version": "26.22.0", "app": 260 * mb, "data": 140 * mb},
            {"bundle": "net.whatsapp.WhatsApp", "name": "WhatsApp", "version": "25.30.1", "app": 190 * mb, "data": 1500 * mb},
            {"bundle": "com.hammerandchisel.discord", "name": "Discord", "version": "255.0", "app": 230 * mb, "data": 410 * mb},
            {"bundle": "com.fastclean.phonecleaner", "name": "Phone Cleaner - Boost Storage", "version": "3.1", "app": 95 * mb, "data": 60 * mb},
            {"bundle": "com.vpnmaster.securevpn", "name": "VPN Master - Secure Proxy", "version": "2.4", "app": 70 * mb, "data": 12 * mb},
        ]
        for a in self._apps:
            a["size"] = a["app"] + a["data"]

    async def devices(self):
        return [{"udid": "00008130-DEMO0000DEMO", "ok": True, "name": "Demo iPhone",
                 "model": "iPhone 15 Pro", "ios": "18.1", "serial": "DEMOSERIAL01", "imeis": ["356938035643809"]}]

    async def apps(self, udid):
        await asyncio.sleep(0.3)
        return [dict(a) for a in self._apps]

    async def icons(self, udid, bundles):
        return None  # demo shows letter tiles

    async def uninstall(self, udid, bundle):
        await asyncio.sleep(0.4)
        if bundle == "com.hammerandchisel.discord":
            raise RuntimeError("APIInternalError (demo failure)")
        self._apps = [a for a in self._apps if a["bundle"] != bundle]


BACKEND = DemoBackend() if DEMO else RealBackend()


# ---------------------------------------------------------------- RepairShopr (own page only — the tracker posts its own notes)
def rs_call(method, path, params=None, body=None):
    import urllib.request
    import urllib.error
    with _cfg_lock:
        sub, key = CONFIG.get("rs_subdomain", ""), CONFIG.get("rs_api_key", "")
    if not sub or not key:
        raise RuntimeError("RepairShopr API key not set (Settings).")
    if not re.match(r"^[a-z0-9\-]+$", sub):
        raise RuntimeError("Bad RepairShopr subdomain.")
    url = f"https://{sub}.repairshopr.com/api/v1{path}" + ("?" + urlencode(params) if params else "")
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={
        "Authorization": f"Bearer {key}", "Accept": "application/json",
        "Content-Type": "application/json", "User-Agent": f"{APP_NAME}/{VERSION}"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            txt = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        raise RuntimeError(f"RepairShopr {e.code}: {detail or e.reason}")
    return json.loads(txt) if txt.strip() else {}


def rs_find_ticket(number):
    if DEMO and not CONFIG.get("rs_api_key"):
        return {"id": 999000 + int(number) % 1000, "number": int(number),
                "subject": "Demo ticket - iPhone cleanup", "customer": "Demo Customer"}
    data = rs_call("GET", "/tickets", {"number": number})
    for t in data.get("tickets", []):
        if str(t.get("number")) == str(number):
            cust = t.get("customer_business_then_name") or (t.get("customer") or {}).get("fullname") or ""
            return {"id": t["id"], "number": t["number"], "subject": t.get("subject", ""), "customer": cust}
    raise RuntimeError(f"Ticket #{number} not found.")


def rs_post_note(ticket_id, body):
    with _cfg_lock:
        hidden, tech = bool(CONFIG.get("hidden_note", True)), CONFIG.get("tech", "")
    if DEMO and not CONFIG.get("rs_api_key"):
        log("DEMO note for ticket", ticket_id, "\n" + body)
        return {"ok": True, "demo": True}
    payload = {"subject": "Apps removed", "body": body, "hidden": hidden, "do_not_email": True}
    if tech:
        payload["tech"] = tech
    rs_call("POST", f"/tickets/{int(ticket_id)}/comment", body=payload)
    return {"ok": True}


# ---------------------------------------------------------------- HTTP server
LOCAL_ORIGINS = {f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"}
LOCAL_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
# What an allowed website (the tracker) may call. Settings, RepairShopr and Quit stay local-only.
SITE_GET = {"/api/ping", "/api/devices", "/api/apps", "/api/icon"}
SITE_POST = {"/api/icons", "/api/uninstall"}
SERVER = None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    # -- helpers
    def allowed_origins(self):
        with _cfg_lock:
            return set(CONFIG.get("allowed_origins") or []) | BUILTIN_ORIGINS | EXTRA_ORIGINS

    def site_ok(self):
        """The request comes from an allowed website (the tracker)."""
        return self.headers.get("Origin", "") in self.allowed_origins()

    def cors_headers(self):
        origin = self.headers.get("Origin", "")
        if origin in self.allowed_origins():
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Private-Network", "true")

    def send(self, code, body, ctype="application/json", extra=None, cors=False):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        if cors or getattr(self, "_cors", False):
            self.cors_headers()
        self.end_headers()
        self.wfile.write(data)

    def host_ok(self):
        # blocks DNS-rebinding: only answer when addressed as localhost
        return self.headers.get("Host", "") in LOCAL_HOSTS

    def same_origin(self):
        o = self.headers.get("Origin")
        return o is None or o in LOCAL_ORIGINS

    def body(self):
        n = int(self.headers.get("Content-Length", 0) or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    # -- routes
    def do_OPTIONS(self):
        if not self.host_ok():
            return self.send(403, {"error": "bad host"})
        path = urlparse(self.path).path
        self.send_response(204)
        if (path in SITE_GET or path in SITE_POST) and self.site_ok():
            self.cors_headers()
            self.send_header("Access-Control-Allow-Methods", "GET, POST")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Max-Age", "600")
        self.end_headers()

    def do_GET(self):
        if not self.host_ok():
            return self.send(403, {"error": "bad host"})
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path == "/api/ping":
            return self.send(200, {"app": APP_NAME, "version": VERSION, "demo": DEMO}, cors=True)
        if u.path in SITE_GET and self.site_ok():
            self._cors = True
        elif not self.same_origin():
            return self.send(403, {"error": "cross-origin blocked"})
        if u.path == "/":
            frame = " ".join(["'self'"] + sorted(self.allowed_origins()))
            return self.send(200, PAGE.encode(), "text/html; charset=utf-8", {
                "Content-Security-Policy": f"frame-ancestors {frame}",
                "Cache-Control": "no-store"})
        try:
            if u.path == "/api/devices":
                return self.send(200, {"devices": run(BACKEND.devices())})
            if u.path == "/api/apps":
                udid = q.get("udid", "")
                if not UDID_RE.match(udid):
                    return self.send(400, {"error": "bad udid"})
                apps = run(BACKEND.apps(udid))
                for a in apps:
                    a["icon"] = os.path.isfile(os.path.join(ICON_DIR, a["bundle"] + ".png"))
                return self.send(200, {"apps": apps})
            if u.path == "/api/icon":
                b = q.get("bundle", "")
                p = os.path.join(ICON_DIR, b + ".png")
                if not BUNDLE_RE.match(b) or not os.path.isfile(p):
                    return self.send(404, {"error": "no icon"})
                with open(p, "rb") as f:
                    return self.send(200, f.read(), "image/png", {"Cache-Control": "max-age=86400"})
            if u.path == "/api/settings":
                with _cfg_lock:
                    c = dict(CONFIG)
                c["rs_api_key_set"] = bool(c.pop("rs_api_key", ""))
                c["demo"] = DEMO
                return self.send(200, c)
        except Exception as e:
            log("GET error", u.path, repr(e))
            return self.send(500, {"error": friendly(e)})
        self.send(404, {"error": "not found"})

    def do_POST(self):
        if not self.host_ok():
            return self.send(403, {"error": "bad host"})
        path = urlparse(self.path).path
        if path in SITE_POST and self.site_ok():
            self._cors = True
        elif not self.same_origin():
            return self.send(403, {"error": "cross-origin blocked"})
        # JSON only: a plain cross-site form can't send this, and a real cross-site JSON request must pass the CORS check
        if self.headers.get("Content-Type", "").split(";")[0] != "application/json":
            return self.send(415, {"error": "json only"})
        try:
            b = self.body()
        except ValueError:
            return self.send(400, {"error": "bad json"})
        try:
            if path == "/api/icons":
                udid, bundles = b.get("udid", ""), [x for x in b.get("bundles", []) if isinstance(x, str) and BUNDLE_RE.match(x)]
                if not UDID_RE.match(udid):
                    return self.send(400, {"error": "bad udid"})
                run(BACKEND.icons(udid, bundles))
                have = [x for x in bundles if os.path.isfile(os.path.join(ICON_DIR, x + ".png"))]
                return self.send(200, {"icons": have})
            if path == "/api/uninstall":
                udid, bundle = b.get("udid", ""), b.get("bundle", "")
                if not UDID_RE.match(udid) or not BUNDLE_RE.match(bundle):
                    return self.send(400, {"error": "bad udid or bundle"})
                try:
                    run(BACKEND.uninstall(udid, bundle))
                    log("uninstalled", bundle)
                    return self.send(200, {"ok": True})
                except Exception as e:
                    log("uninstall failed", bundle, repr(e))
                    return self.send(200, {"ok": False, "error": friendly(e)})
            if path == "/api/settings":
                with _cfg_lock:
                    for k in ("rs_subdomain", "tech"):
                        if k in b:
                            CONFIG[k] = str(b[k]).strip()
                    if "hidden_note" in b:
                        CONFIG["hidden_note"] = bool(b["hidden_note"])
                    if b.get("rs_api_key"):
                        CONFIG["rs_api_key"] = str(b["rs_api_key"]).strip()
                    if b.get("clear_api_key"):
                        CONFIG["rs_api_key"] = ""
                    if "allowed_origins" in b:
                        CONFIG["allowed_origins"] = [o.strip().rstrip("/") for o in b["allowed_origins"]
                                                     if ORIGIN_RE.match(o.strip().rstrip("/"))]
                    save_config(CONFIG)
                return self.send(200, {"ok": True})
            if path == "/api/rs/ticket":
                num = str(b.get("number", "")).strip().lstrip("#")
                if not TICKET_RE.match(num):
                    return self.send(400, {"error": "Ticket number must be digits."})
                return self.send(200, rs_find_ticket(num))
            if path == "/api/rs/note":
                body = str(b.get("body", ""))[:20000]
                if not body.strip():
                    return self.send(400, {"error": "Empty note."})
                return self.send(200, rs_post_note(int(b.get("ticket_id")), body))
            if path == "/api/quit":
                self.send(200, {"ok": True})
                threading.Thread(target=SERVER.shutdown, daemon=True).start()
                return
        except Exception as e:
            log("POST error", path, repr(e))
            return self.send(500, {"error": str(e) if path.startswith("/api/rs/") else friendly(e)})
        self.send(404, {"error": "not found"})


# ---------------------------------------------------------------- lrios:// registration (Windows)
def launch_command():
    if FROZEN:
        return f'"{sys.executable}" "%1"'
    exe = sys.executable
    pyw = os.path.join(os.path.dirname(exe), "pythonw.exe")
    return f'"{pyw if os.path.isfile(pyw) else exe}" "{os.path.abspath(__file__)}" "%1"'


def register(quiet=False):
    if os.name != "nt":
        if not quiet:
            log("lrios:// registration is Windows-only.")
        return False
    import winreg
    base = rf"Software\Classes\{SCHEME}"
    cmd = launch_command()
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, base + r"\shell\open\command") as k:
            if winreg.QueryValueEx(k, "")[0] == cmd:
                return True  # already pointing here
    except OSError:
        pass
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, base) as k:
        winreg.SetValueEx(k, "", 0, winreg.REG_SZ, f"URL:{APP_NAME}")
        winreg.SetValueEx(k, "URL Protocol", 0, winreg.REG_SZ, "")
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, base + r"\shell\open\command") as k:
        winreg.SetValueEx(k, "", 0, winreg.REG_SZ, cmd)
    log("Registered lrios:// ->", cmd)
    return True


def unregister():
    if os.name != "nt":
        return
    import winreg
    for sub in (r"\shell\open\command", r"\shell\open", r"\shell", ""):
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, rf"Software\Classes\{SCHEME}{sub}")
        except OSError:
            pass
    log("Unregistered lrios://")


# ---------------------------------------------------------------- entry
def parse_launch():
    """Returns (open_tab, query) from an lrios:// argument, if any."""
    arg = next((a for a in sys.argv[1:] if a.lower().startswith(SCHEME + ":")), None)
    if not arg:
        return True, {}
    q = {k: v[0] for k, v in parse_qs(urlparse(arg).query).items()}
    out = {}
    if TICKET_RE.match(q.get("ticket", "")):
        out["ticket"] = q["ticket"]
    return q.get("embed") != "1", out


def already_running():
    import urllib.request
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/api/ping", timeout=1.5) as r:
            return json.loads(r.read()).get("app") == APP_NAME
    except Exception:
        return False


def main():
    global SERVER
    if "--unregister" in sys.argv:
        return unregister()
    if "--register" in sys.argv:
        register()
        return
    try:
        register(quiet=True)  # keep lrios:// pointing at this copy
    except Exception as e:
        log("register failed:", e)

    open_tab, q = parse_launch()
    if "--no-tab" in sys.argv:
        open_tab = False
    url = f"http://127.0.0.1:{PORT}/" + ("?" + urlencode(q) if q else "")
    try:
        SERVER = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError:
        if already_running():
            if open_tab:
                webbrowser.open(url)
            return
        raise
    log(f"{APP_NAME} {VERSION} at http://127.0.0.1:{PORT}" + ("  [DEMO]" if DEMO else ""))
    if open_tab:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        SERVER.serve_forever()
    except KeyboardInterrupt:
        pass


PAGE = r"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<title>LR iOS Cleaner</title>
<style>
:root{--bg:#f4f6f9;--panel:#fff;--line:#e3e7ee;--txt:#1d2430;--mut:#6b7587;--acc:#2f6fdb;--sel:#dbe8ff;--bad:#d64545;--ok:#2e9d5b}
*{box-sizing:border-box}body{margin:0;font:14px/1.4 system-ui,Segoe UI,Arial,sans-serif;background:var(--bg);color:var(--txt);height:100vh;display:flex;flex-direction:column}
header{display:flex;gap:10px;align-items:center;padding:10px 16px;background:#1f2a3c;color:#fff}
header h1{font-size:16px;margin:0 10px 0 0;font-weight:600;white-space:nowrap}
header .grow{flex:1}
.demo{background:#f5b642;color:#1f2a3c;font-size:11px;font-weight:700;padding:2px 7px;border-radius:10px}
select,input,button,textarea{font:inherit;border-radius:6px;border:1px solid var(--line);padding:6px 10px;background:#fff;color:var(--txt)}
header select{min-width:280px}
button{cursor:pointer}button:hover{border-color:#b8c2d3}
button.primary{background:var(--acc);border-color:var(--acc);color:#fff}
button.danger{background:var(--bad);border-color:var(--bad);color:#fff}
button.ghost{background:transparent;color:#cfd8e6;border-color:#3a4860}
button:disabled{opacity:.45;cursor:default}
.bar{display:flex;gap:10px;align-items:center;padding:10px 16px;background:var(--panel);border-bottom:1px solid var(--line);flex-wrap:wrap}
.bar .grow{flex:1}
#ticket{width:110px}
#tinfo{color:var(--mut);max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#tinfo.ok{color:var(--ok)}#tinfo.bad{color:var(--bad)}
#count{color:var(--mut)}
main{flex:1;overflow:auto;background:var(--panel)}
table{width:100%;border-collapse:collapse}
th{position:sticky;top:0;background:#fafbfd;text-align:left;font-weight:600;color:var(--mut);border-bottom:1px solid var(--line);padding:8px 10px;cursor:pointer;user-select:none;white-space:nowrap;z-index:1}
th.nosort{cursor:default}
td{padding:8px 10px;border-bottom:1px solid var(--line);white-space:nowrap}
tr.sel td{background:var(--sel)}
tbody tr:hover td{background:#eef3fb}tbody tr.sel:hover td{background:#cfe0ff}
.app{display:flex;gap:10px;align-items:center}
.ico{width:36px;height:36px;border-radius:9px;flex:none;object-fit:cover}
.ltr{display:flex;align-items:center;justify-content:center;background:#dfe6f2;color:#4a5872;font-weight:600;font-size:16px}
.nm{font-weight:500}.pk{font:12px Consolas,ui-monospace,monospace;color:var(--mut)}
.num{text-align:right}
.empty{padding:40px;text-align:center;color:var(--mut)}
#note{display:none;border-top:1px solid var(--line);background:#fbfcfe;padding:10px 16px;gap:10px;align-items:flex-start}
#note textarea{flex:1;height:110px;font:12px/1.5 Consolas,monospace;resize:vertical}
#note .col{display:flex;flex-direction:column;gap:8px;min-width:190px}
#log{height:96px;overflow:auto;background:#141b26;color:#c9d4e5;font:12px/1.5 Consolas,monospace;padding:8px 16px}
#log .ok{color:#6fd39a}#log .bad{color:#ff8a8a}
dialog{border:none;border-radius:10px;padding:20px;width:440px;box-shadow:0 10px 40px rgba(0,0,0,.25)}
dialog label{display:block;margin:10px 0 4px;color:var(--mut);font-size:13px}
dialog input[type=text],dialog input[type=password],dialog textarea{width:100%}
dialog .row{display:flex;gap:8px;justify-content:flex-end;margin-top:16px}
body.embed header h1{display:none}
</style></head><body>
<header>
  <h1>⚡ LR iOS Cleaner</h1><span id="demo" class="demo" hidden>DEMO</span>
  <select id="dev"><option>Looking for iPhones…</option></select>
  <button id="rescan">Rescan</button>
  <span class="grow"></span>
  <button class="ghost" id="settings">Settings</button>
  <button class="ghost" id="quit" title="Stop the local app">Quit</button>
</header>
<div class="bar">
  <button id="refresh">Refresh</button>
  <button id="uninst" class="danger" disabled>Uninstall</button>
  <span style="color:var(--mut)">Ticket #</span><input id="ticket" inputmode="numeric" placeholder="optional"><span id="tinfo"></span>
  <span class="grow"></span>
  <input type="search" id="q" placeholder="Filter apps…">
  <span id="count"></span>
</div>
<main><table>
  <thead><tr>
    <th class="nosort" style="width:36px"><input type="checkbox" id="all"></th>
    <th data-k="name">App</th><th data-k="version">Version</th>
    <th data-k="app" class="num">App</th><th data-k="data" class="num">Documents &amp; Data</th><th data-k="size" class="num">Total</th>
  </tr></thead>
  <tbody id="rows"></tbody>
</table><div id="empty" class="empty">Connect an unlocked iPhone and tap "Trust".</div></main>
<div id="note">
  <textarea id="notetext" spellcheck="false"></textarea>
  <div class="col">
    <button id="post" class="primary" disabled>Post note to ticket</button>
    <button id="copynote">Copy note</button>
    <button id="clearnote">Clear</button>
  </div>
</div>
<div id="log"></div>

<dialog id="ask"><div id="askmsg" style="white-space:pre-wrap;max-height:50vh;overflow:auto"></div>
  <div class="row"><button id="askno">Cancel</button><button id="askyes" class="danger">OK</button></div></dialog>
<dialog id="dlg"><form method="dialog">
  <strong>Settings</strong>
  <label>RepairShopr subdomain</label><input type="text" id="s_sub">
  <label>RepairShopr API key <span id="s_keyset"></span></label><input type="password" id="s_key" placeholder="leave blank to keep current" autocomplete="off">
  <label>Tech name (shown on the note)</label><input type="text" id="s_tech">
  <label><input type="checkbox" id="s_hidden"> Post as private note (hidden from customer)</label>
  <label>Other websites allowed to use this app (one per line) — the tracker (lrtoolkit.netlify.app) is always allowed</label><textarea id="s_origins" rows="3"></textarea>
  <div class="row"><button value="cancel">Cancel</button><button id="s_save" class="primary" value="save">Save</button></div>
</form></dialog>

<script>
const $=s=>document.querySelector(s);
const P=new URLSearchParams(location.search);
if(P.get('embed')==='1')document.body.classList.add('embed');
let apps=[],view=[],sel=new Set(),sortK='name',sortD=1,lastIdx=null,devices=[],ticket=null,session={removed:[],failed:[]};

function log(m,c){const d=document.createElement('div');if(c)d.className=c;d.textContent=new Date().toLocaleTimeString()+'  '+m;$('#log').appendChild(d);$('#log').scrollTop=1e9}
function fmt(b){if(!b)return '';const u=['B','KB','MB','GB'];let i=0;while(b>=1024&&i<3){b/=1024;i++}return b.toFixed(i?(i>2?2:1):0)+' '+u[i]}
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]);
async function api(path,body){const r=await fetch(path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
  const j=await r.json().catch(()=>({error:'HTTP '+r.status}));if(!r.ok&&!j.error)j.error='HTTP '+r.status;return j}
const udid=()=>$('#dev').value;
// in-page confirm: native dialogs can be blocked inside an embedded iframe
function ask(msg,yes='OK'){return new Promise(res=>{$('#askmsg').textContent=msg;$('#askyes').textContent=yes;
  const d=$('#ask');const done=v=>{d.close();res(v)};$('#askyes').onclick=()=>done(true);$('#askno').onclick=()=>done(false);d.oncancel=()=>res(false);d.showModal()})}
const dev=()=>devices.find(d=>d.udid===udid());

async function scan(){
  $('#dev').innerHTML='<option value="">Scanning…</option>';
  const r=await api('/api/devices');const s=$('#dev');s.innerHTML='';
  if(r.error){log(r.error,'bad');s.innerHTML='<option value="">Error</option>';return}
  devices=r.devices;
  devices.filter(d=>!d.ok).forEach(d=>log(d.error,'bad'));
  const ok=devices.filter(d=>d.ok);
  if(!ok.length){s.innerHTML='<option value="">No trusted iPhone found</option>';apps=[];render();$('#empty').textContent='Connect an unlocked iPhone and tap "Trust", then Rescan.';return}
  ok.forEach(d=>{const o=document.createElement('option');o.value=d.udid;o.textContent=`${d.name} — ${d.model}${d.ios?' (iOS '+d.ios+')':''}`;s.appendChild(o)});
  load();
}

async function load(){
  if(!udid())return;
  $('#empty').textContent='Loading apps…';$('#empty').style.display='';$('#rows').innerHTML='';
  const t=performance.now();const r=await api('/api/apps?udid='+encodeURIComponent(udid()));
  if(r.error){log(r.error,'bad');$('#empty').textContent=r.error;return}
  apps=r.apps;sel.clear();lastIdx=null;
  log(`Loaded ${apps.length} apps in ${((performance.now()-t)/1000).toFixed(1)}s`);render();
  const need=apps.filter(a=>!a.icon).map(a=>a.bundle);
  if(need.length){log(`Fetching ${need.length} icons…`);const ir=await api('/api/icons',{udid:udid(),bundles:need});
    if(ir.icons){const h=new Set(ir.icons);apps.forEach(a=>{if(h.has(a.bundle))a.icon=true});render();log('Icons done.','ok')}else if(ir.error)log(ir.error,'bad')}
}

function ico(a){return a.icon?`<img class="ico" src="/api/icon?bundle=${encodeURIComponent(a.bundle)}" alt="">`:`<div class="ico ltr">${esc((a.name||'?')[0].toUpperCase())}</div>`}
function render(){
  const q=$('#q').value.trim().toLowerCase();
  view=apps.filter(a=>!q||a.name.toLowerCase().includes(q)||a.bundle.toLowerCase().includes(q));
  view.sort((a,b)=>{let x=a[sortK],y=b[sortK];if(typeof x==='string'){x=x.toLowerCase();y=(y||'').toLowerCase()}return(x>y?1:x<y?-1:0)*sortD});
  $('#rows').innerHTML=view.map((a,n)=>`<tr data-n="${n}" class="${sel.has(a.bundle)?'sel':''}">
    <td><input type="checkbox" ${sel.has(a.bundle)?'checked':''}></td>
    <td><div class="app">${ico(a)}<div><div class="nm">${esc(a.name)}</div><div class="pk">${esc(a.bundle)}</div></div></div></td>
    <td>${esc(a.version)}</td><td class="num">${fmt(a.app)}</td><td class="num">${fmt(a.data)}</td><td class="num">${fmt(a.size)}</td></tr>`).join('');
  $('#empty').style.display=view.length?'none':'';if(!view.length&&apps.length)$('#empty').textContent='No matches.';
  document.querySelectorAll('th[data-k]').forEach(th=>th.textContent=th.textContent.replace(/ [▲▼]$/,'')+(th.dataset.k===sortK?(sortD>0?' ▲':' ▼'):''));
  const tot=apps.filter(a=>sel.has(a.bundle)).reduce((s,a)=>s+(a.size||0),0);
  $('#count').textContent=`${sel.size} selected${sel.size?' · '+fmt(tot):''} · ${view.length}/${apps.length} apps`;
  $('#uninst').disabled=!sel.size;$('#all').checked=view.length&&view.every(a=>sel.has(a.bundle));
}
$('#rows').addEventListener('click',e=>{const tr=e.target.closest('tr');if(!tr)return;const n=+tr.dataset.n;
  if(e.shiftKey&&lastIdx!=null){const on=!sel.has(view[n].bundle);for(let i=Math.min(lastIdx,n);i<=Math.max(lastIdx,n);i++)on?sel.add(view[i].bundle):sel.delete(view[i].bundle)}
  else{const b=view[n].bundle;sel.has(b)?sel.delete(b):sel.add(b)}lastIdx=n;render()});
$('#all').onchange=e=>{view.forEach(a=>e.target.checked?sel.add(a.bundle):sel.delete(a.bundle));render()};
document.querySelectorAll('th[data-k]').forEach(th=>th.onclick=()=>{const k=th.dataset.k;sortD=sortK===k?-sortD:(['app','data','size'].includes(k)?-1:1);sortK=k;render()});
$('#q').oninput=render;$('#refresh').onclick=load;$('#rescan').onclick=scan;$('#dev').onchange=load;

// ---- ticket
async function lookupTicket(){
  const n=$('#ticket').value.trim().replace(/^#/,'');ticket=null;updatePost();
  if(!n){$('#tinfo').textContent='';$('#tinfo').className='';return}
  $('#tinfo').textContent='Looking up…';$('#tinfo').className='';
  const r=await api('/api/rs/ticket',{number:n});
  if(r.error){$('#tinfo').textContent=r.error;$('#tinfo').className='bad';return}
  ticket=r;$('#tinfo').textContent=`✓ ${r.customer?r.customer+' · ':''}${r.subject}`;$('#tinfo').className='ok';updatePost();
}
$('#ticket').addEventListener('change',lookupTicket);
$('#ticket').addEventListener('keydown',e=>{if(e.key==='Enter')lookupTicket()});

// ---- uninstall + note
function buildNote(){
  const d=dev()||{};const now=new Date();
  const line=a=>`• ${a.name} (${a.bundle})${a.version?' v'+a.version:''}${a.size?' — '+fmt(a.size):''}`;
  let t=`Apps removed with LR iOS Cleaner — ${now.toLocaleDateString()} ${now.toLocaleTimeString([], {hour:'numeric',minute:'2-digit'})}\n`;
  t+=`Device: ${d.name||'iPhone'} — ${d.model||''}${d.ios?' (iOS '+d.ios+')':''}${d.serial?' · S/N '+d.serial:''}\n`;
  t+=`\nRemoved (${session.removed.length}):\n`+session.removed.map(line).join('\n');
  const freed=session.removed.reduce((s,a)=>s+(a.size||0),0);if(freed)t+=`\nSpace freed: ~${fmt(freed)}`;
  if(session.failed.length)t+=`\n\nCould not remove (${session.failed.length}):\n`+session.failed.map(a=>line(a)+' — '+a.error).join('\n');
  return t;
}
function updatePost(){
  const has=session.removed.length||session.failed.length;
  $('#note').style.display=has?'flex':'none';
  $('#post').disabled=!(has&&ticket);
  $('#post').textContent=ticket?`Post note to #${ticket.number}`:'Enter ticket # to post';
}
$('#uninst').onclick=async()=>{
  const list=apps.filter(a=>sel.has(a.bundle));
  if(!await ask(`Uninstall ${list.length} app(s) from ${(dev()||{}).name||'the iPhone'}?\n\n${list.slice(0,25).map(a=>a.name).join('\n')}${list.length>25?'\n…':''}\n\nApp data on the phone is deleted with each app.`,'Uninstall'))return;
  $('#uninst').disabled=true;
  for(const a of list){
    log(`Removing ${a.name}…`);
    const r=await api('/api/uninstall',{udid:udid(),bundle:a.bundle});
    if(r.ok){log(`${a.name}: removed`,'ok');session.removed.push(a);apps=apps.filter(x=>x.bundle!==a.bundle);sel.delete(a.bundle)}
    else{log(`${a.name}: ${r.error}`,'bad');session.failed.push({...a,error:r.error})}
    render();
  }
  $('#notetext').value=buildNote();updatePost();
  if(ticket)log(`Review the note below, then click "Post note to #${ticket.number}".`);
};
$('#post').onclick=async()=>{
  if(!ticket)return;$('#post').disabled=true;
  const r=await api('/api/rs/note',{ticket_id:ticket.id,body:$('#notetext').value});
  if(r.ok){log(`Note posted to ticket #${ticket.number}${r.demo?' (demo — not really sent)':''}`,'ok');session={removed:[],failed:[]};$('#notetext').value='';}
  else log('Note failed: '+r.error,'bad');
  updatePost();
};
$('#copynote').onclick=()=>{navigator.clipboard.writeText($('#notetext').value).then(()=>log('Note copied.','ok'))};
$('#clearnote').onclick=async()=>{if(await ask('Discard this note?','Discard')){session={removed:[],failed:[]};$('#notetext').value='';updatePost()}};

// ---- settings
$('#settings').onclick=async()=>{
  const s=await api('/api/settings');
  $('#s_sub').value=s.rs_subdomain||'';$('#s_key').value='';$('#s_keyset').textContent=s.rs_api_key_set?'(saved)':'(not set)';
  $('#s_tech').value=s.tech||'';$('#s_hidden').checked=!!s.hidden_note;$('#s_origins').value=(s.allowed_origins||[]).join('\n');
  $('#dlg').showModal();
};
$('#s_save').onclick=async e=>{
  e.preventDefault();
  const r=await api('/api/settings',{rs_subdomain:$('#s_sub').value,rs_api_key:$('#s_key').value,tech:$('#s_tech').value,
    hidden_note:$('#s_hidden').checked,allowed_origins:$('#s_origins').value.split('\n').map(x=>x.trim()).filter(Boolean)});
  log(r.ok?'Settings saved.':'Settings failed: '+r.error,r.ok?'ok':'bad');$('#dlg').close();
  if($('#ticket').value)lookupTicket();
};
$('#quit').onclick=async()=>{if(!await ask('Stop LR iOS Cleaner?','Stop'))return;await api('/api/quit',{});document.body.innerHTML='<div class="empty">LR iOS Cleaner stopped. You can close this tab.</div>'};

(async()=>{
  const s=await api('/api/settings');if(s.demo)$('#demo').hidden=false;
  if(P.get('ticket')){$('#ticket').value=P.get('ticket');lookupTicket()}
  scan();
})();
</script></body></html>"""


if __name__ == "__main__":
    main()
