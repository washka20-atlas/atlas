"""Locate the running Atlas desktop library, starting the user's app if needed."""
import json
import plistlib
from pathlib import Path
import subprocess
import time
from urllib.parse import urlsplit
from urllib.request import build_opener, ProxyHandler, Request, HTTPRedirectHandler

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args):return None

def installed_app(locations):
    for folder in locations:
        for name in ('Атлас.app','Atlas.app'):
            app=folder/name
            try:
                info=plistlib.loads((app/'Contents/Info.plist').read_bytes())
            except (OSError,ValueError,plistlib.InvalidFileException):
                continue
            if (isinstance(info,dict) and info.get('CFBundleIdentifier')=='local.artifactcanvas.Atlas'
                    and info.get('CFBundleExecutable')=='Atlas' and (app/'Contents/MacOS/Atlas').is_file()):
                return app
    return None


def running_origin(state):
    """Probe only this profile. MCP clients must never trigger the launch fallback."""
    record=state/'address.json'
    client=build_opener(ProxyHandler({}),NoRedirect())
    try:
        origin=json.loads(record.read_text())['origin']
        u=urlsplit(origin)
        if u.scheme!='http' or u.hostname!='127.0.0.1' or not u.port or origin!=f'http://127.0.0.1:{u.port}':return None
        req=Request(origin+'/api/status',headers={'X-Atlas-Client':'1'})
        with client.open(req,timeout=.6) as res:
            if json.loads(res.read(512)).get('app')=='local.artifactcanvas.Atlas':return origin
    except (OSError,ValueError,TypeError,KeyError):return None


def browser_url():
    state=Path.home()/'Library/Application Support/AtlasCanvas'
    origin=running_origin(state)
    if not origin:
        locations=(Path.home()/'Applications',Path('/Applications'))
        app=installed_app(locations)
        if not app:raise ValueError('Приложение Атлас не установлено.')
        subprocess.run(['/usr/bin/open','-gj',str(app)],check=True,timeout=10)
        for _ in range(60):
            origin=running_origin(state)
            if origin:break
            time.sleep(.15)
    if not origin:raise ValueError('Приложение пока не вернуло адрес локальной библиотеки.')
    return urls(origin)


def urls(origin):
    return {'library':origin+'/library.html','examples':origin+'/examples/live.html','workspace':origin+'/index.html?workspace=1'}
