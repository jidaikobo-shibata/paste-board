// Run the actual state-changing methods with simulated Shell actors and callbacks.
// These tests do not verify native Wayland grabs or application clipboard reads.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'extension.js'), 'utf8');
const searchHelpers = vm.runInNewContext(
  `(function(){${fs.readFileSync(path.join(root, 'search.js'), 'utf8').replace(/^export /gm, '')}; return { searchTerms, matchesSearch };})()`,
);

function method(name) {
  const start = source.indexOf(`  ${name}(`);
  assert.notEqual(start, -1, name);
  const rest = source.slice(start);
  const end = rest.slice(1).search(/\n  [a-zA-Z_]\w*\(/) + 1;
  assert.ok(end > 0, name);
  return rest.slice(0, end);
}
function instance(names, globals = {}) {
  const context = vm.createContext({
    _: (value) => value,
    PRIVATE_MODE: false,
    isPlainTextTarget: (type) =>
      ['text/plain', 'text/plain;charset=utf-8'].includes(type),
    ...searchHelpers,
    MAX_TEXT_BYTES: 16 * 1024 * 1024,
    MAX_LOG_BYTES: 256 * 1024 * 1024,
    textFitsLimit: (text, limit = 16 * 1024 * 1024) =>
      typeof text === 'string' && text.length <= limit,
    console: { log() {} },
    ...globals,
  });
  if (names.includes('_quickPaste') || names.includes('_pasteSecret'))
    names = [...names, '_schedulePasteCompletion'];
  const Class = vm.runInContext(
    `(class {${names.map(method).join('\n')}})`,
    context,
  );
  const owner = new Class();
  if (!owner._readClipboard)
    owner._readClipboard = (type, callback) =>
      context.Clipboard.get_text(type, callback);
  if (!owner._capturePasteShortcut)
    owner._capturePasteShortcut = () => ({
      keyval: 118,
      modifiers: 1,
      custom: false,
    });
  return [owner, context];
}
function callback(begin, end, args, context) {
  const start = source.indexOf(begin) + begin.length;
  assert.ok(start >= begin.length);
  const finish = source.indexOf(end, start);
  assert.ok(finish > start);
  return vm.runInContext(
    `(${
      begin.includes('async ') ? 'async ' : ''
    }function(${args}) {${source.slice(start, finish)}})`,
    context,
  );
}
const noop = () => {};

function clipboardGlobals(writes) {
  return {
    DS: { TYPE_TEXT: 1 },
    HISTORY_BATCH_SIZE: 50,
    PRIVATE_MODE: false,
    PASTE_ON_SELECTION: true,
    St: { ClipboardType: { CLIPBOARD: 1, PRIMARY: 2 } },
    Clipboard: { set_text: (type, text) => writes.push([type, text]) },
  };
}

test('initial display and private-mode transitions preserve the clipboard', () => {
  const writes = [];
  const [owner, context] = instance(
    [
      '_updatePrivateModeState',
      '_clearCurrentClipboardEntry',
      '_setCurrentClipboardEntry',
      '_setClipboardText',
    ],
    clipboardGlobals(writes),
  );
  Object.assign(owner, {
    scrollViewMenuSection: { actor: {} },
    icon: { remove_style_class_name: noop, add_style_class_name: noop },
    _applyPasteSetVisibility: noop,
    _updateButtonText: noop,
    _queryClipboard: () => assert.fail('Privacy transition read the clipboard'),
    _cancelPasteCommand: noop,
  });
  owner._updatePrivateModeState();
  owner._currentClipboardEntry = { type: 1, text: 'old history' };
  context.PRIVATE_MODE = true;
  owner._updatePrivateModeState();
  context.PRIVATE_MODE = false;
  owner._updatePrivateModeState();
  assert.deepEqual(writes, []);
  assert.equal(owner._currentClipboardEntry, undefined);
  assert.equal(owner._clipboardQueryEpoch, 3);
});

test('restoring and deleting current history preserve the PRIMARY selection', () => {
  const writes = [];
  const [owner] = instance(
    [
      '_setCurrentClipboardEntry',
      '_clearCurrentClipboardEntry',
      '_setClipboardText',
    ],
    clipboardGlobals(writes),
  );
  owner._updateButtonText = noop;
  owner._setCurrentClipboardEntry({ type: 1, text: 'saved' }, true);
  owner._clearCurrentClipboardEntry(true);
  assert.deepEqual(writes, [
    [1, 'saved'],
    [1, ''],
  ]);
});

test('hiding the top bar suppresses the arrow and restores the button style on exit', () => {
  const [owner, context] = instance(['_updateTopbarLayout'], {
    TOPBAR_DISPLAY_MODE: 3,
    DISABLE_DOWN_ARROW: false,
  });
  Object.assign(owner, {
    icon: {},
    _buttonText: {},
    _downArrow: {},
    style_class: 'panel-button',
  });
  owner._updateTopbarLayout();
  owner._updateTopbarLayout();
  assert.equal(owner._downArrow.visible, false);
  context.TOPBAR_DISPLAY_MODE = 0;
  owner._updateTopbarLayout();
  assert.equal(owner._downArrow.visible, true);
  assert.equal(owner.style_class, 'panel-button');
});

test('rebuilding visible history does not write the selected item to clipboard', () => {
  const writes = [];
  const [owner] = instance(
    ['_ensureHistoryRows', '_setCurrentClipboardEntry', '_setClipboardText'],
    clipboardGlobals(writes),
  );
  const entry = { type: 1, text: 'selected' };
  Object.assign(owner, {
    activeHistoryMenuItems: 0,
    historySection: { _getMenuItems: () => [] },
    entries: { last: () => entry },
    _currentClipboardEntry: entry,
    _updateButtonText: noop,
    _updateCandidateNumbers: noop,
    _addEntry(item, select, update) {
      this.activeHistoryMenuItems++;
      if (select) this._setCurrentClipboardEntry(item, update);
    },
  });
  owner._ensureHistoryRows();
  assert.equal(owner.activeHistoryMenuItems, 1);
  assert.deepEqual(writes, []);
});

test('history-loading callback ignores an indicator disabled before completion', async () => {
  const context = vm.createContext({});
  const loaded = callback(
    '      async (entries, archivedEntries, nextId, nextDiskId) => {',
    '\n      },\n    );',
    'entries, archivedEntries, nextId, nextDiskId',
    context,
  );
  const owner = new Proxy(
    { _destroyed: true },
    {
      get(target, key) {
        assert.equal(key, '_destroyed');
        return target[key];
      },
      set() {
        assert.fail('disabled indicator was changed');
      },
    },
  );
  await loaded.call(owner, {}, {}, 1, 1);
});

test('recycling rows clears old ownership without erasing a newly assigned row', () => {
  const [owner] = instance(['_rewriteMenuItem']);
  Object.assign(owner, { _setEntryLabel: noop });
  const a = { id: 1 },
    b = { id: 2 },
    c = { id: 3 };
  const first = { entry: a },
    second = { entry: b };
  a.menuItem = first;
  b.menuItem = second;
  owner._rewriteMenuItem(first, b);
  assert.equal(a.menuItem, undefined);
  owner._rewriteMenuItem(second, c);
  assert.equal(b.menuItem, first);
  assert.equal(c.menuItem, second);
  assert.equal(first.entry, b);
});

function grabFixture() {
  const timers = [];
  let focus;
  const globals = {
    GLib: {
      PRIORITY_DEFAULT: 0,
      SOURCE_REMOVE: false,
      get_monotonic_time: () => 0,
      timeout_add: (_, delay, fn) => {
        timers.push(fn);
        return timers.length;
      },
      Source: { remove: noop },
    },
    global: {
      stage: {
        get_key_focus: () => focus,
        set_key_focus: (actor) => {
          focus = actor;
        },
      },
    },
    Clutter: { KeyState: { PRESSED: 1, RELEASED: 0 } },
    VirtualKeyboard: () => ({ notify_key: noop }),
  };
  const [owner, context] = instance(
    [
      '_emitPasteGrabState',
      '_isSearchActor',
      '_suspendQuickPasteInput',
      '_resumeQuickPasteInput',
      '_sendPostPasteAction',
      '_sendKeyCodes',
      '_endQuickPasteTracking',
    ],
    globals,
  );
  const listener = callback(
    '  _onPanelOpenChanged(open) {',
    '\n  }',
    'self, open',
    context,
  );
  const row = {};
  Object.assign(owner, {
    extension: { uuid: 'test' },
    _activePasteTab: 'set',
    _pasteSets: {},
    searchEntry: {
      text: 'needle',
      set_text(value) {
        this.text = value;
      },
    },
    menu: {
      isOpen: true,
      emit: (name, open) => listener.call(owner, owner.menu, open),
    },
    _focusedHistoryCandidate: (actor) =>
      !actor || actor === row ? row : undefined,
    _visiblePasteCandidates: () => [row],
    _switchPasteTab: (id) => {
      owner._activePasteTab = id;
    },
    _updateCandidateNumbers: noop,
    _setMenuWidth: noop,
  });
  return {
    owner,
    timers,
    focus: () => focus,
    setFocus: (actor) => {
      focus = actor;
    },
  };
}

test('temporary release and regrab preserve active tab, filter and focused row', () => {
  const { owner, focus } = grabFixture();
  owner._suspendQuickPasteInput();
  owner._resumeQuickPasteInput();
  assert.equal(owner._activePasteTab, 'set');
  assert.equal(owner.searchEntry.text, 'needle');
  assert.equal(focus(), owner._visiblePasteCandidates()[0]);
});

test('temporary release and regrab restore the search input', () => {
  const { owner, focus, setFocus } = grabFixture();
  const searchText = { get_parent: () => owner.searchEntry };
  setFocus(searchText);
  owner._suspendQuickPasteInput();
  owner._resumeQuickPasteInput();
  assert.equal(focus(), searchText);
  assert.equal(owner.searchEntry.text, 'needle');
});

test('post-paste Tab and Enter retain custom tab after busy becomes false', () => {
  for (const action of ['tab', 'enter']) {
    const { owner, timers } = grabFixture();
    owner._sendPostPasteAction(action);
    while (timers.length) timers.shift()();
    assert.equal(owner._quickPasteBusy, false);
    assert.equal(owner._activePasteTab, 'set');
    assert.equal(owner.searchEntry.text, 'needle');
  }
});

test('post-paste cleanup restores focus when deferred rendering throws', () => {
  const { owner, timers, focus } = grabFixture();
  owner._pendingGeneratedRender = true;
  owner._onGeneratedTabsChanged = () => {
    throw Error('redraw failed');
  };
  const notices = [];
  owner._showNotification = (...args) => notices.push(args);
  owner._sendPostPasteAction('tab');
  timers.shift()();
  assert.equal(owner._quickPasteBusy, false);
  assert.equal(focus(), owner._visiblePasteCandidates()[0]);
  assert.deepEqual(notices, [['Could not paste', 'redraw failed']]);
});

test('a real reopen selects history and clears search', () => {
  const { owner, timers } = grabFixture();
  owner.menu.emit('open-state-changed', true);
  while (timers.length) timers.shift()();
  assert.equal(owner._activePasteTab, 'history');
  assert.equal(owner.searchEntry.text, '');
});

test('grab-transition flag is cleared even when a Shell handler throws', () => {
  const { owner } = grabFixture();
  owner.menu.emit = () => {
    throw new Error('test');
  };
  assert.throws(() => owner._emitPasteGrabState(true));
  assert.equal(owner._changingPasteGrab, false);
});

test('Enter and click on history respect paste-on-selection, with or without pin', () => {
  for (const paste of [false, true])
    for (const pinned of [false, true]) {
      const calls = [];
      const [owner] = instance(
        ['_captureQuickPasteKey', '_activatePasteEntry', '_activateHistoryRow'],
        {
          PASTE_ON_SELECTION: paste,
          modifierBits: () => 0,
          GObject: { signal_stop_emission_by_name: noop },
          St: { Button: class {} },
          global: { stage: { get_key_focus: () => row } },
          Clutter: {
            EventType: { KEY_PRESS: 1, KEY_RELEASE: 2 },
            KEY_Return: 13,
            EVENT_STOP: true,
            EVENT_PROPAGATE: false,
          },
        },
      );
      const row = { entry: { text: 'chosen' } };
      Object.assign(owner, {
        menu: { isOpen: true, close: () => calls.push('close') },
        _keepMenuOpen: pinned,
        _quickPasteKeysHeld: new Set(),
        _handleCtrlSelectKeyEvent: () => false,
        _isSearchActor: () => false,
        _visiblePasteCandidates: () => [row],
        _quickPaste: () => calls.push('paste'),
        _copyPasteEntry: () => calls.push('copy'),
        _moveEntryFirst: noop,
        _flushDeferredHistoryMoves: noop,
        _deferHistoryMove: noop,
      });
      owner._captureQuickPasteKey({
        type: () => 1,
        get_key_code: () => 36,
        get_state: () => 0,
        get_key_symbol: () => 13,
      });
      const enterCalls = [...calls];
      calls.length = 0;
      owner._activateHistoryRow(row);
      assert.deepEqual(calls, enterCalls);
      assert.equal(calls.includes('paste'), paste);
      assert.equal(calls.includes('copy'), !paste);
    }
});

test('pending clipboard reads are discarded after disable, privacy transitions or newer reads', () => {
  for (const kind of ['_queryClipboard', '_queryPrimaryClipboard']) {
    for (const change of ['disable', 'privacy', 'newer']) {
      const pending = [],
        processed = [];
      const [owner] = instance([kind], {
        PRIVATE_MODE: false,
        PROCESS_PRIMARY_SELECTION: true,
        St: { ClipboardType: { CLIPBOARD: 1, PRIMARY: 2 } },
        Clipboard: { get_text: (_, fn) => pending.push(fn) },
      });
      Object.assign(owner, {
        entries: { last: () => null },
        _processClipboardContent: (text) => processed.push(text),
      });
      owner[kind]();
      if (change === 'disable') owner._destroyed = true;
      if (change === 'privacy') owner._clipboardQueryEpoch = 1;
      if (change === 'newer') {
        if (kind === '_queryClipboard') owner._clipboardGeneration = 1;
        else owner[kind]();
      }
      pending[0](null, 'stale');
      assert.deepEqual(processed, [], `${kind}: ${change}`);
    }
  }
});

test('confirmation Esc cancels and disabling destroys the dialog without deleting', () => {
  let dialog,
    removed = 0;
  class Actor {
    add_child() {}
    set_vertical() {}
  }
  class Modal {
    constructor(...args) {
      dialog = this;
      this.contentLayout = new Actor();
      this.signals = {};
      this._init(...args);
    }
    _init() {}
    connect(name, fn) {
      this.signals[name] = fn;
    }
    setButtons(buttons) {
      this.buttons = buttons;
    }
    open() {
      return true;
    }
    close() {
      this.destroy();
    }
    destroy() {
      this.signals.destroy?.();
    }
  }
  const context = vm.createContext({
    Clutter: { KEY_Escape: 65307, ActorAlign: { CENTER: 0 } },
    St: { BoxLayout: Actor, Label: Actor },
    GObject: { registerClass: (klass) => klass },
    ModalDialog: { ModalDialog: Modal },
  });
  const confirm = fs
    .readFileSync(path.join(root, 'confirmDialog.js'), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace(/export function/g, 'function');
  vm.runInContext(
    confirm + '\nglobalThis.api = {openConfirmDialog, closeConfirmDialog};',
    context,
  );
  context.api.openConfirmDialog(
    'title',
    'message',
    'detail',
    'delete',
    'cancel',
    () => removed++,
  );
  assert.equal(dialog.buttons[0].key, 65307);
  dialog.buttons[0].action();
  const first = dialog;
  context.api.openConfirmDialog(
    'title',
    'message',
    'detail',
    'delete',
    'cancel',
    () => removed++,
  );
  assert.notEqual(dialog, first);
  context.api.closeConfirmDialog();
  assert.equal(removed, 0);
});

test('paste restores custom-set and numeric selections while retaining explicit history selections', () => {
  for (const custom of [false, true])
    for (const operation of ['enter', 'click', 'digit'])
      for (const pinned of [false, true])
        for (const externalCopy of [false, true]) {
          let clipboard = 'original';
          let pasted;
          const timers = [];
          const target = {};
          const [owner] = instance(
            ['_quickPaste', '_finishQuickPaste', '_endQuickPasteTracking'],
            {
              DS: { TYPE_TEXT: 1 },
              global: { display: { focus_window: target } },
              St: { ClipboardType: { CLIPBOARD: 1 } },
              GLib: {
                PRIORITY_DEFAULT: 0,
                SOURCE_REMOVE: false,
                SOURCE_CONTINUE: true,
                timeout_add: (_, delay, fn) => {
                  timers.push(fn);
                  return timers.length;
                },
              },
              Clipboard: {
                get_text: (_, fn) => fn(null, clipboard),
                set_text: (_, value) => {
                  clipboard = value;
                },
              },
            },
          );
          Object.assign(owner, {
            menu: { isOpen: true },
            _keepMenuOpen: pinned,
            _pasteAfterAction: 'none',
            _quickPasteKeysAreHeld: () => false,
            _suspendQuickPasteInput: noop,
            _resumeQuickPasteInput: noop,
            _deferHistoryMove: noop,
            _flushDeferredHistoryMoves: noop,
            _moveEntryFirst: noop,
            _setCurrentClipboardEntry: noop,
            _sendPostPasteAction: noop,
            _sendQuickPasteKeys(close) {
              pasted = clipboard;
              if (close) this.menu.isOpen = false;
            },
          });
          const text = '\nbody\n\n';
          owner._quickPaste(
            { type: 1, text, pasteSetItem: custom },
            {
              closeAfterPaste: !pinned,
              commitSelection: operation !== 'digit',
            },
          );
          timers.shift()();
          if (externalCopy) {
            clipboard = 'new copy';
            owner._quickPasteState.changed = true;
          }
          while (timers.length) timers.shift()();
          assert.equal(pasted, text);
          assert.equal(
            clipboard,
            externalCopy
              ? 'new copy'
              : !custom && !pinned && operation !== 'digit'
                ? text
                : 'original',
            JSON.stringify({ custom, operation, pinned, externalCopy }),
          );
        }
});

test('a failed fallback bubble leaves the selected paste and cleanup intact', () => {
  const timers = [],
    writes = [],
    sent = [],
    errors = [];
  const [owner] = instance(
    ['_quickPaste', '_finishQuickPaste', '_endQuickPasteTracking'],
    {
      DS: { TYPE_TEXT: 1 },
      global: { display: { focus_window: {} } },
      St: { ClipboardType: { CLIPBOARD: 1 } },
      Clipboard: { set_text: (_, text) => writes.push(text) },
      GLib: { timeout_add: (_, ms, fn) => timers.push(fn) },
      SettingsFields: { SHOW_FALLBACK_BUBBLE: 'bubble' },
      console: { error: (error) => errors.push(error.message) },
    },
  );
  Object.assign(owner, {
    menu: { isOpen: true },
    _allowTextOnlyFallback: true,
    settings: { get_boolean: () => true },
    _copyFeedback: {
      showFallbackPaste() {
        throw Error('bubble failed');
      },
    },
    _readClipboard: (_, cb) =>
      cb(null, null, { code: 'previous-text-unavailable' }),
    _quickPasteKeysAreHeld: () => false,
    _suspendQuickPasteInput: noop,
    _resumeQuickPasteInput: noop,
    _setCurrentClipboardEntry: noop,
    _sendQuickPasteKeys: () => sent.push(writes.at(-1)),
  });
  for (const text of ['first', 'second']) {
    owner._quickPaste({ type: 1, text });
    while (timers.length) timers.shift()();
    assert.equal(owner._quickPasteBusy, false);
    assert.equal(owner._quickPasteState, undefined);
  }
  assert.deepEqual(writes, ['first', 'second']);
  assert.deepEqual(sent, writes);
  assert.deepEqual(errors, ['bubble failed', 'bubble failed']);
});

function commandFixture() {
  let resolve, reject;
  let cancelled = 0;
  const running = {
    promise: new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    }),
    cancel() {
      cancelled++;
    },
  };
  const target = {};
  const paste = [],
    errors = [];
  const launches = [];
  const [owner, context] = instance(
    ['_quickPasteCommand', '_cancelPasteCommand', '_endQuickPasteTracking'],
    {
      PRIVATE_MODE: false,
      global: { display: { focus_window: target } },
      runCommand: (...args) => {
        launches.push(args);
        return running;
      },
    },
  );
  Object.assign(owner, {
    menu: { isOpen: true },
    _quickPaste: (...args) => paste.push(args),
    _showNotification: (...args) => errors.push(args),
  });
  return {
    owner,
    context,
    resolve,
    reject,
    paste,
    errors,
    launches,
    cancelled: () => cancelled,
  };
}

test('command items forward their normalized execution mode unchanged', async () => {
  for (const mode of ['direct', 'bash']) {
    const { owner, resolve, launches } = commandFixture();
    owner._quickPasteCommand({ command: 'date', executionMode: mode }, {});
    assert.equal(launches[0][1].executionMode, mode);
    resolve('date output');
    await new Promise((resolve) => setImmediate(resolve));
  }
});

test('command output enters temporary plain-text paste and keeps the set item unchanged', async () => {
  const { owner, resolve, paste } = commandFixture();
  const item = {
    id: 'date',
    kind: 'command',
    command: 'date',
    text: '',
    pasteSetItem: true,
  };
  owner._quickPasteCommand(item);
  assert.equal(owner._quickPasteBusy, true);
  assert.equal(paste.length, 0);
  resolve('generated');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(owner._quickPasteBusy, false);
  assert.equal(paste.length, 1);
  assert.equal(paste[0][0].text, 'generated');
  assert.equal(paste[0][0].kind, 'text');
  assert.equal(paste[0][0].pasteSetItem, true);
  assert.equal(item.kind, 'command');
  assert.equal(item.text, '');
  assert.equal(paste[0].length, 2);
  assert.equal(paste[0][1].commitSelection, undefined); // Output must restore the clipboard.
});

test('late command results cannot paste after menu close, disable or context changes', async () => {
  for (const change of [
    'close',
    'disable',
    'focus',
    'clipboard',
    'privacy',
    'cancel',
  ]) {
    const { owner, context, resolve, paste, cancelled } = commandFixture();
    owner._quickPasteCommand({ command: 'date' });
    if (change === 'close') owner.menu.isOpen = false;
    if (change === 'disable') owner._destroyed = true;
    if (change === 'focus') context.global.display.focus_window = {};
    if (change === 'clipboard') owner._clipboardGeneration = 1;
    if (change === 'privacy') owner._clipboardQueryEpoch = 1;
    if (change === 'cancel') owner._cancelPasteCommand();
    resolve('late');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(paste, [], change);
    assert.equal(owner._quickPasteBusy, false);
    if (change === 'cancel') assert.equal(cancelled(), 1);
  }
});

test('synchronous preview setup errors release command and shortcut state', () => {
  const { owner, errors } = commandFixture();
  owner._quickPasteKeysHeld = new Set([10]);
  owner._commandPreviews = {
    request() {
      throw Error('preview setup failed');
    },
  };
  owner._quickPasteCommand({ command: 'date', previewOnOpen: true });
  assert.equal(owner._quickPasteBusy, false);
  assert.equal(owner._quickPasteKeysHeld.size, 0);
  assert.equal(owner._pasteCommandRun, undefined);
  assert.deepEqual(errors, [
    ['Could not execute the command', 'preview setup failed'],
  ]);
});

test('a shortcut lookup failure clears tracking before reading the clipboard', () => {
  const [owner] = instance(['_quickPaste'], {
    DS: { TYPE_TEXT: 1 },
    global: { display: { focus_window: {} } },
  });
  owner._quickPasteKeysHeld = new Set([10]);
  owner._capturePasteShortcut = () => {
    throw Error('shortcut lookup failed');
  };
  owner._readClipboard = () => assert.fail('Clipboard read started');
  const errors = [];
  owner._showNotification = (...args) => errors.push(args);
  owner._quickPaste({ type: 1, text: 'candidate' });
  assert.equal(owner._quickPasteKeysHeld.size, 0);
  assert.ok(!owner._quickPasteBusy);
  assert.deepEqual(errors, [['Could not paste', 'shortcut lookup failed']]);
});

test('command errors release busy state without pasting or modifying clipboard', async () => {
  const { owner, reject, paste, errors } = commandFixture();
  owner._quickPasteKeysHeld = new Set([10]);
  owner._quickPasteCommand({ command: 'false' });
  reject(new Error('failure'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(owner._quickPasteBusy, false);
  assert.equal(owner._quickPasteKeysHeld.size, 0);
  assert.deepEqual(paste, []);
  assert.equal(errors[0][1], 'failure');
});

for (const copyOnly of [false, true]) {
  test(`command output ${copyOnly ? 'copy' : 'paste'} errors are reported separately`, async () => {
    const { owner, resolve, errors } = commandFixture();
    owner._quickPasteKeysHeld = new Set([10]);
    owner[copyOnly ? '_copyPasteEntry' : '_quickPaste'] = () => {
      throw Error('output operation failed');
    };
    owner._quickPasteCommand({ command: 'date' }, { copyOnly });
    resolve('command output');
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(errors, [
      [
        copyOnly ? 'Could not copy command output' : 'Could not paste',
        'output operation failed',
      ],
    ]);
    assert.equal(owner._quickPasteBusy, false);
    assert.equal(owner._quickPasteKeysHeld.size, 0);
  });
}

test('command cancellation releases shortcut state even when cancellation throws', () => {
  const [owner] = instance(['_cancelPasteCommand', '_endQuickPasteTracking'], {
    console: { error: noop },
  });
  owner._quickPasteKeysHeld = new Set([10]);
  owner._quickPasteBusy = true;
  owner._pasteCommandRun = {
    cancel() {
      throw Error('cancel failed');
    },
  };
  owner._cancelPasteCommand();
  assert.equal(owner._quickPasteBusy, false);
  assert.equal(owner._quickPasteKeysHeld.size, 0);
  assert.equal(owner._pasteCommandRun, undefined);
});

function insertionFixture() {
  const menuActor = {};
  const actors = [menuActor];
  const uiGroup = {
    add_child: (actor) => actors.push(actor),
    set_child_above_sibling(actor, sibling) {
      assert.equal(sibling, null);
      actors.splice(actors.indexOf(actor), 1);
      actors.push(actor);
    },
  };
  class Line {
    hide() {
      this.visible = false;
    }
    show() {
      this.visible = true;
    }
    set_position(x, y) {
      this.position = [x, y];
    }
    set_size(width, height) {
      this.size = [width, height];
    }
  }
  const [owner] = instance(
    [
      '_showPasteInsertionLine',
      '_updatePasteInsertionLine',
      '_clearPasteDropHighlight',
    ],
    {
      St: { Widget: Line },
      Main: { uiGroup },
    },
  );
  const rows = [100, 138, 176].map((y) => ({
    entry: {},
    get_transformed_position: () => [20, y],
    get_transformed_size: () => [200, 30],
  }));
  Object.assign(owner, {
    menu: { isOpen: true },
    _pasteSetSection: { _getMenuItems: () => rows },
    _pasteSetScroll: {
      mapped: true,
      get_transformed_position: () => [15, 90],
      get_transformed_size: () => [210, 150],
    },
  });
  return { owner, rows, actors, menuActor, uiGroup };
}

test('insertion line marks the same gap from either adjacent row without changing rows', () => {
  const { owner, rows } = insertionFixture();
  owner._showPasteInsertionLine(rows[0], true);
  const line = owner._pasteInsertionLine;
  assert.deepEqual(line.position, [28, 133]); // Boundary is midway between 130 and 138.
  assert.deepEqual(line.size, [184, 2]);
  owner._showPasteInsertionLine(rows[1], false);
  assert.equal(owner._pasteInsertionLine, line);
  assert.deepEqual(line.position, [28, 133]);
  owner._showPasteInsertionLine(rows[2], true);
  assert.deepEqual(line.position, [28, 205]);
  owner._clearPasteDropHighlight();
  assert.equal(line.visible, false);
  assert.equal(owner._pasteDropPlacement, undefined);
});

test('insertion line follows scrolling, hides outside viewport and forgets removed rows', () => {
  const { owner, rows } = insertionFixture();
  owner._showPasteInsertionLine(rows[1], false);
  const line = owner._pasteInsertionLine;
  rows[0].get_transformed_position = () => [20, 60];
  rows[1].get_transformed_position = () => [20, 98];
  owner._updatePasteInsertionLine();
  assert.deepEqual(line.position, [28, 93]);
  rows[0].get_transformed_position = () => [20, 20];
  rows[1].get_transformed_position = () => [20, 58];
  owner._updatePasteInsertionLine();
  assert.equal(line.visible, false);
  rows.splice(1, 1);
  owner._updatePasteInsertionLine();
  assert.equal(owner._pasteDropPlacement, undefined);
});

function geometryActor(x, y, width, height, scale = 1) {
  return {
    width,
    height,
    get_transformed_position: () => [x, y],
    get_transformed_size: () => [width * scale, height * scale],
    transform_stage_point: (px, py) => [
      true,
      (px - x) / scale,
      (py - y) / scale,
    ],
  };
}

test('new-tab drops accept only visible tab-strip space, including scaled and scrolled strips', () => {
  const [owner] = instance(['_isPasteTabSpace']);
  const scroll = geometryActor(100, 50, 300, 40);
  const box = geometryActor(100, 50, 300, 40);
  box.get_children = () => [
    geometryActor(100, 50, 60, 40),
    geometryActor(168, 50, 70, 40),
  ];
  Object.assign(owner, { _tabsScroll: scroll, _tabsBox: box });
  assert.equal(owner._isPasteTabSpace(box, 200, 20), true);
  assert.equal(owner._isPasteTabSpace(scroll, 10, 20), false);
  assert.equal(owner._isPasteTabSpace(scroll, 80, 20), false);
  assert.equal(owner._isPasteTabSpace(scroll, 300, 20), false);
  assert.equal(owner._isPasteTabSpace(scroll, 200, -1), false);
  const scaled = geometryActor(100, 50, 300, 40, 2);
  scaled.get_children = () => [geometryActor(100, 50, 60, 40, 2)];
  owner._tabsScroll = owner._tabsBox = scaled;
  assert.equal(owner._isPasteTabSpace(scaled, 10, 20), false);
  assert.equal(owner._isPasteTabSpace(scaled, 200, 20), true);
  owner._tabsScroll = scroll;
  owner._tabsBox = geometryActor(-100, 50, 600, 40);
  owner._tabsBox.get_children = () => [geometryActor(100, 50, 150, 40)];
  assert.equal(owner._isPasteTabSpace(owner._tabsBox, 200, 20), false);
  assert.equal(owner._isPasteTabSpace(owner._tabsBox, 400, 20), true);
  assert.equal(owner._isPasteTabSpace(owner._tabsBox, 550, 20), false);
});

test('dropping into tab space creates one copy and defers activation until drag ends', () => {
  const timers = [],
    callbacks = {},
    switches = [],
    copies = [];
  const [owner] = instance(
    ['_makePasteTabSpaceDropTarget', '_makePasteItemDraggable'],
    {
      PRIVATE_MODE: false,
      DND: {
        DragMotionResult: { NO_DROP: 0, COPY_DROP: 1 },
        makeDraggable: () => ({
          connectObject: (name, fn) => {
            callbacks[name] = fn;
          },
        }),
      },
      GLib: {
        PRIORITY_DEFAULT: 0,
        SOURCE_REMOVE: false,
        Source: { remove: noop },
        timeout_add: (_, ms, fn) => {
          timers.push(fn);
          return timers.length;
        },
      },
    },
  );
  const actor = {};
  Object.assign(owner, {
    _pasteSets: {
      createFromItem: (item) => {
        copies.push(item);
        return 'created';
      },
    },
    _isPasteTabSpace: (_, x) => x > 100,
    _clearPasteDropHighlight: noop,
    _stopPasteDragFeedback: noop,
    _switchPasteTab: (id) => switches.push(id),
    _tabsScroll: { add_style_pseudo_class: noop },
  });
  const item = { text: 'original' };
  const source = { pasteDragOwner: owner, getPasteDragContent: () => item };
  owner._makePasteTabSpaceDropTarget(actor);
  assert.equal(actor._delegate.acceptDrop(source, null, 50, 10), false);
  assert.equal(
    actor._delegate.acceptDrop({ pasteDragOwner: {} }, null, 150, 10),
    false,
  );
  assert.equal(actor._delegate.acceptDrop(source, null, 150, 10), true);
  assert.deepEqual(copies, [item]);
  assert.deepEqual(switches, []);
  owner._makePasteItemDraggable({ entry: { text: 'original' }, label: {} });
  callbacks['drag-end']();
  while (timers.length) timers.shift()();
  assert.deepEqual(switches, ['created']);
  assert.equal(owner._pasteDropNewTab, undefined);
});

test('pin click immediately enables keep-open with no post-paste key, second click disables it', () => {
  class Button {
    constructor() {
      this.handlers = {};
    }
    connect(name, fn) {
      this.handlers[name] = fn;
    }
  }
  const [owner] = instance(['_createModeButton'], {
    St: { Button, Icon: class {} },
    Atk: { Role: { TOGGLE_BUTTON: 1 } },
    SettingsFields: { KEEP_MENU_OPEN: 'keep-menu-open' },
  });
  const writes = [];
  Object.assign(owner, {
    _keepMenuOpen: false,
    _pasteAfterAction: 'tab',
    settings: {
      set_boolean(key, value) {
        writes.push([key, value]);
        owner._keepMenuOpen = value;
      },
    },
  });
  const button = owner._createModeButton('pin', 'keep menu', 'keep-menu-open');
  button.handlers.clicked();
  assert.equal(owner._keepMenuOpen, true);
  assert.equal(owner._pasteAfterAction, 'none');
  assert.equal(owner._choosingPasteAction, false);
  button.handlers.clicked();
  assert.equal(owner._keepMenuOpen, false);
  owner._quickPasteBusy = true;
  button.handlers.clicked();
  assert.deepEqual(writes, [
    ['keep-menu-open', true],
    ['keep-menu-open', false],
  ]);
});

test('copy-only mode records every tab and command output as the current clipboard', () => {
  for (const pinned of [false, true])
    for (const custom of [false, true])
      for (const command of [false, true]) {
        if (!custom && command) continue;
        const copied = [],
          moved = [],
          commands = [],
          closed = [];
        const [owner] = instance(['_activatePasteEntry', '_copyPasteEntry'], {
          PASTE_ON_SELECTION: false,
          STRIP_TEXT: false,
          St: { ClipboardType: { CLIPBOARD: 1 } },
          Clipboard: { set_text: (_, text) => copied.push(text) },
        });
        Object.assign(owner, {
          _keepMenuOpen: pinned,
          menu: { close: () => closed.push(true) },
          _processClipboardContent: (text, select, external) => {
            assert.equal(select, true);
            assert.equal(external, true);
            moved.push(text);
          },
          _quickPaste: () => assert.fail('copy-only injected paste'),
          _quickPasteCommand: (...args) => commands.push(args),
        });
        const entry = {
          text: 'chosen',
          kind: command ? 'command' : 'text',
          pasteSetItem: custom,
        };
        owner._activatePasteEntry(entry);
        if (command) {
          assert.equal(commands[0][1].copyOnly, true);
          assert.equal(commands[0][1].closeAfterPaste, !pinned);
          assert.deepEqual(copied, []);
        } else {
          assert.deepEqual(copied, ['chosen']);
          assert.deepEqual(moved, ['chosen']);
          assert.equal(closed.length, pinned ? 0 : 1);
        }
      }
});

test('fixed history paste preserves the clipboard and order on paste or close', () => {
  const copied = [],
    timers = [],
    moves = [];
  const target = {};
  const [owner, context] = instance(
    ['_quickPaste', '_cancelPreviewPriorityUpdate'],
    {
      DS: { TYPE_TEXT: 1 },
      global: { display: { focus_window: target } },
      St: { ClipboardType: { CLIPBOARD: 1 } },
      Clipboard: {
        get_text: (_, fn) => fn(null, 'original'),
        set_text: (_, value) => copied.push(value),
      },
      GLib: {
        PRIORITY_DEFAULT: 0,
        SOURCE_REMOVE: false,
        timeout_add: (_, ms, fn) => {
          timers.push(fn);
          return timers.length;
        },
        Source: { remove: noop },
      },
    },
  );
  Object.assign(owner, {
    menu: { isOpen: true },
    _keepMenuOpen: true,
    _quickPasteKeysAreHeld: () => false,
    _suspendQuickPasteInput: noop,
    _sendQuickPasteKeys: noop,
    _moveEntryFirst: (entry) => moves.push(entry),
    _setCurrentClipboardEntry: noop,
    _stopPasteDragFeedback: noop,
    _cancelPasteCommand: noop,
    _updatePasteActionChooser: noop,
    _hideModeHint: noop,
    _quickPasteKeysHeld: new Set(),
  });
  owner._quickPaste({ type: 1, text: 'chosen' }, { commitSelection: true });
  timers.shift()();
  assert.deepEqual(copied, ['chosen']);
  assert.deepEqual(moves, []);
  const listener = callback(
    '  _onPanelOpenChanged(open) {',
    '\n  }',
    'self, open',
    context,
  );
  owner.menu.isOpen = false;
  listener.call(owner, owner.menu, false);
  assert.deepEqual(moves, []);
});

test('command copy-only results use clipboard copy without a paste key', async () => {
  const { owner, resolve, paste } = commandFixture();
  const copied = [];
  owner._copyPasteEntry = (entry) => copied.push(entry.text);
  owner._quickPasteCommand(
    { command: 'date', pasteSetItem: true },
    { copyOnly: true },
  );
  resolve('generated');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(copied, ['generated']);
  assert.deepEqual(paste, []);
});

test('clearing all history always requires confirmation', () => {
  const [owner] = instance(['_removeAll']);
  let confirmations = 0;
  owner._confirmRemoveAll = () => confirmations++;
  owner._clearHistory = () => assert.fail('cleared without confirmation');
  owner._removeAll();
  assert.equal(confirmations, 1);
});

test('history load finishing after disable cannot initialize UI or listeners', async () => {
  const context = vm.createContext({});
  const loaded = callback(
    '      async (entries, archivedEntries, nextId, nextDiskId) => {',
    '\n      },\n    );',
    'entries, archivedEntries, nextId, nextDiskId',
    context,
  );
  let ready;
  const owner = {
    _destroyed: false,
    _prepareHistorySession: () =>
      new Promise((resolve) => {
        ready = resolve;
      }),
  };
  const pending = loaded.call(owner, {}, {}, 1, 1);
  owner._destroyed = true;
  ready(false);
  await pending;
  assert.equal(owner.entries, undefined);
  assert.equal(owner._settingsChangedId, undefined);
});

test('row activation retains the panel until asynchronous paste handles closing', () => {
  for (const pinned of [false, true])
    for (const custom of [false, true]) {
      let stopped = false;
      const row = { entry: { text: 'chosen', pasteSetItem: custom } };
      const [owner] = instance(['_activateHistoryRow'], {
        GObject: {
          signal_stop_emission_by_name: (item, signal) => {
            assert.equal(item, row);
            assert.equal(signal, 'activate');
            stopped = true;
          },
        },
      });
      Object.assign(owner, {
        _keepMenuOpen: pinned,
        _activatePasteEntry: (entry) => {
          assert.equal(stopped, true);
          assert.equal(entry, row.entry);
        },
      });
      if (custom) {
        const activate = callback(
          "          row.connect('activate', () => {",
          '\n          });',
          '',
          vm.createContext({
            row,
            GObject: {
              signal_stop_emission_by_name: () => {
                stopped = true;
              },
            },
          }),
        );
        activate.call(owner);
      } else owner._activateHistoryRow(row);
      assert.equal(stopped, true);
    }
});

test('pasting saved text works with an initially empty clipboard and restores empty text', () => {
  for (const original of [null, undefined, '', 'previous']) {
    const target = {},
      writes = [],
      timers = [];
    const [owner] = instance(['_quickPaste', '_finishQuickPaste'], {
      DS: { TYPE_TEXT: 'text' },
      global: { display: { focus_window: target } },
      St: { ClipboardType: { CLIPBOARD: 1 } },
      Clipboard: {
        get_text: (_, fn) => fn(null, original),
        set_text: (_, text) => writes.push(text),
      },
      GLib: {
        PRIORITY_DEFAULT: 0,
        SOURCE_REMOVE: false,
        timeout_add: (_, ms, fn) => {
          timers.push(fn);
          return timers.length;
        },
      },
    });
    let pasted = 0;
    Object.assign(owner, {
      menu: { isOpen: true },
      _quickPasteKeysAreHeld: () => false,
      _suspendQuickPasteInput: noop,
      _resumeQuickPasteInput: noop,
      _endQuickPasteTracking: noop,
      _sendQuickPasteKeys: () => {
        pasted++;
      },
    });
    owner._quickPaste(
      { type: 'text', text: 'saved text' },
      { closeAfterPaste: true },
    );
    assert.equal(timers.length, 1);
    timers.shift()();
    assert.equal(pasted, 1);
    timers.shift()();
    assert.deepEqual(writes, ['saved text', original ?? '']);
  }
});

function historyFixture(options = {}) {
  const dsContext = vm.createContext({});
  const dsSource = fs
    .readFileSync(path.join(root, 'dataStructures.js'), 'utf8')
    .replace(/export /g, '');
  const DS = vm.runInContext(
    dsSource + '\n({LLNode, LinkedList, TYPE_TEXT})',
    dsContext,
  );
  let clipboard = '',
    nextDiskId = 1;
  const disk = [],
    rows = [];
  const [owner, context] = instance(
    [
      '_updatePrivateModeState',
      '_queryClipboard',
      '_processClipboardContent',
      '_moveEntryFirst',
      '_setCurrentClipboardEntry',
      '_copyPasteEntry',
      '_setClipboardText',
      '_clearCurrentClipboardEntry',
      '_queryPrimaryClipboard',
      '_pruneOldestEntries',
      '_removeEntry',
      '_refreshHistoryAfterRemoval',
      '_deleteEntryAndRestoreLatest',
      '_clearHistory',
    ],
    {
      DS,
      STRIP_TEXT: false,
      COPY_FEEDBACK: 0,
      MAX_REGISTRY_LENGTH: options.limit || 50,
      MAX_BYTES: Infinity,
      PASTE_ON_SELECTION: false,
      PROCESS_PRIMARY_SELECTION: true,
      PRIVATE_MODE: false,
      St: { ClipboardType: { CLIPBOARD: 1, PRIMARY: 2 } },
      Clipboard: {
        set_text: (type, text) => {
          if (type === 1) clipboard = text;
        },
        get_text: (_, fn) => fn(null, options.primary?.()),
      },
      Store: {
        storeTextEntry: (text) => disk.push({ id: nextDiskId++, text }),
        moveEntryToEnd: (id) => {
          const index = disk.findIndex((item) => item.id === id);
          assert.ok(index >= 0);
          disk.push(...disk.splice(index, 1));
        },
        deleteTextEntry: (id) => {
          const index = disk.findIndex((item) => item.id === id);
          assert.ok(index >= 0);
          disk.splice(index, 1);
        },
        maybePerformLogCompaction: noop,
        resetDatabase: () => {
          disk.length = 0;
        },
      },
    },
  );
  Object.assign(owner, {
    searchEntry: { get_text: () => '' },
    entries: new DS.LinkedList(),
    _archivedHistoryEntries: new DS.LinkedList(),
    _pasteSets: {},
    nextId: 1,
    nextDiskId: 1,
    menu: { close: noop },
    _updateButtonText: noop,
    _updateCandidateNumbers: noop,
    _ensureHistoryRows: noop,
    _currentStateBuilder: noop,
    historySection: {
      moveMenuItem: (row, index) => {
        rows.splice(rows.indexOf(row), 1);
        rows.splice(index, 0, row);
      },
      removeAll: () => {
        rows.length = 0;
      },
    },
    _addEntry(entry, selected, update, index = rows.length) {
      const row = {
        entry,
        destroy: () => {
          rows.splice(rows.indexOf(row), 1);
          delete entry.menuItem;
        },
      };
      entry.menuItem = row;
      rows.splice(index, 0, row);
      if (selected) this._setCurrentClipboardEntry(entry, update);
    },
  });
  return {
    owner,
    context,
    rows,
    disk,
    clipboard: () => clipboard,
    copy(text) {
      clipboard = text;
      owner._processClipboardContent(text, true, true);
    },
    order: () =>
      Array.from(owner.entries.toArray(), (item) => item.text).reverse(),
    checkOrder() {
      assert.deepEqual(
        rows.map((row) => row.entry.text),
        this.order(),
      );
      assert.deepEqual(disk.map((item) => item.text).reverse(), this.order());
    },
  };
}

test('resuming recording only persists the next public copy', () => {
  const { owner, context, order, disk } = historyFixture();
  let text = 'private';
  Object.assign(owner, {
    scrollViewMenuSection: { actor: {} },
    icon: { remove_style_class_name: noop, add_style_class_name: noop },
    _applyPasteSetVisibility: noop,
    _cancelPasteCommand: noop,
    _readClipboard: (_, cb) => cb(null, text),
  });
  context.PRIVATE_MODE = true;
  owner._updatePrivateModeState();
  owner._queryClipboard();
  context.PRIVATE_MODE = false;
  owner._updatePrivateModeState();
  assert.deepEqual(order(), []);
  assert.deepEqual(disk, []);
  text = 'public';
  owner._queryClipboard();
  assert.deepEqual(order(), ['public']);
  assert.deepEqual(
    disk.map((item) => item.text),
    ['public'],
  );
});

test('ordinary copies and copy-only actions always make history first equal clipboard', () => {
  const fixture = historyFixture();
  const { owner } = fixture;
  for (const text of ['first', 'second', 'third', 'first']) {
    fixture.copy(text);
    assert.equal(fixture.order()[0], fixture.clipboard());
    fixture.checkOrder();
  }
  for (const pinned of [true, false])
    for (const custom of [true, false]) {
      owner._keepMenuOpen = pinned;
      owner._copyPasteEntry({
        text: custom ? 'set output' : 'second',
        pasteSetItem: custom,
      });
      assert.equal(fixture.order()[0], fixture.clipboard());
      fixture.checkOrder();
    }
});

test('PRIMARY text stays below current clipboard, coalesces without deleting it, and persists order', () => {
  let primary;
  const fixture = historyFixture({ primary: () => primary });
  const { owner } = fixture;
  fixture.copy('current');
  for (primary of ['cur', 'current expanded', 'other', 'other expanded']) {
    owner._queryPrimaryClipboard();
    assert.equal(fixture.clipboard(), 'current');
    assert.equal(fixture.order()[0], 'current');
    fixture.checkOrder();
  }
  assert.equal(fixture.order().includes('other'), false);
  primary = 'current';
  owner._queryPrimaryClipboard();
  primary = 'current plus';
  owner._queryPrimaryClipboard();
  assert.equal(fixture.order()[0], 'current');
  fixture.checkOrder();
  fixture.copy('other expanded');
  assert.equal(fixture.order()[0], 'other expanded');
  fixture.checkOrder();
});

test('PRIMARY capture with a one-entry limit cannot evict the current clipboard', () => {
  const fixture = historyFixture({ limit: 1, primary: () => 'selected' });
  fixture.copy('current');
  fixture.owner._queryPrimaryClipboard();
  assert.deepEqual(fixture.order(), ['current']);
  assert.equal(fixture.clipboard(), 'current');
  fixture.checkOrder();
});

test('deleting current history selects the next first item; clearing preserves clipboard', () => {
  const fixture = historyFixture();
  fixture.copy('older');
  fixture.copy('current');
  fixture.owner._deleteEntryAndRestoreLatest(fixture.owner.entries.last());
  assert.equal(fixture.clipboard(), 'older');
  fixture.checkOrder();
  fixture.owner._clearHistory();
  assert.deepEqual(fixture.order(), []);
  assert.equal(fixture.clipboard(), 'older');
});

test('deleting an unrelated history row preserves the non-text clipboard', () => {
  const fixture = historyFixture();
  fixture.copy('older');
  fixture.copy('latest');
  // A non-text clipboard owner supplies no text to the history reader.
  fixture.owner._processClipboardContent(null, true, true);
  const writes = [];
  fixture.context.Clipboard.set_text = (...args) => writes.push(args);
  fixture.owner._deleteEntryAndRestoreLatest(fixture.owner.entries.head);
  assert.deepEqual(writes, []);
  assert.deepEqual(fixture.order(), ['latest']);
  fixture.checkOrder();
});

test('settings refresh updates the top-bar text without replacing a search excerpt', () => {
  const [owner, context] = instance(
    ['_onSettingsChange', '_updateButtonText', '_setEntryLabel'],
    {
      MAX_REGISTRY_LENGTH: 1000,
      CLEAR_ON_LOGOUT: false,
      COPY_FEEDBACK: 1,
      ENABLE_KEYBINDING: false,
      TOPBAR_DISPLAY_MODE: 1,
      MAX_TOPBAR_LENGTH: 20,
      MAX_VISIBLE_CHARS: 200,
      DS: { TYPE_TEXT: 1 },
    },
  );
  let topbar = 'previous text';
  let excerpt = '…matching term…';
  const row = {
    entry: { type: 1, text: 'x'.repeat(300) + 'matching term' },
    label: { set_text: (text) => (excerpt = text) },
  };
  Object.assign(owner, {
    _fetchSettings: noop,
    _updateCandidateNumbers: noop,
    _syncModeButtons: noop,
    _pruneOldestEntries: noop,
    _updateTopbarLayout: noop,
    _setMenuWidth: noop,
    _unbindShortcuts: noop,
    _copyFeedback: { clear: noop },
    _buttonText: { set_text: (text) => (topbar = text) },
    _truncated: (text, limit) => text.slice(0, limit),
    historySection: { _getMenuItems: () => [row] },
  });
  context.PRIVATE_MODE = true;
  owner._onSettingsChange();
  assert.equal(topbar, '…');
  context.PRIVATE_MODE = false;
  owner._onSettingsChange();
  assert.equal(topbar, '');
  assert.equal(excerpt, '…matching term…');
});

test('trimming history and PRIMARY selections never rewrites the original clipboard', () => {
  const fixture = historyFixture({ primary: () => ' selected \n' });
  fixture.context.STRIP_TEXT = true;
  fixture.copy('\n current \n');
  assert.equal(fixture.clipboard(), '\n current \n');
  assert.equal(fixture.order()[0], 'current');
  fixture.owner._queryPrimaryClipboard();
  assert.equal(fixture.clipboard(), '\n current \n');
  fixture.checkOrder();
});

test('startup restores saved first text only into an empty text-only clipboard', () => {
  for (const text of [null, '', 'existing'])
    for (const mimetypes of [
      [],
      ['text/plain;charset=utf-8'],
      ['image/png'],
      ['COMPOUND_TEXT'],
      ['text/plain;charset=iso-8859-1'],
      ['text/plain', 'image/png'],
    ]) {
      for (const restoreEmpty of [true, false]) {
        const restored = [],
          processed = [],
          entry = { text: 'saved' };
        const [owner] = instance(['_queryClipboard'], {
          PRIVATE_MODE: false,
          St: { ClipboardType: { CLIPBOARD: 1 } },
          Meta: { SelectionType: { SELECTION_CLIPBOARD: 1 } },
          Clipboard: { get_text: (_, fn) => fn(null, text) },
        });
        Object.assign(owner, {
          entries: { last: () => entry },
          selection: { get_mimetypes: () => mimetypes },
          _setCurrentClipboardEntry: (item, update) => {
            assert.equal(item, entry);
            assert.equal(update, true);
            restored.push(item.text);
          },
          _processClipboardContent: (value) => processed.push(value),
        });
        owner._queryClipboard(true, restoreEmpty);
        const shouldRestore =
          !text &&
          restoreEmpty &&
          (!mimetypes.length ||
            (text === '' &&
              mimetypes.length === 1 &&
              mimetypes[0] === 'text/plain;charset=utf-8'));
        assert.equal(restored.length, shouldRestore ? 1 : 0);
        assert.equal(processed.length, shouldRestore ? 0 : 1);
      }
    }
});

function feedbackFixture({
  iconVisible = true,
  labelVisible = false,
  animated = true,
  mode = 5,
} = {}) {
  const actors = [],
    timers = new Map(),
    notifications = [];
  let nextTimer = 0;
  class Actor {
    constructor(props) {
      Object.assign(this, props);
      actors.push(this);
    }
    ease(props) {
      this.animation = props;
    }
    destroy() {
      assert.notEqual(this.destroyed, true);
      this.destroyed = true;
    }
    get_preferred_width() {
      return [80, 80];
    }
    get_preferred_height() {
      return [24, 24];
    }
    set_position(x, y) {
      Object.assign(this, { x, y });
    }
    set_size(width, height) {
      Object.assign(this, { width, height });
    }
  }
  const panel = {
    mapped: true,
    get_transformed_position: () => [0, 0],
    get_transformed_size: () => [1280, 32],
  };
  const icon = {
    visible: iconVisible,
    mapped: iconVisible,
    get_transformed_position: () => [1000, 4],
    get_transformed_size: () => [20, 24],
    add_style_class_name: noop,
    remove_style_class_name: noop,
  };
  const paintCallbacks = new Map();
  const context = vm.createContext({
    global: {
      stage: {
        connect: (_, fn) => {
          const id = ++nextTimer;
          paintCallbacks.set(id, fn);
          return id;
        },
        disconnect: (id) => paintCallbacks.delete(id),
      },
    },
    _: (value) => value,
    PRIVATE_MODE: false,
    COPY_FEEDBACK: mode,
    Main: {
      panel,
      uiGroup: { add_child: noop },
      layoutManager: {
        findMonitorForActor: () => ({ x: 0, y: 0, width: 1280, height: 720 }),
      },
    },
    St: {
      Widget: Actor,
      Label: Actor,
      Settings: { get: () => ({ enable_animations: animated }) },
    },
    Clutter: { AnimationMode: { EASE_OUT_QUAD: 1 } },
    GLib: {
      PRIORITY_DEFAULT: 0,
      SOURCE_REMOVE: false,
      timeout_add: (_, delay, fn) => {
        const id = ++nextTimer;
        timers.set(id, { delay, fn });
        return id;
      },
      Source: { remove: (id) => timers.delete(id) },
    },
  });
  const feedbackSource = fs
    .readFileSync(path.join(root, 'copyFeedback.js'), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace(/^export /gm, '');
  const CopyFeedback = vm.runInContext(
    feedbackSource + '\nCopyFeedback',
    context,
  );
  const previewLabel = {
    visible: labelVisible,
    mapped: labelVisible,
    get_transformed_position: () => [860, 6],
    get_transformed_size: () => [60, 20],
  };
  const owner = new CopyFeedback(icon, previewLabel, (...args) =>
    notifications.push(args),
  );
  return { owner, context, actors, timers, notifications, paintCallbacks };
}

test('top-bar plus bubble anchors below icon or panel center and cleans each effect on time', () => {
  for (const iconVisible of [true, false])
    for (const animated of [true, false]) {
      const { owner, context, timers } = feedbackFixture({
        iconVisible,
        animated,
      });
      owner.show(context.COPY_FEEDBACK);
      const flash = owner._copyPanelFlash,
        bubble = owner._copyBubble;
      assert.deepEqual(
        [bubble.x, bubble.y],
        iconVisible ? [970, 42] : [600, 46],
      );
      assert.equal(bubble.reactive, false);
      assert.equal(bubble.can_focus, false);
      assert.equal(flash.reactive, false);
      assert.equal(flash.can_focus, false);
      assert.equal(Boolean(flash.animation), animated);
      assert.equal(timers.get(owner._copyPanelFlashTimer).delay, 350);
      assert.equal(timers.get(owner._copyHighlightTimer).delay, 800);
      timers.get(owner._copyPanelFlashTimer).fn();
      assert.equal(flash.destroyed, true);
      assert.equal(bubble.destroyed, undefined);
      timers.get(owner._copyHighlightTimer).fn();
      assert.equal(bubble.destroyed, true);
      assert.equal(owner._copyPanelFlash, undefined);
      assert.equal(owner._copyBubble, undefined);
    }
});

test('both bubble modes anchor to the preview in text-only mode and prefer the icon when both are visible', () => {
  for (const mode of [2, 5]) {
    for (const iconVisible of [false, true]) {
      const { owner, paintCallbacks } = feedbackFixture({
        iconVisible,
        labelVisible: true,
      });
      owner.show(mode);
      for (const fn of paintCallbacks.values()) fn();
      const { x, y } = owner._copyBubble;
      assert.deepEqual([x, y], iconVisible ? [970, 42] : [850, 40]);
    }
  }
});

test('repeated copy cancels previous feedback timers and mode changes remove effects', () => {
  const { owner, context, timers } = feedbackFixture();
  owner.show(context.COPY_FEEDBACK);
  const previous = [owner._copyPanelFlash, owner._copyBubble];
  const previousTimers = [...timers.keys()];
  owner.show(context.COPY_FEEDBACK);
  assert.ok(previous.every((actor) => actor.destroyed));
  assert.ok(previousTimers.every((id) => !timers.has(id)));
  assert.equal(timers.size, 2);
  context.COPY_FEEDBACK = 0;
  owner.show(context.COPY_FEEDBACK);
  assert.equal(timers.size, 0);
  assert.equal(owner._copyBubble, undefined);
});

test('existing copy-feedback notification keeps mode 4 without visual overlays', () => {
  const { owner, context, actors, notifications } = feedbackFixture({
    mode: 4,
  });
  owner.show(context.COPY_FEEDBACK);
  assert.deepEqual(notifications, [['Copied', '']]);
  assert.equal(actors.length, 0);
});

test('history search treats regex metacharacters as literal text without blocking', () => {
  const [owner, context] = instance(['populateSearchResults'], {
    DS: { TYPE_TEXT: 'text' },
    HISTORY_BATCH_SIZE: 50,
    MAX_VISIBLE_CHARS: 200,
  });
  const text = 'a'.repeat(28) + '!';
  const entry = {
    type: 'text',
    text,
    prevCyclic() {
      return this;
    },
    nextCyclic() {
      return this;
    },
  };
  const matches = [];
  Object.assign(owner, {
    historySection: {
      _getMenuItems: () => [],
      removeAll() {
        owner.activeHistoryMenuItems = 0;
      },
    },
    entries: { last: () => entry },
    _addEntry(item) {
      matches.push(item);
      this.activeHistoryMenuItems++;
      item.menuItem = { label: { set_text: noop } };
    },
    _truncated: (value) => value,
    _updateCandidateNumbers: noop,
  });
  entry.list = owner.entries;
  context.owner = owner;
  vm.runInContext("owner.populateSearchResults('(a+)+$')", context, {
    timeout: 200,
  });
  assert.equal(matches.length, 0);
  entry.text = 'A literal (a+)+$ example';
  vm.runInContext("owner.populateSearchResults('(a+)+$')", context, {
    timeout: 200,
  });
  assert.equal(matches.length, 1);
});

test('private mode excludes hidden candidates and blocks every paste or copy entry point', () => {
  let commands = 0;
  const [owner] = instance(
    [
      '_visiblePasteCandidates',
      '_activatePasteEntry',
      '_copyPasteEntry',
      '_quickPaste',
      '_quickPasteCommand',
    ],
    {
      PRIVATE_MODE: true,
      runCommand: () => commands++,
    },
  );
  owner.historySection = {
    _getMenuItems: () => [{ entry: { kind: 'command' } }],
  };
  assert.equal(owner._visiblePasteCandidates().length, 0);
  for (const entry of [
    { type: 1, text: 'hidden' },
    { type: 1, pasteSetItem: true, kind: 'command', command: 'must not run' },
  ]) {
    owner._activatePasteEntry(entry);
    owner._copyPasteEntry(entry);
    owner._quickPaste(entry);
    owner._quickPasteCommand(entry);
  }
  assert.equal(commands, 0);
});

test('a privacy transition cancels a pending text paste before keyboard injection', () => {
  for (const change of ['private', 'epoch']) {
    const timers = [],
      writes = [],
      target = {};
    const [owner, context] = instance(['_quickPaste'], {
      DS: { TYPE_TEXT: 1 },
      global: { display: { focus_window: target } },
      Clipboard: {
        get_text: (_, cb) => cb(null, 'original'),
        set_text: (...args) => writes.push(args),
      },
      St: { ClipboardType: { CLIPBOARD: 1 } },
      GLib: {
        PRIORITY_DEFAULT: 0,
        SOURCE_REMOVE: false,
        timeout_add: (_, ms, cb) => {
          timers.push(cb);
          return timers.length;
        },
      },
    });
    let ended = 0;
    Object.assign(owner, {
      menu: { isOpen: true },
      _quickPasteKeysAreHeld: () => false,
      _endQuickPasteTracking: () => ended++,
      _sendQuickPasteKeys: () => assert.fail('private paste injected'),
    });
    owner._quickPaste({ type: 1, text: 'chosen' });
    if (change === 'private') context.PRIVATE_MODE = true;
    else owner._clipboardQueryEpoch = 1;
    timers[0]();
    assert.equal(ended, 1);
    assert.equal(writes.length, 0);
  }
});

test('history cleanup subscribes independently and honors cleanup policy after metadata or login failures', async () => {
  const start = source.indexOf('  async _prepareHistorySession(');
  const end = source.indexOf('\n  _saveClearedSessionHistory(', start);
  for (const enabled of [false, true])
    for (const failLogin of [false, true]) {
      let logout;
      const context = vm.createContext({
        _: (x) => x,
        SettingsFields: { CLEAR_ON_LOGOUT: 'cleanup' },
        TextDecoder,
        GLib: {
          get_user_cache_dir: () => '/tmp',
          build_filenamev: (x) => x.join('/'),
        },
        Gio: {
          File: {
            new_for_path: () => ({
              load_contents_async(_cancel, done) {
                done(this, {});
              },
              load_contents_finish: () => [
                true,
                new TextEncoder().encode('boot'),
              ],
            }),
          },
          DBus: {
            session: {
              signal_subscribe(...args) {
                logout = args.at(-1);
                return 42;
              },
            },
          },
          DBusSignalFlags: { NONE: 0 },
        },
        LoginManager: {
          getLoginManager: () => ({
            getCurrentSessionProxy: async () => {
              if (failLogin) throw new Error('login unavailable');
              return { Id: 'new-login' };
            },
          }),
        },
        HistorySession: class {
          constructor() {
            throw new Error('metadata unavailable');
          }
        },
      });
      const Owner = vm.runInContext(
        '(class {' + source.slice(start, end) + '})',
        context,
      );
      const owner = new Owner();
      let loggedOut = 0;
      Object.assign(owner, {
        extension: { uuid: 'audit' },
        settings: { get_boolean: () => enabled },
        _showNotification: noop,
        _onSessionOver: () => loggedOut++,
      });
      assert.equal(await owner._prepareHistorySession(), enabled);
      assert.equal(owner._sessionOverSignal, 42);
      logout();
      assert.equal(loggedOut, 1);
    }
});

test('deleting a search result preserves filtering when loading more history', () => {
  const dsContext = vm.createContext({});
  const DS = vm.runInContext(
    fs
      .readFileSync(path.join(root, 'dataStructures.js'), 'utf8')
      .replace(/export /g, '') + '\n({LLNode,LinkedList,TYPE_TEXT})',
    dsContext,
  );
  const [owner] = instance(
    [
      '_removeEntry',
      '_refreshHistoryAfterRemoval',
      'populateSearchResults',
      '_loadMoreScrollRows',
    ],
    {
      DS,
      HISTORY_BATCH_SIZE: 50,
      MAX_VISIBLE_CHARS: 200,
      Store: { deleteTextEntry: noop },
    },
  );
  const entries = new DS.LinkedList();
  for (const [id, text] of [
    [1, 'older'],
    [2, 'match newest'],
  ]) {
    const entry = new DS.LLNode();
    Object.assign(entry, { id, text, type: DS.TYPE_TEXT });
    entries.append(entry);
  }
  let rows = [];
  Object.assign(owner, {
    entries,
    searchEntry: { get_text: () => 'match newest' },
    historySection: {
      _getMenuItems: () => rows.map((entry) => ({ entry })),
      removeAll: () => {
        rows = [];
        owner.activeHistoryMenuItems = 0;
      },
    },
    _updateCandidateNumbers: noop,
    _ensureHistoryRows: () => assert.fail('unfiltered rows restored'),
    _isCrossTabSearch: () => false,
    _truncated: (x) => x,
    _addEntry(entry) {
      rows.push(entry);
      this.activeHistoryMenuItems++;
      entry.menuItem = { label: { set_text: noop }, destroy: noop };
    },
  });
  const removed = entries.last();
  owner._removeEntry(removed, true, false);
  assert.equal(rows.length, 0);
  owner._loadMoreScrollRows('history');
  assert.equal(rows.length, 0);
  owner.populateSearchResults('match newest');
  assert.equal(rows.length, 0);
  owner._removeEntry(entries.last(), true, false);
  owner._loadMoreScrollRows('history');
  assert.equal(rows.length, 0);
});

test('pruning multiple history entries refreshes the filtered view only once', () => {
  const { owner, context, copy } = historyFixture();
  for (let i = 0; i < 20; i++) copy('entry ' + i);
  let refreshes = 0;
  owner._refreshHistoryAfterRemoval = () => refreshes++;
  context.MAX_REGISTRY_LENGTH = 1;
  owner._pruneOldestEntries();
  assert.equal(owner.entries.length, 1);
  assert.equal(refreshes, 1);
});

test('copy feedback releases actors, timers and owner references on destroy', () => {
  const { owner, timers, actors } = feedbackFixture();
  owner.show(5);
  assert.equal(timers.size, 2);
  owner.destroy();
  assert.equal(timers.size, 0);
  assert.ok(actors.every((actor) => actor.destroyed));
  assert.equal(owner.icon, null);
  assert.equal(owner.notify, null);
  const count = actors.length;
  owner.destroy();
  owner.show(5);
  assert.equal(actors.length, count);
});

test('indicator retains privacy and paste suppression before invoking feedback', () => {
  const calls = [];
  const [owner, context] = instance(['_highlightCopy'], { COPY_FEEDBACK: 2 });
  owner._copyFeedback = { show: (mode) => calls.push(mode) };
  owner._highlightCopy();
  for (const property of [
    '_destroyed',
    '_quickPasteBusy',
    '_quickPasteRestoring',
  ]) {
    owner[property] = true;
    owner._highlightCopy();
    owner[property] = false;
  }
  context.PRIVATE_MODE = true;
  owner._highlightCopy();
  assert.deepEqual(calls, [2]);
});

test('paste captures application keys before asynchronous clipboard reads', () => {
  const target = {},
    timers = [],
    sent = [];
  let callback;
  const [owner] = instance(['_quickPaste'], {
    DS: { TYPE_TEXT: 1 },
    global: { display: { focus_window: target } },
    St: { ClipboardType: { CLIPBOARD: 1 } },
    Clipboard: { get_text: (_, cb) => (callback = cb), set_text: noop },
    GLib: {
      PRIORITY_DEFAULT: 0,
      SOURCE_REMOVE: false,
      timeout_add: (_, ms, fn) => {
        timers.push(fn);
        return timers.length;
      },
    },
  });
  let selected = { keyval: 118, modifiers: 1, custom: true };
  Object.assign(owner, {
    menu: { isOpen: true },
    _capturePasteShortcut: () => ({ ...selected }),
    _quickPasteKeysAreHeld: () => false,
    _suspendQuickPasteInput: noop,
    _sendQuickPasteKeys: (close, shortcut) => sent.push(shortcut),
    _endQuickPasteTracking: noop,
  });
  owner._quickPaste({ type: 1, text: 'text' });
  selected = { keyval: 121, modifiers: 1, custom: true };
  callback(null, 'original');
  timers[0]();
  assert.equal(sent[0].keyval, 118);
});

test('command output uses the application keys captured before execution', async () => {
  const { owner, resolve, paste } = commandFixture();
  owner._capturePasteShortcut = () => ({
    keyval: 121,
    modifiers: 1,
    custom: true,
  });
  owner._quickPasteCommand({ command: 'date' });
  owner._capturePasteShortcut = () => ({
    keyval: 118,
    modifiers: 5,
    custom: true,
  });
  resolve('generated');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(paste[0][1].pasteShortcut.keyval, 121);
});

for (const phase of [
  'release',
  'write',
  'inject',
  'inject-after-image',
  'restore',
  'resume',
]) {
  test(`quick paste releases paste state after a ${phase} failure`, () => {
    const writes = [],
      timers = [],
      notifications = [],
      target = {};
    let resumed = false;
    const [owner] = instance(
      [
        '_quickPaste',
        '_finishQuickPaste',
        '_endQuickPasteTracking',
        '_sendQuickPasteKeys',
      ],
      {
        DS: { TYPE_TEXT: 1 },
        global: { display: { focus_window: target } },
        St: { ClipboardType: { CLIPBOARD: 1 } },
        Clipboard: {
          get_text: (_, cb) =>
            cb(null, phase === 'inject-after-image' ? null : 'original'),
          set_text: (_, text) => {
            writes.push(text);
            if (
              (phase === 'write' && text === 'chosen') ||
              (phase === 'restore' && text === 'original')
            )
              throw Error(phase);
          },
        },
        GLib: {
          PRIORITY_DEFAULT: 0,
          SOURCE_REMOVE: false,
          timeout_add: (_, ms, fn) => {
            timers.push(fn);
            return timers.length;
          },
        },
      },
    );
    Object.assign(owner, {
      menu: { isOpen: true },
      _quickPasteKeysAreHeld: () => false,
      _suspendQuickPasteInput: () => {
        if (phase === 'release') throw Error(phase);
      },
      _resumeQuickPasteInput: () => {
        if (phase === 'resume' && !resumed) {
          resumed = true;
          throw Error(phase);
        }
        resumed = true;
      },
      _sendPostPasteAction: () =>
        assert.fail('Post-paste key sent after restoration failure'),
      _keepMenuOpen: phase === 'restore' || phase === 'resume',
      _sendKeyCodes: () => {
        if (phase.startsWith('inject')) throw Error(phase);
      },
      _queryClipboard: () => assert.equal(phase, 'inject-after-image'),
      _moveEntryFirst: () => assert.fail('Failed paste promoted history'),
      _setCurrentClipboardEntry: () =>
        assert.fail('Failed paste kept clipboard'),
      _showNotification: (...args) => notifications.push(args),
    });
    owner._quickPaste({ type: 1, text: 'chosen' }, { commitSelection: true });
    timers.shift()();
    if (phase === 'restore' || phase === 'resume') {
      timers.shift()();
      timers.shift()();
    }
    assert.deepEqual(
      writes,
      phase === 'release'
        ? []
        : phase === 'inject-after-image'
          ? ['chosen']
          : ['chosen', 'original'],
    );
    assert.equal(resumed, true);
    assert.equal(owner._quickPasteRestoring, false);
    assert.equal(owner._quickPasteBusy, false);
    assert.equal(owner._quickPasteState, undefined);
    assert.equal(timers.length, 0);
    assert.deepEqual(notifications, [['Could not paste', phase]]);
  });
}

test('key release timeout clears stale keys and allows the next paste', () => {
  const timers = [],
    notices = [],
    writes = [];
  const display = { focus_window: {} };
  const [owner] = instance(
    ['_quickPaste', '_finishQuickPaste', '_endQuickPasteTracking'],
    {
      DS: { TYPE_TEXT: 1 },
      global: { display },
      St: { ClipboardType: { CLIPBOARD: 1 } },
      Clipboard: {
        get_text: (_, cb) => cb(null, 'original'),
        set_text: (_, text) => writes.push(text),
      },
      GLib: {
        PRIORITY_DEFAULT: 0,
        SOURCE_CONTINUE: true,
        SOURCE_REMOVE: false,
        timeout_add: (_, ms, fn) => timers.push(fn),
      },
    },
  );
  Object.assign(owner, {
    menu: { isOpen: true },
    _quickPasteKeysHeld: new Set([10]),
    _quickPasteKeysAreHeld: () => owner._quickPasteKeysHeld.size > 0,
    _sendQuickPasteKeys: noop,
    _suspendQuickPasteInput: noop,
    _resumeQuickPasteInput: noop,
    _showNotification: (...args) => notices.push(args),
  });
  const item = { type: 1, text: 'chosen' };
  owner._quickPaste(item);
  const tick = timers.shift();
  for (let i = 0; i < 79; i++) assert.equal(tick(), true);
  assert.equal(tick(), false);
  assert.equal(owner._quickPasteKeysHeld.size, 0);
  assert.equal(owner._quickPasteBusy, false);
  assert.equal(owner._quickPasteTimer, undefined);
  assert.deepEqual(writes, []);
  assert.match(notices[0][1], /Timed out/);

  owner._quickPasteKeysHeld.add(11);
  owner._quickPaste(item);
  display.focus_window = {};
  assert.equal(timers.shift()(), false);
  assert.equal(owner._quickPasteKeysHeld.size, 0);
  assert.equal(notices.length, 1);
  owner._quickPaste(item);
  timers.shift()();
  timers.shift()();
  assert.deepEqual(writes, ['chosen', 'original']);
});

test('a failed search redraw does not drop a pending clipboard copy', () => {
  const [owner] = instance(['_endQuickPasteTracking']);
  let recorded = false;
  Object.assign(owner, {
    _quickPasteBusy: true,
    _pendingGeneratedRender: true,
    _pendingClipboardCopy: true,
    _onGeneratedTabsChanged: () => {
      throw Error('redraw failed');
    },
    _queryClipboard: (external) => {
      recorded = external;
    },
  });
  assert.throws(() => owner._endQuickPasteTracking(), /redraw failed/);
  assert.equal(recorded, true);
  assert.equal(owner._quickPasteBusy, false);
  assert.equal(owner._pendingClipboardCopy, false);
});

test('automatic key injection releases every attempted key after press or release errors', () => {
  for (const failState of [0, 1]) {
    const sent = [];
    const [owner] = instance(['_sendKeyCodes', '_sendQuickPasteKeys'], {
      GLib: { get_monotonic_time: () => 1 },
      Clutter: { KeyState: { PRESSED: 1, RELEASED: 0 } },
      VirtualKeyboard: () => ({
        notify_key(time, code, state) {
          sent.push([code, state]);
          if (code === 47 && state === failState) throw new Error('injection');
        },
      }),
    });
    assert.throws(() =>
      owner._sendQuickPasteKeys(false, { custom: false, modifiers: 5 }),
    );
    assert.deepEqual(sent.slice(-3), [
      [47, 0],
      [42, 0],
      [29, 0],
    ]);
  }
});

test('failed post-paste action clears busy state and restores the panel grab', () => {
  const [owner] = instance(
    ['_sendPostPasteAction', '_sendKeyCodes', '_endQuickPasteTracking'],
    {
      GLib: { get_monotonic_time: () => 1 },
      Clutter: { KeyState: { PRESSED: 1, RELEASED: 0 } },
      VirtualKeyboard: () => ({
        notify_key() {
          throw new Error('injection');
        },
      }),
    },
  );
  let resumed = false,
    notified = false;
  owner._suspendQuickPasteInput = () => {};
  owner._resumeQuickPasteInput = () => {
    resumed = true;
  };
  owner._showNotification = () => {
    notified = true;
  };
  owner._sendPostPasteAction('tab');
  assert.equal(owner._quickPasteBusy, false);
  assert.equal(resumed, true);
  assert.equal(notified, true);
});

test('history selection alone checks log compaction after recording the move', () => {
  const calls = [];
  const [owner] = instance(['_moveEntryFirst'], {
    Store: {
      moveEntryToEnd: (id) => calls.push(['move', id]),
      maybePerformLogCompaction: (build) => calls.push(['compact', build()]),
    },
  });
  const entry = { diskId: 7, menuItem: {} };
  owner.historySection = { moveMenuItem: () => {} };
  owner._updateCandidateNumbers = () => {};
  owner.entries = { append: () => calls.push(['memory']) };
  owner._currentStateBuilder = () => 'current';
  owner._moveEntryFirst(entry);
  assert.deepEqual(calls, [['memory'], ['move', 7], ['compact', 'current']]);
});

test('oversized copied text is rejected before history or storage mutation', () => {
  const [owner] = instance(['_processClipboardContent'], { MAX_BYTES: 4 });
  let cleared = false,
    notified = false;
  owner._clearCurrentClipboardEntry = () => {
    cleared = true;
  };
  owner._showNotification = () => {
    notified = true;
  };
  assert.equal(owner._processClipboardContent('oversized', true), undefined);
  assert.equal(cleared, true);
  assert.equal(notified, true);
});

test('deleting a row while a new clipboard owner is being read leaves the clipboard alone', () => {
  let changed;
  const selection = {
    connect(_signal, callback) {
      changed = callback;
      return 1;
    },
  };
  const [owner] = instance(
    [
      '_setupSelectionChangeListener',
      '_deleteEntryAndRestoreLatest',
      '_clearCurrentClipboardEntry',
    ],
    {
      GLib: { get_monotonic_time: () => 1 },
      Shell: {
        Global: {
          get: () => ({
            get_display: () => ({ get_selection: () => selection }),
          }),
        },
      },
      Meta: { SelectionType: { SELECTION_CLIPBOARD: 1 } },
    },
  );
  const old = { text: 'old' };
  owner._currentClipboardEntry = old;
  owner._updateButtonText = noop;
  owner._removeEntry = noop;
  owner._queryClipboard = noop;
  owner._setupSelectionChangeListener();
  changed(selection, 1);
  owner._deleteEntryAndRestoreLatest(old);
  assert.equal(owner._currentClipboardEntry, undefined);
});

test('failed bounded clipboard reads never restore saved history over the clipboard', () => {
  const [owner] = instance(['_queryClipboard'], {
    St: { ClipboardType: { CLIPBOARD: 1 } },
  });
  owner.entries = { last: () => ({ text: 'saved' }) };
  owner._readClipboard = (type, callback) =>
    callback(null, null, new Error('limit'));
  owner._currentClipboardEntry = owner.entries.last();
  owner._clearCurrentClipboardEntry = (reset) => {
    assert.equal(reset, false);
    owner._currentClipboardEntry = undefined;
  };
  owner._setCurrentClipboardEntry = () => assert.fail('clipboard replaced');
  owner._processClipboardContent = () =>
    assert.fail('failed read became history');
  owner._queryClipboard(true, true);
  assert.equal(owner._currentClipboardEntry, undefined);
});

for (const failsDuringSetup of [false, true]) {
  test(`clipboard read failure ${failsDuringSetup ? 'during setup' : 'after setup'} releases paste state`, () => {
    const [owner] = instance(['_quickPaste', '_endQuickPasteTracking'], {
      DS: { TYPE_TEXT: 1 },
      St: { ClipboardType: { CLIPBOARD: 1 } },
      global: { display: { focus_window: {} } },
    });
    owner._quickPasteKeysHeld = new Set([10]);
    owner.menu = { isOpen: true };
    owner._readClipboard = (_type, callback, options) => {
      assert.equal(options.requireRestorableText, true);
      const error = new Error('read failed');
      if (failsDuringSetup) throw error;
      callback(null, null, error);
    };
    let notified = false;
    owner._showNotification = () => {
      notified = true;
    };
    owner._quickPaste({ type: 1, text: 'candidate' });
    assert.equal(owner._quickPasteBusy, false);
    assert.equal(notified, true);
    assert.equal(owner._quickPasteKeysHeld.size, 0);
  });
}

test('new clipboard reads cancel superseded requests without losing the current request', async () => {
  const reads = [];
  const [owner] = instance(['_readClipboard'], {
    readClipboardText: () => {
      let reject, resolve;
      const promise = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      });
      const reading = {
        promise,
        resolve,
        cancel: () => reject(new Error('cancelled')),
      };
      reads.push(reading);
      return reading;
    },
    St: { ClipboardType: { CLIPBOARD: 1 } },
    Meta: { SelectionType: { SELECTION_CLIPBOARD: 1, SELECTION_PRIMARY: 2 } },
  });
  const responses = [];
  owner._readClipboard(1, (unused, text, error) =>
    responses.push(error ? 'cancelled' : text),
  );
  owner._readClipboard(1, (unused, text, error) =>
    responses.push(error ? 'cancelled' : text),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(responses, ['cancelled']);
  assert.equal(owner._clipboardReadByType.get(1), reads[1]);
  reads[1].resolve('latest');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(responses, ['cancelled', 'latest']);
  assert.equal(owner._clipboardReads.size, 0);
  assert.equal(owner._clipboardReadByType.size, 0);
});

test('previewed command paste waits for and reuses the displayed result without executing again', async () => {
  const target = {};
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  const [owner] = instance(['_quickPasteCommand', '_endQuickPasteTracking'], {
    global: { display: { focus_window: target } },
    runCommand: () => assert.fail('preview command ran twice'),
  });
  const pasted = [];
  owner._quickPasteKeysHeld = new Set([10]);
  owner.menu = { isOpen: true };
  owner._commandPreviews = { request: () => ({ promise, cancel() {} }) };
  owner._quickPaste = (entry) => {
    assert.equal(owner._quickPasteKeysHeld.has(10), true);
    pasted.push(entry.text);
  };
  const entry = {
    id: 'a',
    previewOnOpen: true,
    kind: 'command',
    command: 'random',
  };
  owner._quickPasteCommand(entry);
  assert.equal(owner._quickPasteBusy, true);
  resolve('visible random value');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(pasted, ['visible random value']);
  owner._quickPasteCommand(entry);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(pasted, ['visible random value', 'visible random value']);
});

test('missing or failed previews never silently run the command on paste', async () => {
  const [owner] = instance(['_quickPasteCommand', '_endQuickPasteTracking'], {
    global: { display: { focus_window: {} } },
    runCommand: () => assert.fail('preview command reran'),
  });
  owner.menu = { isOpen: true };
  let errors = 0;
  owner._showNotification = () => errors++;
  owner._quickPaste = () => assert.fail('failed preview pasted');
  owner._commandPreviews = { request: () => null };
  const entry = {
    id: 'a',
    previewOnOpen: true,
    kind: 'command',
    command: 'bad',
  };
  owner._quickPasteCommand(entry);
  assert.equal(owner._quickPasteBusy, false);
  owner._commandPreviews = {
    request: () => ({ promise: Promise.reject(Error('failed')), cancel() {} }),
  };
  owner._quickPasteCommand(entry);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(owner._quickPasteBusy, false);
  assert.equal(errors, 2);
});

test('a reused insertion line is raised above the panel after reopening', () => {
  const { owner, rows, actors, menuActor, uiGroup } = insertionFixture();
  owner._showPasteInsertionLine(rows[0], true);
  const line = owner._pasteInsertionLine;
  owner._clearPasteDropHighlight();
  uiGroup.set_child_above_sibling(menuActor, null);
  assert.ok(actors.indexOf(line) < actors.indexOf(menuActor));
  owner._showPasteInsertionLine(rows[1], false);
  assert.equal(owner._pasteInsertionLine, line);
  assert.equal(line.visible, true);
  assert.ok(actors.indexOf(line) > actors.indexOf(menuActor));
});

test('dragged command items retain their preview opt-in', () => {
  const [owner] = instance(['_makePasteItemDraggable'], {
    DND: { makeDraggable: () => ({ connectObject: () => {} }) },
  });
  const row = {
    entry: {
      id: 'command',
      kind: 'command',
      command: 'date',
      previewOnOpen: true,
      sourceSetId: 'set',
    },
  };
  owner._makePasteItemDraggable(row);
  assert.equal(row.getPasteDragContent().previewOnOpen, true);
});

test('delete confirmations preserve the panel and focus the next surviving candidate', () => {
  const rows = [
    { entry: { id: 'a' } },
    { entry: { id: 'b' } },
    { entry: { id: 'c' } },
  ];
  let closed, action, focus;
  const [owner] = instance(['_confirmPanelAction', '_openPanelModal'], {
    Shell: { ActionMode: { POPUP: 1 } },
    openConfirmDialog: (title, message, detail, accept, cancel, callback) => {
      action = callback;
      return {
        connectObject: (signal, fn) => {
          assert.equal(signal, 'closed');
          closed = fn;
        },
      };
    },
    global: {
      stage: {
        set_key_focus: (actor) => {
          focus = actor;
        },
      },
    },
  });
  owner.menu = { isOpen: true };
  owner.searchEntry = {};
  owner._visiblePasteCandidates = () => rows;
  owner._focusedHistoryCandidate = () => rows[1];
  owner._confirmPanelAction(
    'Delete?',
    'item',
    'detail',
    'Delete',
    'Cancel',
    () => rows.splice(1, 1),
    'b',
  );
  assert.equal(owner.menu.isOpen, true);
  action();
  closed();
  assert.equal(focus.entry.id, 'c');
  assert.equal(owner.menu.isOpen, true);
});

test('cancelled confirmations retain the candidate and disabling prevents focus restoration', () => {
  const row = { entry: { id: 'a' } };
  let closed,
    focus,
    opens = 0;
  const [owner] = instance(['_confirmPanelAction', '_openPanelModal'], {
    Shell: { ActionMode: { POPUP: 1 } },
    openConfirmDialog: () => {
      opens++;
      return {
        connectObject: (signal, fn) => {
          closed = fn;
        },
      };
    },
    global: {
      stage: {
        set_key_focus: (actor) => {
          focus = actor;
        },
      },
    },
  });
  owner.menu = { isOpen: true };
  owner.searchEntry = {};
  owner._visiblePasteCandidates = () => [row];
  owner._focusedHistoryCandidate = () => row;
  owner._confirmPanelAction('', '', '', '', '', () =>
    assert.fail('cancel deleted'),
  );
  closed();
  assert.equal(focus, row);
  focus = null;
  owner._destroyed = true;
  closed();
  assert.equal(focus, null);
  owner._confirmPanelAction('', '', '', '', '', () => {});
  assert.equal(opens, 1);
});

test('confirmation blocks only its own close handler temporarily and cancels deferred panel focus', () => {
  let blocked = false,
    removed = false;
  const layout = {};
  const [owner] = instance(['_confirmPanelAction', '_openPanelModal'], {
    Main: { layoutManager: layout },
    GObject: {
      signal_handler_block: (object, id) => {
        assert.equal(object, layout);
        assert.equal(id, 7);
        blocked = true;
      },
      signal_handler_is_connected: () => true,
      signal_handler_unblock: () => {
        blocked = false;
      },
    },
    GLib: {
      Source: {
        remove: (id) => {
          assert.equal(id, 42);
          removed = true;
        },
      },
    },
    openConfirmDialog: () => {
      assert.equal(blocked, true);
      assert.equal(removed, true);
      throw Error('open failure');
    },
  });
  owner.menu = { isOpen: true, _systemModalOpenedId: 7 };
  owner._initialFocusCallbackId = 42;
  owner._visiblePasteCandidates = () => [];
  owner._focusedHistoryCandidate = () => null;
  assert.throws(
    () => owner._confirmPanelAction('', '', '', '', '', () => {}),
    /open failure/,
  );
  assert.equal(blocked, false);
  assert.equal(owner._initialFocusCallbackId, undefined);
});

test('a wide retained panel stays behind the modal and returns to the front afterward', () => {
  const operations = [];
  let closed;
  const panel = { get_parent: () => parent },
    modal = { get_parent: () => parent };
  const parent = {
    set_child_below_sibling: (a, b) => operations.push(['below', a, b]),
    set_child_above_sibling: (a, b) => operations.push(['above', a, b]),
  };
  const [owner] = instance(['_confirmPanelAction', '_openPanelModal'], {
    Main: { layoutManager: { modalDialogGroup: modal } },
    openConfirmDialog: () => ({
      connectObject: (signal, fn) => {
        closed = fn;
      },
    }),
    global: { stage: { set_key_focus: () => {} } },
  });
  owner.menu = { isOpen: true, actor: panel };
  owner.searchEntry = {};
  owner._visiblePasteCandidates = () => [];
  owner._focusedHistoryCandidate = () => null;
  owner._confirmPanelAction('', '', '', '', '', () => {});
  assert.deepEqual(operations, [['below', panel, modal]]);
  closed();
  assert.deepEqual(operations[1], ['above', panel, null]);
});

test('paused automatic previews still allow explicit command execution and paste', async () => {
  const { owner, resolve, paste, launches } = commandFixture();
  owner._previewsPaused = true;
  owner._commandPreviews = {
    request: () => assert.fail('paused preview cache used'),
  };
  owner._quickPasteCommand({
    id: 'preview',
    previewOnOpen: true,
    command: 'date',
  });
  assert.equal(launches.length, 1);
  resolve('manual output');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(paste[0][0].text, 'manual output');
});

test('pausing cancels selected previews and clears the cache but preserves explicit runs', () => {
  const [owner] = instance(['_updatePreviewPauseState']);
  let cancelled = 0,
    cleared = 0,
    rendered = 0;
  owner._previewsPaused = true;
  owner._pasteSets = {};
  owner._cancelPasteCommand = () => cancelled++;
  owner._commandPreviews = { clear: () => cleared++ };
  owner._renderPasteSets = () => rendered++;
  owner._pasteCommandRun = { preview: true };
  owner._updatePreviewPauseState();
  assert.deepEqual([cancelled, cleared, rendered], [1, 1, 1]);
  owner._pasteCommandRun = {};
  owner._updatePreviewPauseState();
  assert.deepEqual([cancelled, cleared, rendered], [1, 2, 2]);
  owner._previewsPaused = false;
  owner._updatePreviewPauseState();
  assert.deepEqual([cancelled, cleared, rendered], [1, 2, 3]);
});

test('paused preview rows replace old output with an explicit paused message', () => {
  const [owner] = instance(['_updateCommandPreviewRow']);
  owner._previewsPaused = true;
  owner._commandPreviews = {
    get: () => ({ state: 'ready', text: 'old output' }),
  };
  owner._setCandidateAccessibleName = () => {};
  const row = { entry: {}, previewLabel: {} };
  owner._updateCommandPreviewRow(row);
  assert.equal(row.previewLabel.text, 'Automatic previews paused');
});

test('preview pause takes effect before startup connects settings signals', () => {
  const [owner] = instance(['_togglePreviewPause'], {
    SettingsFields: { PAUSE_COMMAND_PREVIEWS: 'pause' },
  });
  let stored = false,
    applied = 0,
    synced = 0;
  owner._previewsPaused = false;
  owner.settings = {
    get_boolean: () => stored,
    set_boolean: (key, value) => {
      assert.equal(key, 'pause');
      stored = value;
      return true;
    },
  };
  owner._updatePreviewPauseState = () => applied++;
  owner._syncModeButtons = () => synced++;
  owner._togglePreviewPause();
  assert.equal(stored, true);
  assert.equal(owner._previewsPaused, true);
  assert.deepEqual([applied, synced], [1, 1]);
  owner._togglePreviewPause();
  assert.equal(owner._previewsPaused, false);
  assert.deepEqual([applied, synced], [2, 2]);
});

test('pausing while a preview is selected aborts its pending paste quietly', async () => {
  let reject;
  const promise = new Promise((resolve, no) => {
    reject = no;
  });
  const [owner] = instance(
    [
      '_quickPasteCommand',
      '_cancelPasteCommand',
      '_endQuickPasteTracking',
      '_updatePreviewPauseState',
    ],
    {
      global: { display: { focus_window: {} } },
      runCommand: () => assert.fail('preview reran'),
    },
  );
  owner.menu = { isOpen: true };
  owner._commandPreviews = {
    request: () => ({ promise, cancel() {} }),
    clear: () => reject(Error('cancelled')),
  };
  owner._quickPaste = () => assert.fail('cancelled preview pasted');
  owner._showNotification = () =>
    assert.fail('intentional pause reported as failure');
  owner._quickPasteCommand({
    id: 'slow',
    command: 'slow',
    previewOnOpen: true,
  });
  assert.equal(owner._pasteCommandRun.preview, true);
  owner._previewsPaused = true;
  owner._updatePreviewPauseState();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(owner._pasteCommandRun, undefined);
  assert.equal(owner._quickPasteBusy, false);
});

test('Ctrl+F toggles search and restores a recreated candidate by source and id', () => {
  let focus;
  const entry = {};
  const sameIdOtherTab = {
    entry: { id: 'same', pasteSetItem: true, sourceSetId: 'other' },
  };
  const previous = {
    entry: { id: 'same', pasteSetItem: true, sourceSetId: 'wanted' },
  };
  const [owner, context] = instance(['_handleSearchToggleKeyEvent'], {
    global: {
      stage: {
        get_key_focus: () => focus,
        set_key_focus: (value) => {
          focus = value;
        },
      },
    },
    modifierBits: (bits) => bits,
    Clutter: { ModifierType: {}, KEY_f: 102, KEY_F: 70 },
    GLib: { Source: { remove: (id) => assert.equal(id, 123) } },
  });
  Object.assign(owner, {
    menu: { isOpen: true },
    searchEntry: { clutter_text: entry },
    _isSearchActor: (actor) => actor === entry,
    _visiblePasteCandidates: () => [sameIdOtherTab, previous],
    _searchReturnCandidate: { id: 'same', source: 'wanted' },
    _initialFocusCallbackId: 123,
  });
  focus = previous;
  const event = { get_state: () => 1, get_key_symbol: () => 102 };
  assert.equal(owner._handleSearchToggleKeyEvent(event), true);
  assert.equal(focus, entry);
  assert.equal(owner._initialFocusCallbackId, undefined);
  assert.equal(owner._handleSearchToggleKeyEvent(event), true);
  assert.equal(focus, previous);
  focus = entry;
  owner._searchReturnCandidate = { id: 'removed', source: 'wanted' };
  owner._handleSearchToggleKeyEvent(event);
  assert.equal(focus, sameIdOtherTab);
  focus = entry;
  owner._visiblePasteCandidates = () => [];
  owner._handleSearchToggleKeyEvent(event);
  assert.equal(focus, entry);
});

test('Ctrl+F ignores other modifiers and keys, closed panels, and active pastes', () => {
  let focused = 0;
  const [owner] = instance(['_handleSearchToggleKeyEvent'], {
    global: {
      stage: { get_key_focus: () => null, set_key_focus: () => focused++ },
    },
    modifierBits: (bits) => bits,
    Clutter: { ModifierType: {}, KEY_f: 102, KEY_F: 70 },
  });
  Object.assign(owner, {
    menu: { isOpen: true },
    searchEntry: { clutter_text: {} },
    _isSearchActor: () => false,
  });
  for (const bits of [0, 3, 5, 9])
    assert.equal(
      owner._handleSearchToggleKeyEvent({
        get_state: () => bits,
        get_key_symbol: () => 102,
      }),
      false,
    );
  assert.equal(
    owner._handleSearchToggleKeyEvent({
      get_state: () => 1,
      get_key_symbol: () => 103,
    }),
    false,
  );
  owner.menu.isOpen = false;
  assert.equal(
    owner._handleSearchToggleKeyEvent({
      get_state: () => 1,
      get_key_symbol: () => 102,
    }),
    false,
  );
  owner.menu.isOpen = true;
  owner._quickPasteBusy = true;
  assert.equal(
    owner._handleSearchToggleKeyEvent({
      get_state: () => 1,
      get_key_symbol: () => 102,
    }),
    false,
  );
  assert.equal(focused, 0);
  owner._quickPasteBusy = false;
  assert.equal(
    owner._handleSearchToggleKeyEvent({
      get_state: () => 1,
      get_key_symbol: () => 70,
    }),
    true,
  );
  assert.equal(focused, 1);
});

test('history capacity reserves archive bytes and record overhead', () => {
  const { owner, context, copy } = historyFixture();
  copy('old');
  copy('new');
  owner._archivedHistoryEntries = { bytes: 4, length: 1 };
  context.MAX_LOG_BYTES = 16; // archive 4+7, one text 3+2
  owner._pruneOldestEntries();
  assert.equal(owner.entries.length, 1);
  assert.equal(owner.entries.last().text, 'new');
  assert.equal(owner._archivedHistoryEntries.bytes, 4);
});

test('missing paste sets fall back to visible history without losing saved search scope', () => {
  const [owner, context] = instance([
    '_isCrossTabSearch',
    '_applyPasteSetVisibility',
  ]);
  Object.assign(owner, {
    _searchAllTabs: true,
    _activePasteTab: 'unavailable',
    searchEntry: { get_text: () => 'server prod' },
    scrollViewMenuSection: { actor: {} },
    _pasteSetContainer: { actor: {} },
    _searchResultsContainer: { actor: {} },
  });
  assert.equal(owner._isCrossTabSearch(), false);
  owner._applyPasteSetVisibility();
  assert.equal(owner.scrollViewMenuSection.actor.visible, true);
  assert.equal(owner._pasteSetContainer.actor.visible, false);
  assert.equal(owner._searchResultsContainer.actor.visible, false);
  assert.equal(owner._searchAllTabs, true);
  context.PRIVATE_MODE = true;
  owner._applyPasteSetVisibility();
  assert.equal(owner.scrollViewMenuSection.actor.visible, false);
  context.PRIVATE_MODE = false;
  owner._pasteSets = { data: { sets: [] } };
  assert.equal(owner._isCrossTabSearch(), true);
});

test('type-to-search forwards the first original key and cancels deferred focus', () => {
  const forwarded = [];
  const removed = [];
  let focus = null;
  const [owner] = instance(['_handleTypeToSearch'], {
    modifierBits: (state) => state,
    Clutter: {
      ModifierType: {},
      KEY_Multi_key: 1000,
      KEY_dead_grave: 1100,
      KEY_dead_currency: 1200,
      ...Object.fromEntries(
        [
          'Kanji',
          'Muhenkan',
          'Henkan_Mode',
          'Romaji',
          'Hiragana',
          'Katakana',
          'Hiragana_Katakana',
          'Zenkaku',
          'Hankaku',
          'Zenkaku_Hankaku',
          'Kana_Lock',
          'Kana_Shift',
          'Eisu_Shift',
          'Eisu_toggle',
          'Hangul',
        ].map((name, index) => [`KEY_${name}`, 2000 + index]),
      ),
    },
    global: {
      stage: {
        get_key_focus: () => focus,
        set_key_focus: (actor) => (focus = actor),
      },
    },
    GLib: { Source: { remove: (id) => removed.push(id) } },
  });
  const text = { event: (event, capture) => forwarded.push([event, capture]) };
  Object.assign(owner, {
    menu: { isOpen: true },
    searchEntry: { clutter_text: text },
    _isSearchActor: (actor) => actor === text,
  });
  for (const [value, bits, symbol] of [
    ['a', 0, 97],
    ['Z', 4, 90],
    ['2', 0, 50],
    ['東', 0, 0x1006771],
    ['é', 0, 233],
    ['', 0, 1000],
    ['', 0, 1100],
    ...Array.from({ length: 15 }, (_, index) => ['', 0, 2000 + index]),
    ['', 2, 2003],
  ]) {
    focus = null;
    owner._initialFocusCallbackId = 42;
    const event = {
      get_state: () => bits,
      get_key_unicode: () => value,
      get_key_symbol: () => symbol,
    };
    assert.equal(owner._handleTypeToSearch(event), true);
    assert.equal(focus, text);
    assert.equal(forwarded.at(-1)[0], event);
    assert.equal(forwarded.at(-1)[1], false);
    assert.equal(owner._initialFocusCallbackId, undefined);
  }
  assert.equal(removed.length, 23);
});

test('type-to-search leaves shortcuts, existing input, and inactive panels alone', () => {
  let searchFocused = false;
  const [owner, context] = instance(['_handleTypeToSearch'], {
    modifierBits: (state) => state,
    Clutter: {
      ModifierType: {},
      KEY_Multi_key: 1000,
      KEY_dead_grave: 1100,
      KEY_dead_currency: 1200,
      ...Object.fromEntries(
        [
          'Kanji',
          'Muhenkan',
          'Henkan_Mode',
          'Romaji',
          'Hiragana',
          'Katakana',
          'Hiragana_Katakana',
          'Zenkaku',
          'Hankaku',
          'Zenkaku_Hankaku',
          'Kana_Lock',
          'Kana_Shift',
          'Eisu_Shift',
          'Eisu_toggle',
          'Hangul',
        ].map((name, index) => [`KEY_${name}`, 2000 + index]),
      ),
    },
    global: {
      stage: {
        get_key_focus: () => null,
        set_key_focus: () => assert.fail('unexpected focus'),
      },
    },
  });
  Object.assign(owner, {
    menu: { isOpen: true },
    _isSearchActor: () => searchFocused,
  });
  const event = (value, bits = 0, symbol = 97) => ({
    get_state: () => bits,
    get_key_unicode: () => value,
    get_key_symbol: () => symbol,
  });
  for (const value of [' ', '/', '!', '\n', ''])
    assert.equal(owner._handleTypeToSearch(event(value)), false);
  for (const bits of [1, 2, 8, 5, 12])
    assert.equal(owner._handleTypeToSearch(event('a', bits)), false);
  assert.equal(owner._handleTypeToSearch(event('', 1, 32)), false);
  for (const field of ['_destroyed', '_quickPasteBusy']) {
    owner[field] = true;
    assert.equal(owner._handleTypeToSearch(event('a')), false);
    assert.equal(owner._handleTypeToSearch(event('', 0, 2001)), false);
    owner[field] = false;
  }
  owner.menu.isOpen = false;
  assert.equal(owner._handleTypeToSearch(event('a')), false);
  owner.menu.isOpen = true;
  searchFocused = true;
  assert.equal(owner._handleTypeToSearch(event('a')), false);
  assert.equal(owner._handleTypeToSearch(event('', 0, 2001)), false);
  searchFocused = false;
  context.PRIVATE_MODE = true;
  assert.equal(owner._handleTypeToSearch(event('a')), false);
  assert.equal(owner._handleTypeToSearch(event('', 0, 2001)), false);
});

test('emptying a set confirms the captured tab and rejects generated tabs', () => {
  const [owner] = instance(['_removeAll']);
  const cleared = [];
  let accept;
  let confirmations = 0;
  Object.assign(owner, {
    _activePasteTab: 'one',
    _pasteSets: {
      data: {
        sets: [
          { id: 'one', name: 'One' },
          { id: 'two', name: 'Two' },
          { id: 'generated', name: 'Generated', kind: 'generated' },
        ],
      },
      clear: (id) => cleared.push(id),
    },
    _confirmPanelAction: (...args) => {
      confirmations++;
      accept = args[5];
    },
    _changePasteSet: (change) => change(),
  });
  owner._removeAll();
  assert.equal(confirmations, 1);
  assert.deepEqual(cleared, []);
  owner._activePasteTab = 'two';
  accept();
  assert.deepEqual(cleared, ['one']);
  owner._activePasteTab = 'generated';
  owner._removeAll();
  assert.equal(confirmations, 1);
  assert.deepEqual(cleared, ['one']);
});

test('unassigned input and IME keys keep the panel open; Escape explicitly closes it', () => {
  for (const searchFocused of [false, true]) {
    let closes = 0;
    const [owner] = instance(['_captureQuickPasteKey'], {
      modifierBits: (value) => value,
      St: { Button: class {} },
      global: { stage: { get_key_focus: () => null } },
      Clutter: {
        EventType: { KEY_PRESS: 1, KEY_RELEASE: 2 },
        KEY_Escape: 65307,
        EVENT_STOP: true,
        EVENT_PROPAGATE: false,
      },
    });
    Object.assign(owner, {
      menu: { isOpen: true, close: () => closes++ },
      _quickPasteKeysHeld: new Set(),
      _handleCtrlSelectKeyEvent: () => false,
      _handleTypeToSearch: () => false,
      _isSearchActor: () => searchFocused,
    });
    for (const [symbol, bits, unicode] of [
      [65314, 0, ''],
      [65315, 0, ''],
      [65473, 1, ''],
      [119, 1, 'w'],
      [65361, 2, ''],
    ]) {
      assert.equal(
        owner._captureQuickPasteKey({
          type: () => 1,
          get_key_code: () => 100,
          get_state: () => bits,
          get_key_symbol: () => symbol,
          get_key_unicode: () => unicode,
        }),
        false,
      );
      assert.equal(closes, 0);
    }
    assert.equal(
      owner._captureQuickPasteKey({
        type: () => 1,
        get_key_code: () => 9,
        get_state: () => 0,
        get_key_symbol: () => 65307,
      }),
      true,
    );
    assert.equal(closes, 1);
  }
});

test('Up in search selects the visible lower row without rendering or scrolling', () => {
  let focus = 'search',
    preedit = false;
  const [owner] = instance(['_handleSearchLastKeyEvent'], {
    Clutter: { KEY_Up: 1, KEY_KP_Up: 2, ModifierType: {} },
    modifierBits: (state) => state,
    global: { stage: { get_key_focus: () => focus } },
  });
  const row = (y, height = 20) => ({
    mapped: true,
    get_transformed_position: () => [0, y],
    get_transformed_size: () => [100, height],
    grab_key_focus() {
      assert.equal(owner._focusingVisibleSearchTail, true);
      focus = this;
    },
  });
  let rows = [row(-10), row(10), row(30), row(50), row(70)];
  Object.assign(owner, {
    menu: { isOpen: true },
    entries: { length: 1000 },
    searchEntry: { clutter_text: { has_preedit: () => preedit } },
    historyScrollView: {
      get_transformed_position: () => [0, 0],
      get_transformed_size: () => [100, 60],
    },
    _isSearchActor: (actor) => actor === 'search',
    _isCrossTabSearch: () => false,
    _ensureHistoryRows: () => assert.fail('Must not render history'),
    _visiblePasteCandidates: () => rows,
  });
  const event = { get_key_symbol: () => 1, get_state: () => 0 };
  preedit = true;
  assert.equal(owner._handleSearchLastKeyEvent(event), false);
  preedit = false;
  assert.equal(owner._handleSearchLastKeyEvent(event), true);
  assert.equal(focus, rows[3]);
  assert.equal(owner._focusingVisibleSearchTail, false);
  assert.equal(owner._historyRenderLimit, undefined);
  assert.equal(owner._handleSearchLastKeyEvent(event), false);
  focus = 'search';
  rows = [row(-10, 100)];
  assert.equal(owner._handleSearchLastKeyEvent(event), true);
  assert.equal(focus, rows[0]);
  focus = 'search';
  rows = [];
  assert.equal(owner._handleSearchLastKeyEvent(event), true);
  assert.equal(focus, 'search');
  assert.equal(
    owner._handleSearchLastKeyEvent({ ...event, get_state: () => 4 }),
    false,
  );
});

test('Escape is forwarded only to search during preedit, then closes after composition ends', () => {
  const forwarded = [];
  let preedit = true,
    closes = 0,
    searchFocused = true;
  const [owner] = instance(['_captureQuickPasteKey'], {
    Clutter: {
      EventType: { KEY_PRESS: 1, KEY_RELEASE: 2 },
      KEY_Escape: 65307,
      EVENT_STOP: true,
      EVENT_PROPAGATE: false,
    },
    global: { stage: { get_key_focus: () => null } },
  });
  Object.assign(owner, {
    menu: { isOpen: true, close: () => closes++ },
    _quickPasteKeysHeld: new Set(),
    _isSearchActor: () => searchFocused,
    searchEntry: {
      clutter_text: {
        has_preedit: () => preedit,
        event: (event, capture) => forwarded.push([event, capture]),
      },
    },
    _handleCtrlSelectKeyEvent: () => false,
  });
  const event = {
    type: () => 1,
    get_key_code: () => 9,
    get_key_symbol: () => 65307,
  };
  assert.equal(owner._captureQuickPasteKey(event), true);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0][0], event);
  assert.equal(forwarded[0][1], false);
  assert.equal(closes, 0);
  preedit = false;
  assert.equal(owner._captureQuickPasteKey(event), true);
  assert.equal(closes, 1);
  preedit = true;
  searchFocused = false;
  assert.equal(owner._captureQuickPasteKey(event), true);
  assert.equal(closes, 2);
});

test('search editing identifies the candidate containing the action button', () => {
  const button = {};
  const rows = [
    { entry: { id: 'first' }, contains: () => false },
    { entry: { id: 'edited' }, contains: (actor) => actor === button },
  ];
  const [owner] = instance(['_openPasteSetDialog'], {
    global: { stage: { get_key_focus: () => button } },
  });
  let opens = 0;
  let closes = 0;
  let candidateId;
  let closed;
  const dialog = {
    connectObject: (_signal, callback) => {
      closed = callback;
    },
    open: () => {
      opens++;
    },
  };
  owner.menu = {
    isOpen: true,
    close: () => {
      closes++;
    },
  };
  owner.searchEntry = { get_text: () => 'query' };
  owner._visiblePasteCandidates = () => rows;
  owner._openPanelModal = (open, id) => {
    candidateId = id;
    open();
  };
  owner._openPasteSetDialog(dialog);
  assert.equal(candidateId, 'edited');
  assert.equal(opens, 1);
  assert.equal(closes, 0);
  closed();
  assert.equal(owner._pasteSetDialog, undefined);
  owner._openPasteSetDialog(dialog, 'explicit-target');
  assert.equal(candidateId, 'explicit-target');
  closed();
  owner.searchEntry.get_text = () => '';
  owner._openPasteSetDialog(dialog);
  assert.equal(opens, 3);
  assert.equal(closes, 1);
});

test('preview priority follows viewport intersections and respects inactive modes', () => {
  const [owner, context] = instance(['_prioritizeVisiblePreviews']);
  const selected = [];
  const row = (id, y, height = 10, kind = 'command', mapped = true) => ({
    entry: { id, kind },
    mapped,
    get_transformed_position: () => [0, y],
    get_transformed_size: () => [100, height],
  });
  const rows = [
    row('above', 50, 50),
    row('partial-top', 99, 2),
    row('middle', 150),
    row('partial-bottom', 199, 2),
    row('below', 200),
    row('text', 120, 10, 'text'),
    row('hidden', 130, 10, 'command', false),
  ];
  const scroll = {
    mapped: true,
    get_transformed_position: () => [0, 100],
    get_transformed_size: () => [100, 100],
  };
  Object.assign(owner, {
    menu: { isOpen: true },
    _activePasteTab: 'manual',
    _isCrossTabSearch: () => false,
    _commandPreviews: {
      queue: [{}],
      prioritize: (ids) => selected.push(Array.from(ids)),
    },
    _pasteSetScroll: scroll,
    _searchResultsScroll: scroll,
    _pasteSetSection: { _getMenuItems: () => rows },
    _searchResultsSection: { _getMenuItems: () => rows },
  });
  owner._prioritizeVisiblePreviews();
  assert.deepEqual(selected.pop(), ['partial-top', 'middle', 'partial-bottom']);
  owner._isCrossTabSearch = () => true;
  owner._prioritizeVisiblePreviews();
  assert.deepEqual(selected.pop(), ['partial-top', 'middle', 'partial-bottom']);
  owner._previewsPaused = true;
  owner._prioritizeVisiblePreviews();
  assert.equal(selected.length, 0);
  owner._previewsPaused = false;
  context.PRIVATE_MODE = true;
  owner._prioritizeVisiblePreviews();
  assert.equal(selected.length, 0);
  context.PRIVATE_MODE = false;
  owner.menu.isOpen = false;
  owner._prioritizeVisiblePreviews();
  assert.equal(selected.length, 0);
  owner.menu.isOpen = true;
  owner._commandPreviews.queue = [];
  owner._prioritizeVisiblePreviews();
  assert.equal(selected.length, 0);
});

test('preview priority updates coalesce and their idle source is cancelled', () => {
  const pending = [],
    removed = [];
  const [owner] = instance(
    ['_queuePreviewPriorityUpdate', '_cancelPreviewPriorityUpdate'],
    {
      GLib: {
        PRIORITY_DEFAULT_IDLE: 200,
        SOURCE_REMOVE: false,
        idle_add: (_priority, fn) => {
          pending.push(fn);
          return pending.length;
        },
        Source: { remove: (id) => removed.push(id) },
      },
    },
  );
  let updates = 0;
  Object.assign(owner, {
    menu: { isOpen: true },
    _commandPreviews: { queue: [{}] },
    _prioritizeVisiblePreviews: () => updates++,
  });
  owner._queuePreviewPriorityUpdate();
  owner._queuePreviewPriorityUpdate();
  assert.equal(pending.length, 1);
  pending[0]();
  assert.equal(updates, 1);
  assert.equal(owner._previewPriorityIdle, undefined);
  owner._queuePreviewPriorityUpdate();
  owner._cancelPreviewPriorityUpdate();
  owner._cancelPreviewPriorityUpdate();
  assert.deepEqual(removed, [2]);
  assert.equal(owner._previewPriorityIdle, undefined);
  owner.menu.isOpen = false;
  owner._queuePreviewPriorityUpdate();
  assert.equal(pending.length, 2);
});

test('cancelling a confidential switch after leaving the target skips the restore provider', () => {
  const [owner] = instance(['_abortSecretPaste', '_secretTransferLostFocus'], {
    global: { display: { focus_window: {} } },
    GLib: { get_monotonic_time: () => 10 },
  });
  const transfer = { token: 'temporary', client: { owns_window: () => false } };
  const entry = { transfer };
  const state = { keepClipboard: true, original: null };
  const cleared = [];
  Object.assign(owner, {
    _hasClipboardToken: (token) => token === transfer.token,
    _setClipboardText: (text) => cleared.push(text),
    _discardSecretTransfer: (item, stopped) => {
      assert.equal(item, entry);
      assert.equal(stopped, transfer);
    },
    _finishQuickPaste: noop,
    _prepareSecretTransfer: () => assert.fail('Started a restore provider'),
  });
  owner._abortSecretPaste(
    state,
    entry,
    transfer,
    { text: 'old', deadline: 20 },
    {},
  );
  assert.deepEqual(cleared, ['']);
  assert.equal(state.keepClipboard, false);
});
