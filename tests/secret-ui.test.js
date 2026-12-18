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
    await wait(() => owner._secretEntries.length === 1);
    let secret = owner._secretEntries[0];

    assert(
      secret.text === 'synthetic confidential copy' &&
        !secret.menuItem.accessible_name.includes('synthetic'),
      'Masked capture',
    );
    assert(!owner.entries.last(), 'Confidential copy in persistent history');
    assert(!owner._secretCountdownTimer, 'Countdown while closed');
    owner.menu.open();
    await wait(
      () => owner._secretCountdownTimer && secret.menuItem?.countdown.text,
    );
    const row = secret.menuItem;
    row.grab_key_focus();
    assert(
      row.get_accessible().get_description(),
      'Remaining time is available on focus',
    );
    owner.settings.set_boolean('process-primary-selection', true);
    St.Clipboard.get_default().set_text(
      St.ClipboardType.PRIMARY,
      'selection only',
    );
    await wait(() => owner.entries.last()?.text === 'selection only');
    assert(
      owner._visiblePasteCandidates()[0].entry === secret,
      'Selecting text displaced the current secret',
    );
    owner.settings.set_boolean('process-primary-selection', false);
    owner._removeEntry(owner.entries.last(), true, false);
    const initial = secret.menuItem.countdown.text;
    await wait(() => secret.menuItem.countdown.text !== initial);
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
    owner._activatePasteEntry(secret);
    await wait(
      () => read(root + '/generated-pasted') === 'synthetic confidential copy',
    );
    await wait(() => !owner._quickPasteBusy);
    assert(
      owner._hasClipboardToken(secret.transfer.token),
      'Mark lost during paste',
    );
    assert(
      owner._secretEntries.length === 1 && !owner.entries.last(),
      'Own copy was recorded',
    );
    const assertSecretMarker = async () => {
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
        new TextDecoder().decode(marker.steal_as_bytes().get_data()) ===
          'secret',
        'Replayed marker must contain secret',
      );
    };
    await assertSecretMarker();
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
    // A different confidential item must still replace the current offer.
    owner._clipboardOwnerSince = GLib.get_monotonic_time();
    owner._rememberSecret('another synthetic item', owner._clipboardGeneration);
    const another = owner._secretEntries[0];
    const beforeSwitch = read(root + '/generated-pasted');
    const firstDeadline = secret.deadline;
    const cancelSwitch = async (onHandover = () => owner.menu.open()) => {
      let cancelled = false;
      owner.menu.open();
      await delay(150);
      const signal = owner.selection.connect('owner-changed', () => {
        if (
          !cancelled &&
          another.pendingTransfer &&
          owner._hasClipboardToken(another.pendingTransfer.token)
        ) {
          cancelled = true;
          owner.menu.close();
          onHandover();
        }
      });
      try {
        owner._activatePasteEntry(another);
        await wait(() => !owner._quickPasteBusy);
        assert(
          cancelled && read(root + '/generated-pasted') === beforeSwitch,
          'Expected cancellation before paste',
        );
      } finally {
        owner.selection.disconnect(signal);
      }
    };
    await cancelSwitch();
    assert(
      (await clipboard()) === secret.text &&
        secret.text &&
        secret.deadline === firstDeadline &&
        owner._hasClipboardToken(secret.transfer.token),
      'Cancelling a confidential switch must restore the previous marked offer',
    );
    await assertSecretMarker();

    await cancelSwitch(() => {});
    assert(
      !owner.menu.isOpen &&
        (await clipboard()) === secret.text &&
        secret.deadline === firstDeadline,
      'Rollback must also work when the panel stays closed',
    );

    // Replace B while the rollback provider is still preparing A.
    await cancelSwitch(() => {
      GLib.timeout_add(0, 1, () => {
        if (!owner._quickPasteBusy) return GLib.SOURCE_REMOVE;
        if (!secret.pendingTransfer) return GLib.SOURCE_CONTINUE;
        St.Clipboard.get_default().set_text(
          St.ClipboardType.CLIPBOARD,
          'external during rollback',
        );
        return GLib.SOURCE_REMOVE;
      });
    });
    assert(
      (await clipboard()) === 'external during rollback',
      'Rollback overwrote a new external copy',
    );
    owner.settings.set_boolean('paste-on-selection', false);
    owner.menu.open();
    await delay(150);
    owner._activatePasteEntry(secret);
    await wait(() => !owner._quickPasteBusy);
    assert(
      (await clipboard()) === secret.text,
      'Failed to prepare expiry check',
    );
    await cancelSwitch(() => owner._forgetSecret(secret));
    assert(
      !(await clipboard()) && !secret.text,
      'Removed confidential item was restored',
    );
    owner.settings.set_boolean('paste-on-selection', false);
    owner.menu.open();
    await delay(150);
    owner._activatePasteEntry(another);
    await wait(() => !owner._quickPasteBusy && another.transfer);
    assert(
      (await clipboard()) === another.text &&
        owner._hasClipboardToken(another.transfer.token),
      'Copy-only did not switch confidential items',
    );
    owner.settings.set_boolean('paste-on-selection', true);
    owner._clearHistory();
    assert(
      !(await clipboard()) && !owner._secretEntries.length,
      'Confirmed clear left the owned confidential copy',
    );
    owner._clipboardOwnerSince = GLib.get_monotonic_time();
    owner._rememberSecret(
      'synthetic confidential copy',
      owner._clipboardGeneration,
    );
    secret = owner._secretEntries[0];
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
          second.entry === secret &&
          first.shortcutLabel.text === '1' &&
          second.shortcutLabel.text === '2',
        'Mixed history and keyboard shortcuts must use the displayed copy order',
      );
    };
    assertOrder();
    owner.searchEntry.set_text('ordinary');
    owner.searchEntry.set_text('');
    assertOrder();

    const ordinary = owner.entries.last();
    const deadline = secret.deadline;
    const beforePaste = read(root + '/generated-pasted');
    owner._activatePasteEntry(secret);
    for (let i = 0; i < 500 && !secret.pendingTransfer; i++) await delay(1);
    assert(
      secret.pendingTransfer,
      'Expected a confidential transfer in preparation',
    );
    owner.menu.close();
    owner.menu.open();
    await wait(() => !owner._quickPasteBusy);
    assert(
      !secret.pendingTransfer &&
        (await clipboard()) === ordinary.text &&
        read(root + '/generated-pasted') === beforePaste,
      'Reopening during provider preparation must leave the target and clipboard intact',
    );
    owner._activatePasteEntry(secret);
    await wait(() => !owner._quickPasteBusy);
    assert(
      (await clipboard()) === ordinary.text &&
        owner._currentClipboardEntry === ordinary &&
        read(root + '/generated-pasted') === beforePaste + secret.text &&
        secret.deadline === deadline,
      'Temporary paste must restore the ordinary clipboard and retain the deadline',
    );
    assertOrder();

    owner.settings.set_boolean('paste-on-selection', false);
    owner.menu.open();
    await delay(150);
    owner._activatePasteEntry(secret);
    await wait(() => !owner._quickPasteBusy);
    assert(
      (await clipboard()) === secret.text &&
        read(root + '/generated-pasted') === beforePaste + secret.text &&
        owner._ownerSecretToken === secret.transfer?.token &&
        !owner._currentClipboardEntry &&
        owner._visiblePasteCandidates()[0]?.entry === secret &&
        secret.deadline === deadline,
      'Copy-only must track the masked clipboard owner at the head without renewing its deadline',
    );
    owner.settings.set_boolean('paste-on-selection', true);
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      ordinary.text,
    );
    await wait(() => owner._currentClipboardEntry === ordinary);
    assertOrder();

    owner.settings.set_boolean('keep-menu-open', true);
    owner.menu.open();
    await delay(150);
    const sendBeforeReopen = owner._sendQuickPasteKeys;
    const savedAction = owner._pasteAfterAction;
    owner._pasteAfterAction = 'enter';
    let reopened = false;
    owner._sendQuickPasteKeys = function (...args) {
      sendBeforeReopen.apply(this, args);
      GLib.timeout_add(0, 55, () => {
        owner.menu.close();
        owner.menu.open();
        reopened = owner.menu.isOpen;
        return GLib.SOURCE_REMOVE;
      });
    };
    try {
      const before = read(root + '/generated-pasted');
      owner._activatePasteEntry(secret);
      await wait(() => !owner._quickPasteBusy);
      assert(
        reopened &&
          read(root + '/generated-pasted') === before + secret.text &&
          (await clipboard()) === ordinary.text,
        'Reopening the panel must cancel the previous Enter while restoring the clipboard',
      );
    } finally {
      owner._sendQuickPasteKeys = sendBeforeReopen;
      owner._pasteAfterAction = savedAction;
      owner.menu.close();
      owner.settings.set_boolean('keep-menu-open', false);
    }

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
        owner._activatePasteEntry(candidate);
        await wait(() => !owner._quickPasteBusy && !candidate.text);
      } finally {
        owner._sendQuickPasteKeys = send;
      }
    };
    await pasteAtExpiry(secret, null);
    assert(
      (await clipboard()) === 'new ordinary copy',
      'Expiry lost the previous ordinary clipboard',
    );
    owner._clipboardOwnerSince = GLib.get_monotonic_time();
    owner._rememberSecret(
      'second synthetic confidential copy',
      owner._clipboardGeneration,
    );
    await pasteAtExpiry(owner._secretEntries[0], 'newer external copy');
    assert(
      (await clipboard()) === 'newer external copy',
      'Expiry replaced an intervening copy',
    );
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      'new ordinary copy',
    );
    await wait(() => owner.entries.last()?.text === 'new ordinary copy');
    // Give this synthetic entry a short remaining lifetime so the real expiry
    // callback also runs after an interrupted re-copy.
    owner._clipboardOwnerSince = GLib.get_monotonic_time() - 117_000_000;
    owner._rememberSecret('synthetic re-copy', owner._clipboardGeneration);
    const recopy = owner._secretEntries[0];
    const originalDeadline = recopy.deadline;
    owner.settings.set_boolean('paste-on-selection', false);
    owner.menu.open();
    await delay(150);
    owner._activatePasteEntry(recopy);
    await wait(() => !owner._quickPasteBusy && recopy.transfer);
    const originalProvider = recopy.transfer;
    owner.menu.open();
    await delay(150);
    owner._activatePasteEntry(recopy);
    await wait(() => !owner._quickPasteBusy);
    assert(
      !owner.menu.isOpen &&
        recopy.transfer === originalProvider &&
        !recopy.pendingTransfer &&
        owner._hasClipboardToken(originalProvider.token) &&
        (await clipboard()) === recopy.text &&
        recopy.deadline === originalDeadline,
      'Copy-only re-selection must reuse the active provider and original expiry',
    );
    owner.settings.set_boolean('paste-on-selection', true);
    owner.settings.set_boolean('keep-menu-open', true);
    owner.menu.open();
    await delay(150);
    const beforeReuse = read(root + '/generated-pasted');
    owner._activatePasteEntry(recopy);
    owner.menu.close();
    owner.menu.open();
    await wait(() => !owner._quickPasteBusy);
    assert(
      read(root + '/generated-pasted') === beforeReuse &&
        recopy.transfer === originalProvider &&
        owner._hasClipboardToken(originalProvider.token) &&
        (await clipboard()) === recopy.text,
      'Reopening before paste must not revive the cancelled selection',
    );
    owner.menu.open();
    await delay(150);
    owner._activatePasteEntry(recopy);
    await wait(() => !owner._quickPasteBusy);
    assert(
      read(root + '/generated-pasted') === beforeReuse + recopy.text &&
        owner.menu.isOpen &&
        recopy.transfer === originalProvider &&
        owner._hasClipboardToken(originalProvider.token) &&
        recopy.deadline === originalDeadline &&
        (await clipboard()) === recopy.text,
      'Pinned paste must reuse the provider and original deadline',
    );
    const send = owner._sendQuickPasteKeys;
    const post = owner._sendPostPasteAction;
    const previousAction = owner._pasteAfterAction;
    const sentActions = [];
    owner._sendPostPasteAction = (action) => {
      sentActions.push(action);
      post.call(owner, action);
    };
    try {
      owner._sendQuickPasteKeys = (...args) => {
        send.apply(owner, args);
        this.keyboard.notify_key(
          GLib.get_monotonic_time(),
          42,
          Clutter.KeyState.PRESSED,
        );
      };
      for (const action of ['tab', 'enter']) {
        const before = read(root + '/generated-pasted');
        owner._pasteAfterAction = action;
        owner._activatePasteEntry(recopy);
        await wait(() => !owner._quickPasteBusy);
        this.keyboard.notify_key(
          GLib.get_monotonic_time(),
          42,
          Clutter.KeyState.RELEASED,
        );
        await wait(() => !owner._quickPasteKeysAreHeld());
        assert(
          sentActions.length === 0 &&
            read(root + '/generated-pasted') === before + recopy.text,
          'A held modifier must suppress only the post-paste key',
        );
      }
      owner._sendQuickPasteKeys = send;
      const before = read(root + '/generated-pasted');
      owner._activatePasteEntry(recopy);
      await wait(() => !owner._quickPasteBusy);
      assert(
        sentActions.join() === 'enter' &&
          read(root + '/generated-pasted') === before + recopy.text + '\n',
        'With modifiers released, send the configured key after the confidential paste',
      );
    } finally {
      this.keyboard.notify_key(
        GLib.get_monotonic_time(),
        42,
        Clutter.KeyState.RELEASED,
      );
      owner._sendQuickPasteKeys = send;
      owner._sendPostPasteAction = post;
      owner._pasteAfterAction = previousAction;
    }
    owner.menu.close();
    owner.settings.set_boolean('keep-menu-open', false);
    await wait(() => !recopy.text);
    assert(
      !(await clipboard()) && !owner._hasClipboardToken(originalProvider.token),
      'Cancelled re-copy left clipboard data after original expiry',
    );
    owner.settings.set_boolean('paste-on-selection', true);
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      'new ordinary copy',
    );
    await wait(
      () => owner._currentClipboardEntry?.text === 'new ordinary copy',
    );
    owner.settings.set_boolean('temporary-secrets', false);
    await wait(() => !owner._secretEntries.length);
    assert(!secret.text, 'Revoked entry retained its text');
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
    assert(!owner._secretEntries.length, 'Retention disabled');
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
    const nearExpiry = owner._secretEntries[0];
    assert(nearExpiry, 'Near-expiry item missing');
    await wait(() => !owner._secretEntries.length);
    assert(!nearExpiry.text, 'Expiry did not release the text');
    owner.settings.set_int('copy-feedback', 0);
    owner._clearHistory();
    const capture = (value) => {
      owner._clipboardOwnerSince = GLib.get_monotonic_time();
      owner._rememberSecret(value, owner._clipboardGeneration);
    };
    const copy = async (value) => {
      St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, value);
      await wait(() => owner._currentClipboardEntry?.text === value);
    };
    await copy('older ordinary');
    capture('masked');
    await copy('latest ordinary');
    owner._deleteEntryAndRestoreLatest(owner.entries.last());
    assert(
      (await clipboard()) === 'older ordinary' &&
        owner._visiblePasteCandidates()[0].entry === owner.entries.last(),
      'Restoring ordinary copy must promote it past the confidential row',
    );

    owner.settings.set_int('history-size', 1);
    assert(
      owner.entries.length === 1 && !owner._secretEntries.length,
      'Lowered limit applies to merged history',
    );
    capture('only secret');
    assert(
      !owner.entries.length && owner._secretEntries.length === 1,
      'Secret capture evicts oldest ordinary item',
    );
    await copy('only ordinary');
    assert(
      owner.entries.length === 1 && !owner._secretEntries.length,
      'Ordinary capture evicts oldest secret',
    );
    owner.settings.set_int('history-size', 1000);
    owner._clearHistory();
    capture('oldest secret');
    for (let n = 1; n <= 52; n++)
      owner._processClipboardContent('item ' + n, true, true);
    owner._onSearchTextChanged();
    const firstBatch = owner._visiblePasteCandidates();
    assert(
      firstBatch.length === 50 && !owner._secretEntries[0].menuItem,
      'Offscreen secret allocated in first batch',
    );
    owner._loadMoreScrollRows('history');
    const expanded = owner._visiblePasteCandidates();
    assert(
      expanded.length === 53 &&
        expanded[52].entry.secret &&
        firstBatch.every((item, index) => expanded[index] === item),
      'Scroll shifted existing mixed history rows',
    );
  }
}
