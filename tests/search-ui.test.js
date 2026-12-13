import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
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
          console.error('SEARCH_UI', error);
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
    const { _ } = await import(`file://${extension.path}/i18n.js`);
    const root = GLib.get_user_cache_dir();
    const wait = async (predicate) => {
      for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await delay(40);
      }
      throw Error('Timed out waiting for search UI');
    };
    const keyboard = Clutter.get_default_backend()
      .get_default_seat()
      .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
    const key = async (keyval) => {
      keyboard.notify_keyval(
        GLib.get_monotonic_time(),
        keyval,
        Clutter.KeyState.PRESSED,
      );
      keyboard.notify_keyval(
        GLib.get_monotonic_time(),
        keyval,
        Clutter.KeyState.RELEASED,
      );
      await delay(150);
    };
    const query = async (text) => {
      owner.searchEntry.set_text(text);
      await delay(120);
    };
    const rows = () => owner._visiblePasteCandidates();
    const clipboard = () =>
      new Promise((resolve) =>
        St.Clipboard.get_default().get_text(
          St.ClipboardType.CLIPBOARD,
          (_c, text) => resolve(text),
        ),
      );
    owner.settings.set_int('quick-paste-modifiers', 8);
    Main.overview.hide();
    owner.settings.set_boolean('pause-command-previews', false);
    owner.settings.set_boolean('keep-menu-open', true);
    owner._pasteAfterAction = 'none';
    assert(
      owner.settings.get_boolean('search-all-tabs') &&
        owner._allTabsCheck.checked,
      'All-tabs search is not enabled by default',
    );
    GLib.file_set_contents(root + '/generator-count', '0');
    GLib.file_set_contents(root + '/command-count', '0');
    const manual = owner._pasteSets.create('Services');
    owner._pasteSets.put(manual, { name: 'prod', text: 'server manual' });
    owner._pasteSets.put(manual, { name: 'dev', text: 'server development' });
    const commands = owner._pasteSets.create('Commands');
    owner._pasteSets.put(commands, {
      name: 'prod server command',
      kind: 'command',
      text: '',
      command: `printf '1' > '${root}/command-count'; printf 'command chosen'`,
      executionMode: 'bash',
      trimTrailingNewlines: true,
      previewOnOpen: true,
    });
    const generated = owner._pasteSets.create('Hosts', {
      kind: 'generated',
      command: `n=$(cat '${root}/generator-count'); printf '%s' "$((n+1))" > '${root}/generator-count'; printf 'prod server generated\\ndev server generated\\n'`,
      executionMode: 'bash',
    });
    const unopened = owner._pasteSets.create('Unopened', {
      kind: 'generated',
      command: `touch '${root}/must-not-run'; printf 'prod server hidden'`,
      executionMode: 'bash',
    });
    await owner._pasteSets.flush();
    owner._renderPasteSets();
    const apps = GLib.get_user_data_dir() + '/applications';
    GLib.mkdir_with_parents(apps, 0o700);
    GLib.file_set_contents(
      apps + '/org.pasteboard.GeneratedTabTest.desktop',
      `[Desktop Entry]\nType=Application\nName=Search test\nExec=gjs -m ${extension.path}/tests/generated-tabs-target.mjs\nStartupWMClass=org.pasteboard.GeneratedTabTest\n`,
    );
    const launcher = new Gio.SubprocessLauncher({
      flags: Gio.SubprocessFlags.NONE,
    });
    launcher.setenv(
      'WAYLAND_DISPLAY',
      GLib.getenv('PASTE_BOARD_TEST_DISPLAY'),
      true,
    );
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
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      'prod server history',
    );
    await delay(200);
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      'original clipboard',
    );
    await delay(200);
    owner.menu.open();
    await delay(200);
    for (const pinned of [false, true]) {
      owner.settings.set_boolean('keep-menu-open', pinned);
      await query('');
      rows()[0].grab_key_focus();
      await key(Clutter.KEY_s);
      assert(
        owner.menu.isOpen &&
          owner.searchEntry.get_text() === 's' &&
          owner._isSearchActor(global.stage.get_key_focus()),
        'Typing lost its first character or closed the panel',
      );
      await key(Clutter.KEY_e);
      assert(
        owner.searchEntry.get_text() === 'se',
        'Typing duplicated a character',
      );
      await query('');
      rows()[0].grab_key_focus();
      await key(Clutter.KEY_2);
      assert(
        owner.searchEntry.get_text() === '2',
        'Unmodified digit did not start search',
      );
      await query('');
      rows()[0].grab_key_focus();
      keyboard.notify_keyval(
        GLib.get_monotonic_time(),
        Clutter.KEY_Shift_L,
        Clutter.KeyState.PRESSED,
      );
      await key(Clutter.KEY_A);
      keyboard.notify_keyval(
        GLib.get_monotonic_time(),
        Clutter.KEY_Shift_L,
        Clutter.KeyState.RELEASED,
      );
      assert(
        owner.searchEntry.get_text() === 'A',
        'Shift-letter did not start uppercase search',
      );
      await query('');
      rows()[0].grab_key_focus();
      owner.settings.set_boolean('path-completion', false);
      await key(Clutter.KEY_slash);
      assert(
        owner.searchEntry.get_text() === '' &&
          owner._isSearchActor(global.stage.get_key_focus()),
        'Slash stopped being a focus-only shortcut',
      );
    }
    assert(
      read(root + '/generated-pasted') === '',
      'Typing search text leaked into the target application',
    );
    owner.settings.set_boolean('keep-menu-open', true);
    owner._pasteAfterAction = 'none';
    await query('server prod');
    assert(
      rows().length === 3,
      'Global search did not combine history and manual sets',
    );
    assert(
      read(root + '/generator-count') === '0' &&
        read(root + '/command-count') === '0' &&
        !GLib.file_test(root + '/must-not-run', GLib.FileTest.EXISTS),
      'Searching executed a command',
    );
    const notices = () =>
      owner._searchResultsSection
        ._getMenuItems()
        .filter((row) => row.label && !row.entry)
        .map((row) => row.label.text);
    assert(
      notices().some((text) => text.includes('Hosts')) &&
        notices().some((text) => text.includes('Unopened')),
      'Missing generated sources are not explained',
    );
    await query('');
    owner._switchPasteTab(generated);
    await wait(() => owner._generatedTabs.record?.state === 'ready');
    owner._switchPasteTab('history');
    await query('PrOd   SeRvEr');
    assert(rows().length === 4, 'Cached generated results were not included');
    assert(
      rows()
        .map((row) => row.shortcutLabel.text)
        .join(',') === '1,2,3,4',
      'Group headings consumed candidate numbers',
    );
    assert(
      rows()
        .map((row) =>
          row.entry.pasteSetItem ? row.entry.sourceSetId : 'history',
        )
        .join(',') === ['history', manual, commands, generated].join(','),
      'Search groups have wrong order',
    );
    assert(
      rows().every(
        (row) =>
          row.searchGroupName &&
          row.accessible_name.includes(row.searchGroupName),
      ),
      'Search result accessible names omit their source tabs',
    );
    assert(
      read(root + '/generator-count') === '1' &&
        read(root + '/command-count') === '0',
      'Query changes reran a command',
    );
    const ctrlF = async () => {
      keyboard.notify_keyval(
        GLib.get_monotonic_time(),
        Clutter.KEY_Control_L,
        Clutter.KeyState.PRESSED,
      );
      await key(Clutter.KEY_f);
      keyboard.notify_keyval(
        GLib.get_monotonic_time(),
        Clutter.KEY_Control_L,
        Clutter.KeyState.RELEASED,
      );
      await delay(100);
    };
    owner.settings.set_boolean('keep-menu-open', false);
    rows()
      .find((row) => row.entry.sourceSetId === manual)
      .grab_key_focus();
    await ctrlF();
    assert(
      owner.menu.isOpen && owner._isSearchActor(global.stage.get_key_focus()),
      'Ctrl+F did not focus search in an unpinned panel',
    );
    assert(
      owner.searchEntry.get_text() === 'PrOd   SeRvEr',
      'Ctrl+F changed the query',
    );
    await query('prod server');
    await ctrlF();
    assert(
      global.stage.get_key_focus() ===
        rows().find((row) => row.entry.sourceSetId === manual),
      'Ctrl+F did not restore a rebuilt result',
    );
    await ctrlF();
    await query('history');
    await ctrlF();
    assert(
      global.stage.get_key_focus() === rows()[0],
      'Ctrl+F did not fall back to the first result',
    );
    await ctrlF();
    await query('no results xyz');
    await ctrlF();
    assert(
      owner._isSearchActor(global.stage.get_key_focus()),
      'Ctrl+F left search without candidates',
    );
    assert(owner._allTabsCheck.checked, 'Ctrl+F changed the search scope');
    owner.settings.set_boolean('keep-menu-open', true);
    owner._pasteAfterAction = 'none';
    await query('server missing');
    assert(rows().length === 0, 'AND query accepted a partial match');
    await query('server prod');
    // The previous owner offers text but returns no bytes.
    owner.settings.set_boolean('allow-text-only-fallback', true);
    St.Clipboard.get_default().set_content(
      St.ClipboardType.CLIPBOARD,
      'text/plain;charset=utf-8',
      new GLib.Bytes(new Uint8Array()),
    );
    await delay(100);
    const manualRow = rows().find((row) => row.entry.sourceSetId === manual);
    manualRow.grab_key_focus();
    await key(Clutter.KEY_Return);
    await wait(() => !owner._quickPasteBusy);
    await delay(150);
    assert(
      read(root + '/generated-pasted') === 'server manual',
      'Enter did not paste manual search result',
    );
    assert(
      (await clipboard()) === 'server manual',
      'Unreadable previous text displaced the selected item after paste',
    );
    assert(
      owner._copyFeedback._copyBubble?.text === 'Fallback paste',
      'Missing bubble after fallback paste',
    );
    owner.settings.set_boolean('allow-text-only-fallback', false);
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      'original clipboard',
    );
    await delay(100);
    owner.settings.set_int('quick-paste-modifiers', 8);
    owner.searchEntry.clutter_text.grab_key_focus();
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_Super_L,
      Clutter.KeyState.PRESSED,
    );
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_4,
      Clutter.KeyState.PRESSED,
    );
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_4,
      Clutter.KeyState.RELEASED,
    );
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_Super_L,
      Clutter.KeyState.RELEASED,
    );
    await delay(300);
    await wait(() => !owner._quickPasteBusy);
    assert(
      read(root + '/generated-pasted') === 'server manualprod server generated',
      'Numeric shortcut did not paste global generated result',
    );
    assert(
      global.stage.get_key_focus() === owner.searchEntry.clutter_text,
      'Pinned numeric paste did not return to the search input',
    );
    const commandRow = rows().find((row) => row.entry.sourceSetId === commands);
    commandRow.emit('activate', null);
    await wait(() => !owner._quickPasteBusy);
    await delay(150);
    assert(
      read(root + '/command-count') === '1' &&
        read(root + '/generated-pasted').endsWith('command chosen'),
      'Explicit command result selection failed',
    );
    assert(
      (await clipboard()) === 'original clipboard',
      'Pinned search paste changed clipboard',
    );
    assert(
      read(root + '/generator-count') === '1' &&
        !GLib.file_test(root + '/must-not-run', GLib.FileTest.EXISTS),
      'Search paste reran a generator',
    );
    owner._allTabsCheck.grab_key_focus();
    await key(Clutter.KEY_space);
    assert(
      !owner._allTabsCheck.checked &&
        rows().length === 1 &&
        !rows()[0].entry.pasteSetItem,
      'Current-tab search did not restrict history',
    );
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      'unrelated newest copy',
    );
    await delay(200);
    assert(
      rows().length === 1 && rows()[0].entry.text === 'prod server history',
      'New clipboard copy bypassed the current-tab search filter',
    );
    owner._allTabsCheck.grab_key_focus();
    await key(Clutter.KEY_space);
    assert(
      owner._allTabsCheck.checked && rows().length === 4,
      'All-tabs toggle did not restore results',
    );
    owner._switchPasteTab(manual);
    await wait(() => !owner._initialFocusCallbackId);
    owner._allTabsCheck.grab_key_focus();
    await key(Clutter.KEY_space);
    await query('server prod');
    assert(
      rows().length === 1 && rows()[0].entry.name === 'prod',
      'Current-tab AND search did not match across name and text',
    );
    owner._allTabsCheck.grab_key_focus();
    await key(Clutter.KEY_space);
    await query(' \t　');
    assert(
      !owner._isCrossTabSearch() && rows().length === 2,
      'Whitespace query did not show current tab normally',
    );
    owner._switchPasteTab('history');
    await query('server prod');
    if (GLib.getenv('EDITOR_TEST_CAPTURE')) {
      const stream = Gio.File.new_for_path(
        root + '/all-tab-search.png',
      ).replace(null, false, Gio.FileCreateFlags.NONE, null);
      const shot = new Shell.Screenshot();
      await new Promise((resolve, reject) =>
        shot.screenshot_area(0, 0, 1280, 800, stream, (o, r) => {
          try {
            o.screenshot_area_finish(r);
            resolve();
          } catch (error) {
            reject(error);
          }
        }),
      );
      stream.close(null);
    }
    const many = owner._pasteSets.create('Many');
    for (let i = 0; i < 65; i++)
      owner._pasteSets.put(many, {
        name: `Item ${i}`,
        text: `pagination match ${i}`,
      });
    await owner._pasteSets.flush();
    await query('pagination match');
    assert(
      rows().length === 50 && owner._crossSearchHasMore,
      'Global search did not bound the first page',
    );
    await delay(100);
    const adjustment = owner._searchResultsScroll.vadjustment;
    adjustment.value = adjustment.upper - adjustment.page_size;
    await wait(() => rows().length === 65);
    assert(
      rows()[0].entry.text === 'pagination match 0' &&
        !owner._crossSearchHasMore,
      'Scrolling did not append global results',
    );
    assert(
      rows()[0].shortcutLabel.text === '1' &&
        rows()[9].shortcutLabel.text === '',
      'Scrolling changed shortcut numbering',
    );
    owner.searchEntry.grab_key_focus();
    owner._focusNextMenuControl(false);
    assert(
      global.stage.get_key_focus() === owner._allTabsCheck,
      'Tab order skipped search scope checkbox',
    );
    owner.settings.set_boolean('private-mode', true);
    await delay(100);
    assert(
      rows().length === 0 &&
        owner._searchResultsSection._getMenuItems().length === 0,
      'Private mode retained global results',
    );
    owner.settings.set_boolean('private-mode', false);
    await delay(150);
    assert(
      rows().length === 65 && read(root + '/generator-count') === '1',
      'Leaving private mode executed a generator or lost search',
    );
    await query('server prod');
    assert(
      rows().length === 3,
      'Private transition did not discard generated cache',
    );
    owner.settings.set_boolean('keep-menu-open', false);
    const historyRow = rows().find((row) => !row.entry.pasteSetItem);
    historyRow.emit('activate', null);
    await wait(() => !owner._quickPasteBusy);
    await delay(150);
    assert(
      !owner.menu.isOpen &&
        (await clipboard()) === 'prod server history' &&
        owner.entries.last().text === 'prod server history',
      'Unpinned history search selection did not commit clipboard',
    );
    assert(
      owner._generatedTabs.records.size === 0 &&
        owner._searchResultsSection._getMenuItems().length === 0,
      'Panel close retained search or generated results',
    );
    owner.menu.open();
    await delay(150);
    assert(
      owner._activePasteTab === 'history' && !owner.searchEntry.get_text(),
      'Reopening did not restore ordinary history',
    );
    assert(
      owner.settings.get_boolean('search-all-tabs') &&
        owner._allTabsCheck.checked,
      'Scope setting was not retained',
    );
    owner._pasteSets.configure(unopened, 'Auto search', {
      kind: 'generated',
      executionMode: 'bash',
      runOnSearch: true,
      command: `n=$(cat '${root}/generator-count'); printf '%s' "$((n+1))" > '${root}/generator-count'; printf 'auto search candidate'`,
    });
    await query('auto search');
    await wait(() =>
      rows().some((row) => row.entry.text === 'auto search candidate'),
    );
    assert(
      read(root + '/generator-count') === '2',
      'Opted-in tab was not executed on search',
    );
    await query('auto search candidate');
    assert(
      read(root + '/generator-count') === '2',
      'Typing reran the search command',
    );
    await query('');
    await query('auto search');
    await wait(() => read(root + '/generator-count') === '3');
    await query('');
    owner.settings.set_boolean('pause-command-previews', true);
    await query('auto search');
    await delay(150);
    assert(
      read(root + '/generator-count') === '3',
      'Pause did not suppress search commands',
    );
    await query('');
    owner.settings.set_boolean('pause-command-previews', false);
    owner.settings.set_boolean('search-all-tabs', false);
    await query('auto search');
    await delay(150);
    assert(
      read(root + '/generator-count') === '3',
      'Current-tab search ran commands',
    );
    await query('');
    owner.settings.set_boolean('search-all-tabs', true);
    const delayed = owner._pasteSets.create('Delayed audit regression', {
      kind: 'generated',
      executionMode: 'bash',
      runOnSearch: true,
      command: "sleep .5; printf 'server audit candidate'",
    });
    const tab = () =>
      owner._pasteSets.data.sets.find((set) => set.id === delayed);
    const record = () => owner._generatedTabs.get(tab());
    await query('server');
    await wait(() => record()?.state === 'pending');
    assert(
      notices().some((text) =>
        text.includes(_('Generating candidates: %s').replace('%s', tab().name)),
      ),
      'Running generation is not explained',
    );
    const before = rows().find((row) => row.entry.sourceSetId === manual);
    before.grab_key_focus();
    await wait(() => record()?.state === 'ready');
    const restored = rows().find((row) => row.entry.sourceSetId === manual);
    assert(
      restored === before && global.stage.get_key_focus() === restored,
      'Generated results lost the focused candidate',
    );
    await key(Clutter.KEY_Down);
    assert(
      rows().includes(global.stage.get_key_focus()),
      'Navigation failed after generated results arrived',
    );
    await query('');
    await query('server');
    const pasteCandidate = rows().find(
      (row) => row.entry.sourceSetId === manual,
    );
    owner._quickPasteFocusedCandidate = pasteCandidate;
    owner.searchEntry.clutter_text.grab_key_focus();
    owner._quickPasteBusy = true;
    await wait(() => record()?.state === 'ready');
    assert(
      owner._pendingGeneratedRender &&
        !rows().some((row) => row.entry.text === 'server audit candidate'),
      'Generation did not defer while pasting',
    );
    owner._endQuickPasteTracking();
    assert(
      rows().some((row) => row.entry.text === 'server audit candidate') &&
        !owner._pendingGeneratedRender,
      'Paste completion did not flush generated results',
    );
    assert(
      owner._quickPasteFocusedCandidate === pasteCandidate &&
        owner._quickPasteFocusedCandidate ===
          rows().find((row) => row.entry.sourceSetId === manual),
      'Deferred update lost the paste return candidate',
    );
    assert(
      owner._isSearchActor(global.stage.get_key_focus()),
      'Deferred update stole search focus',
    );
    owner._quickPasteFocusedCandidate = undefined;
    await query('');
    owner._pasteSets.configure(delayed, tab().name, {
      kind: 'generated',
      executionMode: 'bash',
      runOnSearch: true,
      command: "printf 'audit failure reason' >&2; exit 1",
    });
    await query('audit');
    await wait(() => record()?.state === 'error');
    assert(
      notices().some(
        (text) =>
          text.includes(tab().name) &&
          text.includes(_('The command did not exit successfully.')),
      ),
      'Failed generation did not expose its reason',
    );
    await query('');
    await query('audit');
    owner._quickPasteBusy = true;
    await wait(() => record()?.state === 'error');
    owner.menu.close();
    owner._endQuickPasteTracking();
    assert(
      !owner._pendingGeneratedRender && owner._generatedTabs.records.size === 0,
      'Closing the panel replayed a deferred generation',
    );
    owner.menu.open();
    await query('');
    owner.settings.set_boolean('search-all-tabs', true);
    for (const set of [...owner._pasteSets.data.sets])
      if (set.kind === 'generated')
        owner._pasteSets.configure(set.id, set.name, {
          kind: 'generated',
          command: set.command,
          executionMode: set.executionMode,
          runOnSearch: false,
        });
    const previewSet = owner._pasteSets.create('Delayed preview regression');
    owner._pasteSets.put(previewSet, {
      kind: 'command',
      name: 'delayed',
      command:
        'sleep .6; printf dW5pcXVlIGF1ZGl0IHByZXZpZXcgcmVzdWx0 | base64 -d',
      executionMode: 'bash',
      trimTrailingNewlines: true,
      previewOnOpen: true,
    });
    owner._renderPasteSets();
    owner._switchPasteTab(previewSet);
    await wait(() => !owner._initialFocusCallbackId);
    await query('unique audit preview result');
    const item = owner._pasteSets.data.sets.find((set) => set.id === previewSet)
      .items[0];
    owner._quickPasteBusy = true;
    await wait(() => owner._commandPreviews.get(item)?.state === 'ready');
    assert(
      !rows().some((row) => row.entry.id === item.id),
      'Preview updated during paste',
    );
    owner._endQuickPasteTracking();
    assert(
      rows().some((row) => row.entry.id === item.id) &&
        !owner._pendingGeneratedRender,
      'Completed preview was not rendered after paste',
    );
    await query('');
    rows()[0]?.grab_key_focus();
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_Control_L,
      Clutter.KeyState.PRESSED,
    );
    await key(Clutter.KEY_w);
    await key(Clutter.KEY_F4);
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_Control_L,
      Clutter.KeyState.RELEASED,
    );
    assert(owner.menu.isOpen, 'Unassigned control keys closed the panel');
    owner.searchEntry.clutter_text.grab_key_focus();
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_Control_L,
      Clutter.KeyState.PRESSED,
    );
    await key(Clutter.KEY_w);
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_Control_L,
      Clutter.KeyState.RELEASED,
    );
    assert(owner.menu.isOpen, 'Search editing key closed the panel');
    owner.searchEntry.clutter_text.set_preedit_string('あ', null, 1);
    assert(
      owner.searchEntry.clutter_text.has_preedit(),
      'Preedit simulation was not active',
    );
    await key(Clutter.KEY_Escape);
    assert(owner.menu.isOpen, 'Escape closed the panel during preedit');
    owner.searchEntry.clutter_text.set_preedit_string('', null, 0);
    await key(Clutter.KEY_Escape);
    assert(!owner.menu.isOpen, 'Escape did not close the panel from search');
    // Exercise path keys through the panel and paste into the real GTK target.
    owner.settings.set_boolean('path-completion', true);
    owner.settings.set_boolean('keep-menu-open', true);
    const directory = root + '/path-fixture';
    GLib.mkdir_with_parents(directory + '/folder one', 0o700);
    GLib.file_set_contents(directory + '/folder one/日本 file.txt', '');
    GLib.file_set_contents(directory + '/folding.txt', '');
    owner.menu.open();
    await delay(100);
    await key(Clutter.KEY_slash);
    await key(Clutter.KEY_Tab);
    const explorer = owner._pathExplorer;
    assert(
      explorer.actor.visible && owner.searchEntry.get_text() === '/',
      'Root path shortcut did not enter exploration',
    );
    await key(Clutter.KEY_Escape);
    await query('/ho');
    await key(Clutter.KEY_Tab);
    await wait(() => owner.searchEntry.get_text() === '/home/');
    await key(Clutter.KEY_Escape);
    await query(directory + '/fo');
    await key(Clutter.KEY_Tab);
    await wait(() => explorer.matches.length === 2);
    for (const row of explorer.rows) {
      const text = row.get_child().clutter_text;
      const [rowX] = row.get_transformed_position();
      const [labelX] = text.get_transformed_position();
      assert(
        labelX - rowX < row.width / 4 &&
          text.position_to_coords(0)[1] < row.width / 4,
        'Path text is centered',
      );
    }
    assert(
      owner.searchEntry.get_text() === directory + '/fold',
      'Ambiguous prefix was not completed',
    );
    await key(Clutter.KEY_Down);
    const selectedPathRow = global.stage.get_key_focus();
    assert(explorer.rows.includes(selectedPathRow), 'Expected a focused path');
    St.Clipboard.get_default().set_text(
      St.ClipboardType.CLIPBOARD,
      'copy during path exploration',
    );
    await wait(
      () => owner.entries.last()?.text === 'copy during path exploration',
    );
    assert(
      global.stage.get_key_focus() === selectedPathRow,
      'Clipboard update lost the selected path',
    );
    await key(Clutter.KEY_Return);
    await wait(() =>
      read(root + '/generated-pasted').endsWith(directory + '/folder one/'),
    );
    await wait(() => !owner._quickPasteBusy);
    await key(Clutter.KEY_Down);
    await key(Clutter.KEY_Tab);
    await wait(
      () =>
        explorer.matches.length === 1 &&
        explorer.matches[0].name === '日本 file.txt',
    );
    await key(Clutter.KEY_Down);
    await key(Clutter.KEY_Return);
    await wait(() =>
      read(root + '/generated-pasted').endsWith(
        directory + '/folder one/日本 file.txt',
      ),
    );
    await wait(() => !owner._quickPasteBusy);
    await key(Clutter.KEY_Escape);
    assert(
      owner.menu.isOpen &&
        !explorer.actor.visible &&
        owner.searchEntry.get_text() === directory + '/fo',
      'Escape did not restore the original search',
    );
    await query('');
    rows()[0].grab_key_focus();
    GLib.mkdir_with_parents(GLib.get_home_dir() + '/path test', 0o700);
    const sources = new Gio.Settings({
      schema_id: 'org.gnome.desktop.input-sources',
    });
    sources.set_value('sources', new GLib.Variant('a(ss)', [['xkb', 'jp']]));
    await delay(300);
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_Shift_L,
      Clutter.KeyState.PRESSED,
    );
    // JIS Shift+^ (AE12) on the virtual Wayland keyboard.
    for (const state of [Clutter.KeyState.PRESSED, Clutter.KeyState.RELEASED])
      keyboard.notify_key(GLib.get_monotonic_time(), 13, state);
    keyboard.notify_keyval(
      GLib.get_monotonic_time(),
      Clutter.KEY_Shift_L,
      Clutter.KeyState.RELEASED,
    );
    await delay(150);
    assert(
      owner._isSearchActor(global.stage.get_key_focus()) &&
        owner.searchEntry.get_text() === '~',
      'Physical JIS tilde did not start text input',
    );

    await key(Clutter.KEY_Tab);
    await wait(() =>
      explorer.matches.some((file) => file.name === 'path test'),
    );
    assert(
      explorer.actor.visible && owner.searchEntry.get_text() === '~/',
      'Home shortcut did not enter exploration',
    );
    const edgeFolder = directory + '/edge/';
    GLib.mkdir_with_parents(edgeFolder, 0o700);
    const spacedPath = edgeFolder + 'ends with space ';
    GLib.file_set_contents(spacedPath, '');
    Gio.Subprocess.new(
      ['bash', '-c', `touch -- "$1"bad$'\\xff'`, 'test', edgeFolder],
      Gio.SubprocessFlags.NONE,
    ).wait_check(null);
    owner.searchEntry.set_text(edgeFolder);
    owner.searchEntry.set_text(edgeFolder + 'end');
    explorer.handleKey({ get_key_symbol: () => Clutter.KEY_Tab }, true);
    await wait(() => owner.searchEntry.get_text() === spacedPath);
    assert(explorer.matches.length === 1, 'Valid sibling missing');
    owner.settings.set_boolean('strip-text', true);
    owner.settings.set_boolean('paste-on-selection', false);
    await delay(100);
    await key(Clutter.KEY_Return);
    assert(
      (await clipboard()) === spacedPath &&
        owner.entries.last().text === spacedPath,
      'Copy-only path lost trailing whitespace',
    );
    await query('~/folder-that-does-not-exist/');
    await wait(
      () =>
        explorer.list.get_first_child()?.text &&
        !explorer.cancel &&
        !explorer.files &&
        !explorer.matches.length,
    );
    const recoveredFolder = GLib.get_home_dir() + '/folder-that-does-not-exist';
    GLib.mkdir_with_parents(recoveredFolder, 0o700);
    GLib.file_set_contents(recoveredFolder + '/document', '');
    await query('~/folder-that-does-not-exist/doc');
    await key(Clutter.KEY_Tab);
    await wait(
      () =>
        owner.searchEntry.get_text() ===
        '~/folder-that-does-not-exist/document',
    );
    owner.settings.set_boolean('path-completion', false);
    await key(Clutter.KEY_Tab);
    assert(!explorer.actor.visible, 'Disabled path completion captured Tab');
    owner.menu.close();
  }
}
