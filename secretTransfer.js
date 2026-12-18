import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';

// The helper is attached to this compositor even in a nested development Shell.
// Keep stdin open after the single length-prefixed payload as a lifetime guard.
export function publishSecret(entry, script, token, expectedToken = null) {
  const launcher = new Gio.SubprocessLauncher({
    flags: Gio.SubprocessFlags.STDIN_PIPE,
  });
  launcher.setenv('GDK_BACKEND', 'wayland', true);
  const client = Meta.WaylandClient.new_subprocess(
    global.display.get_context(),
    launcher,
    [
      '/usr/bin/gjs',
      '-m',
      script,
      token,
      String(entry.deadline),
      ...(expectedToken ? [expectedToken] : []),
    ],
  );
  const process = client.get_subprocess();
  const stream = process.get_stdin_pipe();
  const payload = new TextEncoder().encode(entry.text);
  const frame = new Uint8Array(4 + payload.length);
  new DataView(frame.buffer).setUint32(0, payload.length);
  frame.set(payload, 4);
  payload.fill(0);
  const bytes = new GLib.Bytes(frame);
  frame.fill(0);
  const cancel = new Gio.Cancellable();
  const write = async () => {
    let offset = 0;
    while (offset < bytes.get_size()) {
      const part = GLib.Bytes.new_from_bytes(
        bytes,
        offset,
        bytes.get_size() - offset,
      );
      const n = await new Promise((resolve, reject) =>
        stream.write_bytes_async(
          part,
          GLib.PRIORITY_DEFAULT,
          cancel,
          (s, r) => {
            try {
              resolve(s.write_bytes_finish(r));
            } catch (e) {
              reject(e);
            }
          },
        ),
      );
      if (!n) throw Error('Incomplete transfer');
      offset += n;
    }
  };
  const done = write();
  return {
    client,
    token,
    done,
    stop() {
      cancel.cancel();
      process.force_exit();
    },
  };
}
