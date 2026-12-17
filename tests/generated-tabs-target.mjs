import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib';
const app = new Gtk.Application({
  application_id: 'org.pasteboard.GeneratedTabTest',
});
app.connect('activate', () => {
  const view = new Gtk.TextView();
  const window = new Gtk.ApplicationWindow({
    application: app,
    title: 'Generated tab paste target',
    default_width: 500,
    default_height: 200,
    child: view,
  });
  view.buffer.connect('changed', () =>
    GLib.file_set_contents(
      `${GLib.get_user_cache_dir()}/generated-pasted`,
      view.buffer.text,
    ),
  );
  GLib.file_set_contents(`${GLib.get_user_cache_dir()}/generated-pasted`, '');
  if (GLib.getenv('PASTE_BOARD_TEST_SECRET')) {
    let offered = false;
    const offer = () => {
      window.get_clipboard().set_content(
        Gdk.ContentProvider.new_union(
          [
            ['text/plain', 'synthetic confidential copy'],
            ['x-kde-passwordManagerHint', 'secret'],
          ].map(([mime, value]) =>
            Gdk.ContentProvider.new_for_bytes(
              mime,
              new GLib.Bytes(new TextEncoder().encode(value)),
            ),
          ),
        ),
      );
    };
    window.connect('notify::is-active', () => {
      if (!window.is_active || offered) return;
      offered = true;
      offer();
    });
    const trigger = new Gtk.EventControllerKey();
    trigger.connect('key-released', (_controller, key) => {
      if (key === Gdk.KEY_Shift_L) offer();
    });
    window.add_controller(trigger);
  }
  window.present();
  view.grab_focus();
});
app.run([]);
