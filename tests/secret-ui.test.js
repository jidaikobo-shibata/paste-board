import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
const delay = (ms) =>
  new Promise((resolve) =>
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
      resolve();
      return GLib.SOURCE_REMOVE;
    }),
  );
const assert = (value, message) => {
  if (!value) throw Error(message);
};
const read = (path) =>
  new TextDecoder().decode(GLib.file_get_contents(path)[1]);
export default class extends Extension {
  enable() {
    this.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1800, () => {
      this.timer = null;
      this.check()
        .then(() => this.finish('PASS'))
        .catch((error) => {
          console.error('SECRET_UI', error);
          this.finish('FAIL');
        });
      return GLib.SOURCE_REMOVE;
    });
  }
  disable() {
    if (this.timer) GLib.Source.remove(this.timer);
    this.target?.force_exit();
  }
  finish(result) {
    this.target?.force_exit();
    GLib.file_set_contents(GLib.get_user_cache_dir() + '/result', result);
  }
  async check() {
    const extension = Main.extensionManager.lookup(
      'paste-board@jidaikobo.shibata',
    );
    const owner = extension.stateObj.clipboardIndicator;
    const { _, format } = await import('file://' + extension.path + '/i18n.js');
    const root = GLib.get_user_cache_dir();
    const wait = async (predicate) => {
      for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await delay(40);
      }
      throw Error('Timed out waiting for confidential paste');
    };
    const launcher = new Gio.SubprocessLauncher({
      flags: Gio.SubprocessFlags.NONE,
    });
    launcher.setenv(
      'WAYLAND_DISPLAY',
      GLib.getenv('PASTE_BOARD_TEST_DISPLAY'),
      true,
    );
    launcher.setenv('PASTE_BOARD_TEST_SECRET', '1', true);
    this.keyboard = Clutter.get_default_backend()
      .get_default_seat()
      .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    Main.overview.hide();
    this.target = launcher.spawnv([
      'gjs',
      '-m',
      extension.path + '/tests/generated-tabs-target.mjs',
    ]);
    await wait(() =>
      global
        .get_window_actors()
        .some(
          (actor) =>
            actor.meta_window.get_title() === 'Generated tab paste target',
        ),
    );
    const target = global
      .get_window_actors()
      .find(
        (actor) =>
          actor.meta_window.get_title() === 'Generated tab paste target',
      ).meta_window;
    await delay(500);
    target.activate(global.get_current_time());
    await delay(500);
    await wait(() => owner._secretRows.length === 1);
    let row = owner._secretRows[0];
    assert(
      row.entry.text === 'synthetic confidential copy' &&
        !row.accessible_name.includes('synthetic'),
      'Masked capture',
    );
    assert(!owner.entries.last(), 'Confidential copy in persistent history');
    assert(!owner._secretCountdownTimer, 'Countdown while closed');
    owner.menu.open();
    await wait(() => owner._secretCountdownTimer && row.countdown.text);
    row.grab_key_focus();
    assert(
      row.get_accessible().get_description(),
      'Remaining time is available on focus',
    );
    const initial = row.countdown.text;
    await wait(() => row.countdown.text !== initial);
    assert(
      owner._secretTimeLeft(42000000, 0) === format(_('%d sec left'), 42),
      'Seconds-only countdown',
    );
    owner.searchEntry.set_text('synthetic');
    await delay(80);
    assert(
      !owner._visiblePasteCandidates().some((item) => item.entry.secret),
      'Secret exposed through search',
    );
    owner.searchEntry.set_text('');
    await delay(180);
    owner._activatePasteEntry(row.entry);
    await wait(
      () => read(root + '/generated-pasted') === 'synthetic confidential copy',
    );
    await wait(() => !owner._quickPasteBusy);
    assert(
      owner._hasClipboardToken(row.entry.transfer.token),
      'Mark lost during paste',
    );
    assert(
      owner._secretRows.length === 1 && !owner.entries.last(),
      'Own copy was recorded',
    );
    const marker = Gio.MemoryOutputStream.new_resizable();
    await new Promise((resolve, reject) =>
      owner.selection.transfer_async(
        1,
        'x-kde-passwordManagerHint',
        64,
        marker,
        null,
        (src, res) => {
          try {
            src.transfer_finish(res);
            resolve();
          } catch (error) {
            reject(error);
          }
        },
      ),
    );
    marker.close(null);
    assert(
      new TextDecoder().decode(marker.steal_as_bytes().get_data()) === 'secret',
      'Replayed marker must contain secret',
    );

    const clipboard = () =>
      new Promise((resolve) =>
        St.Clipboard.get_default().get_text(
          St.ClipboardType.CLIPBOARD,
          (_, value) => resolve(value),
        ),
      );
    const confirmDetail = () => {
      const confirm = owner._confirmPanelAction;
      let detail;
      owner._confirmPanelAction = (_title, _message, text) => {
        detail = text;
      };
      try {
        owner._confirmRemoveAll();
      } finally {
        owner._confirmPanelAction = confirm;
      }
      return detail;
    };
    assert(
      confirmDetail() ===
        _(
          'The confidential item on the clipboard will also be cleared. Paste sets will be kept.',
        ),
      'Owned secret clear warning',
    );
    owner._clearHistory();
    assert(
      !(await clipboard()) && !owner._secretRows.length,
      'Confirmed clear left the owned confidential copy',
    );
    owner._clipboardOwnerSince = GLib.get_monotonic_time();
    owner._rememberSecret(
      'synthetic confidential copy',
      owner._clipboardGeneration,
    );
    row = owner._secretRows[0];
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      'new ordinary copy',
    );
    await wait(() => owner.entries.last()?.text === 'new ordinary copy');
    assert(
      confirmDetail() === _('The clipboard and paste sets will be kept.'),
      'Ordinary clipboard clear warning',
    );
    owner.settings.set_int('quick-paste-modifiers', 8);
    owner.menu.open();
    await delay(150);
    const assertOrder = () => {
      const [first, second] = owner._visiblePasteCandidates();
      assert(
        first?.entry.text === 'new ordinary copy' &&
          second === row &&
          first.shortcutLabel.text === '1' &&
          second.shortcutLabel.text === '2',
        'Mixed history and keyboard shortcuts must use the displayed copy order',
      );
    };
    assertOrder();
    owner.searchEntry.set_text('ordinary');
    owner.searchEntry.set_text('');
    assertOrder();

    const pasteAtExpiry = async (candidate, newerCopy) => {
      if (!owner.menu.isOpen) owner.menu.open();
      await delay(120);
      const send = owner._sendQuickPasteKeys;
      owner._sendQuickPasteKeys = function (...args) {
        send.apply(this, args);
        if (newerCopy)
          St.Clipboard.get_default().set_text(
            St.ClipboardType.CLIPBOARD,
            newerCopy,
          );
        GLib.timeout_add(0, 30, () => {
          owner._forgetSecret(candidate);
          return GLib.SOURCE_REMOVE;
        });
      };
      try {
        owner._activatePasteEntry(candidate.entry);
        await wait(() => !owner._quickPasteBusy && !candidate.entry.text);
      } finally {
        owner._sendQuickPasteKeys = send;
      }
    };
    await pasteAtExpiry(row, null);
    assert(
      (await clipboard()) === 'new ordinary copy',
      'Expiry lost the previous ordinary clipboard',
    );
    owner._clipboardOwnerSince = GLib.get_monotonic_time();
    owner._rememberSecret(
      'second synthetic confidential copy',
      owner._clipboardGeneration,
    );
    await pasteAtExpiry(owner._secretRows[0], 'newer external copy');
    assert(
      (await clipboard()) === 'newer external copy',
      'Expiry replaced an intervening copy',
    );
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      'new ordinary copy',
    );
    await wait(() => owner.entries.last()?.text === 'new ordinary copy');
    owner.settings.set_boolean('temporary-secrets', false);
    await wait(() => !owner._secretRows.length);
    assert(!row.entry.text, 'Revoked entry retained its text');
    const current = await new Promise((resolve) =>
      St.Clipboard.get_default().get_text(
        St.ClipboardType.CLIPBOARD,
        (_, value) => resolve(value),
      ),
    );
    assert(current === 'new ordinary copy', 'Revocation cleared a newer copy');
    this.target.force_exit();
    await delay(300);
    this.target = launcher.spawnv([
      'gjs',
      '-m',
      extension.path + '/tests/generated-tabs-target.mjs',
    ]);
    await wait(() =>
      global
        .get_window_actors()
        .some(
          (actor) =>
            actor.meta_window.get_title() === 'Generated tab paste target',
        ),
    );
    global
      .get_window_actors()
      .find(
        (actor) =>
          actor.meta_window.get_title() === 'Generated tab paste target',
      )
      .meta_window.activate(global.get_current_time());
    await delay(200);
    for (const state of [Clutter.KeyState.PRESSED, Clutter.KeyState.RELEASED])
      this.keyboard.notify_key(GLib.get_monotonic_time(), 42, state);
    await wait(() => owner._markedOwner);
    await delay(150);
    assert(!owner._secretRows.length, 'Retention disabled');
    this.target.force_exit();
    await delay(450);
    assert(
      owner.entries.last()?.text === 'new ordinary copy',
      'Compositor fallback recorded a secret',
    );
    this.target = null;
    owner.settings.set_boolean('temporary-secrets', true);
    const generation = owner._clipboardGeneration;
    assert(
      owner.settings.get_int('secret-retention-minutes') === 2,
      'Default retention',
    );
    owner.settings.set_int('secret-retention-minutes', 3);
    owner._clipboardOwnerSince = GLib.get_monotonic_time() - 179800 * 1000;
    owner._rememberSecret('dummy near expiry', generation);
    const nearExpiry = owner._secretRows[0];
    assert(nearExpiry, 'Near-expiry item missing');
    await wait(() => !owner._secretRows.length);
    assert(!nearExpiry.entry.text, 'Expiry did not release the text');
  }
}
