"""A folder picker portal that answers without a person, for test-desktop-x11.sh.

Usage: fake-portal.py <calls.log> <answer file>. The answer is a folder URI, `cancel`, or `hang`
to leave the dialog open.
"""
import sys

from gi.repository import Gio, GLib

XML = """<node><interface name="org.freedesktop.portal.FileChooser">
<method name="OpenFile"><arg type="s" direction="in"/><arg type="s" direction="in"/>
<arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method></interface></node>"""
log, answer_file = sys.argv[1:]


def open_file(conn, sender, path, iface, method, params, call):
    _, title, options = params.unpack()
    # Read before logging: the test changes the answer once it sees the request.
    with open(answer_file) as f:
        answer = f.read().strip()
    with open(log, "a") as f:
        f.write(f"{title}|directory={options.get('directory')}\n")
    handle = f"/org/freedesktop/portal/desktop/request/{sender[1:].replace('.', '_')}/{options['handle_token']}"
    call.return_value(GLib.Variant("(o)", (handle,)))
    if answer == "hang":
        return

    def respond():
        results = {} if answer == "cancel" else {"uris": GLib.Variant("as", [answer])}
        conn.emit_signal(sender, handle, "org.freedesktop.portal.Request", "Response",
                         GLib.Variant("(ua{sv})", (1 if answer == "cancel" else 0, results)))

    GLib.timeout_add(500, respond)


def ready(conn, _name):
    conn.register_object("/org/freedesktop/portal/desktop",
                         Gio.DBusNodeInfo.new_for_xml(XML).interfaces[0], open_file)


Gio.bus_own_name(Gio.BusType.SESSION, "org.freedesktop.portal.Desktop", 0, ready, None, None)
GLib.MainLoop().run()
