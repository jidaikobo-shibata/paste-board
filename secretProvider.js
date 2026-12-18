// The Shell passes the bytes through a pipe, never the command line or a file.
// GTK owns both formats on the same Wayland selection. A short-lived surface
// receives the input serial needed to publish, then returns focus to the app.
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=3.0';
import Gdk from 'gi://Gdk?version=3.0';
import { SECRET_HINT, MAX_SECRET_MINUTES } from './secretClipboard.js';
import { MAX_TEXT_BYTES } from './inputLimits.js';

const [token, deadlineArg, expectedToken] = ARGV;
const deadline = Number(deadlineArg);
const remaining = () =>
  Math.ceil((deadline - GLib.get_monotonic_time()) / 1000);
if (
  !/^application\/x-paste-board-[0-9a-f-]{36}$/.test(token) ||
  !Number.isFinite(deadline) ||
  remaining() <= 0 ||
  remaining() > MAX_SECRET_MINUTES * 60000
)
  throw Error('Invalid transfer');
const stdin = new GioUnix.InputStream({ fd: 0, close_fd: true });
const input = new Gio.DataInputStream({ base_stream: stdin });
const length = input.read_uint32(null);
if (!length || length > MAX_TEXT_BYTES) throw Error('Invalid transfer size');
const data = new Uint8Array(length);
let offset = 0;
while (offset < length) {
  const chunk = input
    .read_bytes(Math.min(length - offset, 65536), null)
    .get_data();
  if (!chunk.length) throw Error('Incomplete transfer');
  data.set(chunk, offset);
  offset += chunk.length;
}
Gtk.init(null);
const surface = new Gtk.Window({ title: 'Paste Board', decorated: false });
surface.set_default_size(1, 1);
const atom = (name) => Gdk.Atom.intern(name, false);
const selection = atom('CLIPBOARD');
const targets = [
  'text/plain;charset=utf-8',
  'text/plain',
  'UTF8_STRING',
  SECRET_HINT,
  token,
];
const loop = new GLib.MainLoop(null, false);
let published = false;

surface.connect('selection-get', (_w, request, index) => {
  if (remaining() <= 0) return;
  const value =
    index < 3
      ? data
      : index === 3
        ? new TextEncoder().encode('secret')
        : new Uint8Array([1]);
  request.set(atom(targets[index]), 8, value);
});
surface.connect('selection-clear-event', () => {
  if (published) loop.quit();
  return false;
});
surface.connect('key-release-event', (_w, event) => {
  if (
    event.get_keyval()[1] !== Gdk.KEY_Shift_L ||
    published ||
    remaining() <= 0
  )
    return false;
  if (
    expectedToken &&
    !Gtk.Clipboard.get(selection).wait_is_target_available(atom(expectedToken))
  ) {
    loop.quit();
    return true;
  }
  published = Gtk.selection_owner_set_for_display(
    surface.get_display(),
    surface,
    selection,
    event.get_time(),
  );
  if (!published) {
    loop.quit();
    return true;
  }
  // Register all targets together: a partial offer could look like ordinary text.
  Gtk.selection_add_targets(
    surface,
    selection,
    targets.map((mime, i) => Gtk.TargetEntry.new(mime, 0, i)),
  );
  surface.hide();
  return true;
});
input.read_bytes_async(1, GLib.PRIORITY_DEFAULT, null, (s, r) => {
  try {
    s.read_bytes_finish(r);
  } finally {
    loop.quit();
  }
});
GLib.timeout_add(0, Math.max(1, remaining()), () => {
  loop.quit();
  return GLib.SOURCE_REMOVE;
});
surface.show_all();
loop.run();
data.fill(0);
surface.destroy();
