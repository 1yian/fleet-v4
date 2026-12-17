import base64
import io
import json
import os
import select
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

import mss
from PIL import Image, ImageChops
from Xlib import XK, X, Xatom, display, error, protocol
from Xlib.ext import damage, xtest


def private_display(unit):
    parent = subprocess.check_output(['systemctl', '--user', 'show', unit, '-p', 'MainPID', '--value'], text=True).strip()
    if not parent.isdecimal() or int(parent) < 2:
        raise RuntimeError('Chrome is not running')
    pid = int(subprocess.check_output(['pgrep', '-P', parent, '-x', 'Xvfb']))
    args = Path(f'/proc/{pid}/cmdline').read_bytes().decode().split('\0')
    if not args[1].startswith(':') or not args[1][1:].isdecimal():
        raise RuntimeError('Expected a local Xvfb display')
    os.environ['DISPLAY'] = args[1]
    os.environ['XAUTHORITY'] = args[args.index('-auth') + 1]
    return display.Display()


x = private_display(sys.argv[1])
root = x.screen().root
mobile = sys.argv[2] == 'mobile'
x.damage_query_version()
watch = root.damage_create(damage.DamageReportNonEmpty)
clipboard = root.create_window(0, 0, 1, 1, 0, X.CopyFromParent)
selection, targets, utf8 = [x.intern_atom(name) for name in ('CLIPBOARD', 'TARGETS', 'UTF8_STRING')]
buttons = set()
wheel = {'deltaX': 0, 'deltaY': 0}


def windows():
    for window in reversed(root.query_tree().children):
        try:
            if window.get_attributes().map_state == X.IsViewable:
                yield window, window.get_geometry()
        except (error.BadWindow, error.BadDrawable):
            continue


def narrow():
    for window, bounds in windows():
        if bounds.width >= 500 and (window.get_wm_class() or ('',))[0].startswith('google-chrome ('):
            window.configure(x=0, y=0, width=500, height=900)
            x.sync()
            return window, bounds
    raise RuntimeError('No Chrome window')


@contextmanager
def modifiers(flags):
    codes = [x.keysym_to_keycode(k) for flag, k in ((1, XK.XK_Alt_L), (2, XK.XK_Control_L), (8, XK.XK_Shift_L)) if flags & flag]
    for code in codes:
        xtest.fake_input(x, X.KeyPress, code)
    try:
        yield
    finally:
        for code in reversed(codes):
            xtest.fake_input(x, X.KeyRelease, code)


def stroke(key, flags=0):
    name = {'Enter': 'Return', 'Backspace': 'BackSpace', 'ArrowUp': 'Up', 'ArrowDown': 'Down',
            'ArrowLeft': 'Left', 'ArrowRight': 'Right', 'PageUp': 'Prior', 'PageDown': 'Next'}.get(key, key)
    sym = ord(name) if len(name) == 1 else XK.string_to_keysym(name)
    code = x.keysym_to_keycode(sym) if sym else 0
    if not code:
        return False
    if x.keycode_to_keysym(code, 1) == sym and x.keycode_to_keysym(code, 0) != sym:
        flags |= 8
    with modifiers(flags):
        xtest.fake_input(x, X.KeyPress, code)
        xtest.fake_input(x, X.KeyRelease, code)
    return True


def paste(text):
    global contents
    contents = text.encode()
    clipboard.set_selection_owner(selection, X.CurrentTime)
    stroke('v', 2)


def serve_clipboard(event):
    prop = event.property or event.target
    if event.target == targets:
        event.requestor.change_property(prop, Xatom.ATOM, 32, [targets, utf8])
    elif event.target == utf8:
        for i in range(0, len(contents), 65536):
            event.requestor.change_property(prop, utf8, 8, contents[i:i+65536], X.PropModeAppend if i else X.PropModeReplace)
    else:
        prop = X.NONE
    event.requestor.send_event(protocol.event.SelectionNotify(time=event.time, requestor=event.requestor,
                               selection=selection, target=event.target, property=prop))
    x.flush()


def drive(event):
    kind = event['type']
    if kind == 'text':
        if len(event['text']) != 1 or not stroke(event['text']):
            paste(event['text'])
    elif kind == 'key':
        if not stroke(event['key'], event['modifiers']) and len(event['key']) == 1:
            paste(event['key'])
    elif kind == 'reset':
        for axis in wheel:
            wheel[axis] = 0
        for button in buttons:
            xtest.fake_input(x, X.ButtonRelease, button)
        buttons.clear()
    else:
        xtest.fake_input(x, X.MotionNotify, x=round(event['x']), y=round(event['y']))
        button = {'middle': 2, 'right': 3}.get(event.get('button'), 1)
        if kind in ('down', 'click'):
            xtest.fake_input(x, X.ButtonPress, button)
            buttons.add(button)
        if kind in ('up', 'click'):
            xtest.fake_input(x, X.ButtonRelease, button)
            buttons.discard(button)
        if kind == 'wheel':
            for axis, base in [('deltaX', 6), ('deltaY', 4)]:
                wheel[axis] += event.get(axis, 0)
                ticks = round(wheel[axis] / 120)
                wheel[axis] -= ticks * 120
                for _ in range(min(32, abs(ticks))):
                    xtest.fake_input(x, X.ButtonPress, base + (ticks > 0))
                    xtest.fake_input(x, X.ButtonRelease, base + (ticks > 0))
    x.flush()


def stream(screen):
    pending = b''
    previous = None
    last = 0
    dirty = True
    due = 0
    while True:
        timeout = max(0, due - time.monotonic()) if dirty else None
        ready = select.select([x, 0], [], [], 0 if x.pending_events() else timeout)[0]
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                return
            *lines, pending = (pending + data).split(b'\n')
            for line in lines:
                event = json.loads(line)
                with modifiers(event.get('modifiers', 0) if 'x' in event else 0):
                    drive(event)
            x.flush()
            due = 0
            dirty = True
        while x.pending_events():
            event = x.next_event()
            if event.type == X.SelectionRequest:
                serve_clipboard(event)
            else:
                dirty = True
        now = time.monotonic()
        if not dirty or now < due:
            continue
        x.damage_subtract(watch)
        x.sync()
        dirty = False
        area = screen.monitors[0].copy()
        if mobile:
            area['width'] = min(area['width'], max([500] + [g.x + g.width for _, g in windows()]))
        raw = screen.grab(area)
        image = Image.frombytes('RGB', raw.size, raw.raw, 'raw', 'BGRX')
        if previous and image.size != previous.size:
            drive({'type': 'reset'})
        if previous and image.size == previous.size:
            box = ImageChops.difference(image, previous).getbbox()
            if not box:
                continue
            if due and now - last < 0.33 and (box[2] - box[0]) * (box[3] - box[1]) < 6500:
                dirty = True
                due = last + 0.33
                continue
        buf = io.BytesIO()
        image.save(buf, 'JPEG', quality=82)
        print(json.dumps({'width': image.width, 'height': image.height, 'jpeg': base64.b64encode(buf.getvalue()).decode()}))
        previous = image
        last = now
        due = now + 0.09


original = narrow() if mobile else None
try:
    with mss.MSS() as screen:
        stream(screen)
finally:
    drive({'type': 'reset'})
    if original:
        window, bounds = original
        window.configure(x=bounds.x, y=bounds.y, width=bounds.width, height=bounds.height)
    x.sync()
    x.close()
