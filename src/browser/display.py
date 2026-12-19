import base64
import fcntl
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
original_bounds = x.intern_atom('_FLEET_ORIGINAL_BOUNDS')
clipboard = root.create_window(0, 0, 1, 1, 0, X.CopyFromParent)
selection, targets, utf8 = [x.intern_atom(name) for name in ('CLIPBOARD', 'TARGETS', 'UTF8_STRING')]
buttons = set()
wheel = {'deltaX': 0, 'deltaY': 0}


def foreground():
    for window in reversed(root.query_tree().children):
        try:
            attrs = window.get_attributes()
            if attrs.map_state != X.IsViewable or attrs.win_class == X.InputOnly:
                continue
            browser = (window.get_wm_class() or ('',))[0].startswith('google-chrome (') and window.get_wm_transient_for() is None
            yield window, window.get_geometry(), browser
            if browser:
                return
        except (error.BadWindow, error.BadDrawable):
            continue


def geometry(bounds):
    return [bounds.x, bounds.y, bounds.width, bounds.height]


def configure(window, bounds):
    left, top, width, height = bounds
    window.configure(x=left, y=top, width=width, height=height)
    if geometry(window.get_geometry()) != bounds:
        raise RuntimeError('Could not set Chrome window bounds')


def narrow():
    for window, bounds, browser in foreground():
        if browser:
            if window.get_full_property(original_bounds, Xatom.STRING) is None:
                window.change_property(original_bounds, Xatom.STRING, 8, json.dumps(geometry(bounds)).encode())
            configure(window, [0, 0, 500, 900])
            return
    raise RuntimeError('No Chrome window')


def restore():
    for window in root.query_tree().children:
        try:
            saved = window.get_full_property(original_bounds, Xatom.STRING)
            if saved is not None:
                configure(window, json.loads(saved.value))
                window.delete_property(original_bounds)
        except (error.BadWindow, error.BadDrawable):
            continue
    x.sync()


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
    clipboard.set_selection_owner(selection, X.CurrentTime)
    stroke('v', 2)
    x.flush()
    return text.encode()


def serve_clipboard(event, contents):
    prop = event.property or event.target
    if event.target == targets:
        event.requestor.change_property(prop, Xatom.ATOM, 32, [targets, utf8])
    elif event.target == utf8 and contents:
        for i in range(0, len(contents), 65536):
            event.requestor.change_property(prop, utf8, 8, contents[i:i+65536], X.PropModeAppend if i else X.PropModeReplace)
    else:
        prop = X.NONE
    event.requestor.send_event(protocol.event.SelectionNotify(time=event.time, requestor=event.requestor,
                               selection=selection, target=event.target, property=prop))
    x.flush()
    return event.target == utf8 and prop != X.NONE


def drive(event):
    kind = event['type']
    if kind == 'text':
        if len(event['text']) != 1 or not stroke(event['text']):
            return paste(event['text'])
    elif kind == 'key':
        if not stroke(event['key'], event['modifiers']) and len(event['key']) == 1:
            return paste(event['key'])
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
    x.damage_query_version()
    watch = root.damage_create(damage.DamageReportNonEmpty)
    pending = b''
    paste_due = paste_limit = None
    contents = None
    paste_event_read = False
    previous = None
    last = 0
    dirty = True
    due = 0
    while True:
        now = time.monotonic()
        deadlines = [t for t in (due if dirty else None, paste_due) if t is not None]
        timeout = max(0, min(deadlines) - now) if deadlines else None
        buffered = paste_due is None and b'\n' in pending
        ready = select.select([x] if buffered or paste_due else [x, 0], [], [],
                              0 if buffered or x.pending_events() else timeout)[0]
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                return
            pending += data
        while x.pending_events():
            event = x.next_event()
            if event.type == X.SelectionRequest:
                if serve_clipboard(event, contents):
                    if paste_event_read:
                        contents = None
                    paste_event_read = True
                if paste_due is not None and paste_event_read:
                    paste_due = min(paste_limit, time.monotonic() + 0.1)
            else:
                dirty = True
        if paste_due and time.monotonic() >= paste_due:
            contents = None
            if x.get_selection_owner(selection) == clipboard:
                protocol.request.SetSelectionOwner(display=x.display, window=X.NONE, selection=selection, time=X.CurrentTime)
                x.flush()
            paste_due = None
        while paste_due is None and b'\n' in pending:
            line, _, pending = pending.partition(b'\n')
            event = json.loads(line)
            with modifiers(event.get('modifiers', 0) if 'x' in event else 0):
                contents = drive(event)
                if contents:
                    paste_due = paste_limit = time.monotonic() + 1
                    paste_event_read = False
            x.flush()
            dirty = True
        now = time.monotonic()
        if not dirty or now < due:
            continue
        due = now + 0.09
        x.damage_subtract(watch)
        x.sync()
        dirty = False
        area = screen.monitors[0].copy()
        if mobile:
            area['width'] = min(area['width'], max([500] + [g.x + g.width + 2 * g.border_width for _, g, _ in foreground()]))
        raw = screen.grab(area)
        image = Image.frombytes('RGB', raw.size, raw.raw, 'raw', 'BGRX')
        if previous and image.size != previous.size:
            drive({'type': 'reset'})
        if previous and image.size == previous.size:
            box = ImageChops.difference(image, previous).getbbox()
            if not box:
                continue
            if now - last < 0.33 and (box[2] - box[0]) * (box[3] - box[1]) < 6500:
                dirty = True
                due = max(due, last + 0.33)
                continue
        buf = io.BytesIO()
        image.save(buf, 'JPEG', quality=82)
        print(json.dumps({'width': image.width, 'height': image.height, 'jpeg': base64.b64encode(buf.getvalue()).decode()}))
        previous = image
        last = now


with open(os.environ['XAUTHORITY'], 'rb') as authority:
    fcntl.flock(authority, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if sys.argv[2] == 'restore':
        restore()
    elif not select.select([0], [], [], 0)[0]:
        try:
            if mobile:
                narrow()
            else:
                restore()
            with mss.MSS() as screen:
                stream(screen)
        finally:
            drive({'type': 'reset'})
            restore()
    x.close()
