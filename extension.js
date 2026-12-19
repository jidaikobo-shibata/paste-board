import { SECRET_HINT } from './secretClipboard.js';
import { publishSecret } from './secretTransfer.js';
import { _, format } from './i18n.js';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import Atk from 'gi://Atk';
import * as CheckBox from 'resource:///org/gnome/shell/ui/checkBox.js';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import { ensureActorVisibleInScrollView } from 'resource:///org/gnome/shell/misc/animationUtils.js';

import * as Store from './store.js';
import * as DS from './dataStructures.js';
import { openConfirmDialog, closeConfirmDialog } from './confirmDialog.js';
import { PasteSets } from './pasteSets.js';
import { BackupService } from './backup.js';
import { DiagnosticService } from './clipboardDiagnostics.js';
import { PasteSetDialog, PasteSetTargetDialog } from './pasteSetDialog.js';
import { runCommand } from './commandOutput.js';
import { CommandPreviews, previewSummary } from './commandPreviews.js';
import { GeneratedTabs } from './generatedTabs.js';
import {
  searchTerms,
  matchesSearch,
  newestHistory,
  collectSearchResults,
} from './search.js';
import { CopyFeedback } from './copyFeedback.js';
import {
  readOverrides,
  resolveShortcut,
  sendShortcut,
} from './pasteShortcuts.js';
import { HistorySession } from './historySession.js';
import { MAX_TEXT_BYTES, MAX_LOG_BYTES, textFitsLimit } from './inputLimits.js';
import { isPlainTextTarget, readClipboardText } from './clipboardRead.js';
import { PathExplorer, isPathQuery } from './pathExplorer.js';
import SettingsFields from './settingsFields.js';
import { modifierBits, modifierLabel } from './shortcutModifiers.js';

// Session resources are acquired in enable() and released in disable().
let Clipboard;
let virtualKeyboard;
function VirtualKeyboard() {
  if (!virtualKeyboard)
    virtualKeyboard = Clutter.get_default_backend()
      .get_default_seat()
      .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
  return virtualKeyboard;
}

const SETTING_KEY_TOGGLE_MENU = 'toggle-menu';
const INDICATOR_ICON = 'edit-paste-symbolic';

const HISTORY_BATCH_SIZE = 50;
const MAX_VISIBLE_CHARS = 200;

let MAX_REGISTRY_LENGTH;
let MAX_BYTES;
let WINDOW_WIDTH_PERCENTAGE;
let ENABLE_KEYBINDING;
let PRIVATE_MODE;
let COPY_FEEDBACK;
let CLEAR_ON_LOGOUT;
let MAX_TOPBAR_LENGTH;
let TOPBAR_DISPLAY_MODE; // 0 - only icon, 1 - only clipboard content, 2 - both, 3 - none
let DISABLE_DOWN_ARROW;
let STRIP_TEXT;
let PASTE_ON_SELECTION;
let PROCESS_PRIMARY_SELECTION;

class ClipboardIndicator extends PanelMenu.Button {
  _init(extension) {
    super._init(0, extension.indicatorName, false);

    this.extension = extension;
    this.settings = extension.getSettings();

    this._shortcutsBindingIds = [];

    const hbox = new St.BoxLayout({
      style_class: 'panel-status-menu-box clipboard-indicator-hbox',
    });
    this.icon = new St.Icon({
      gicon: new Gio.FileIcon({
        file: this.extension.dir
          .get_child('icons')
          .get_child('paste-board-symbolic.svg'),
      }),
      style_class: 'system-status-icon clipboard-indicator-icon',
    });
    hbox.add_child(this.icon);
    this._buttonText = new St.Label({
      text: '',
      y_align: Clutter.ActorAlign.CENTER,
    });
    hbox.add_child(this._buttonText);
    this._copyFeedback = new CopyFeedback(
      this.icon,
      this._buttonText,
      this._showNotification.bind(this),
    );
    this._downArrow = PopupMenu.arrowIcon(St.Side.BOTTOM);
    hbox.add_child(this._downArrow);
    this.add_child(hbox);

    this._fetchSettings();
    LoginManager.getLoginManager().connectObject(
      'prepare-for-sleep',
      (_manager, sleeping) => {
        if (sleeping) this._forgetSecrets();
      },
      this,
    );
    this._buildMenu();
    this._updateTopbarLayout();
  }

  destroy() {
    this._destroyed = true;
    for (const [adjustment, handlers] of this._scrollHandlers || [])
      for (const id of handlers) adjustment.disconnect(id);
    this._scrollHandlers?.clear();
    this._syncSecretCountdown();
    this._forgetSecrets?.();
    this._pathExplorer?.stop();
    this._cancelPreviewPriorityUpdate();
    this._diagnosticService?.destroy();
    this._diagnosticService = undefined;
    this._backupService?.destroy();
    this._backupService = undefined;
    this._destroyTabContextMenu();
    this._commandPreviews?.destroy();
    this._generatedTabs?.destroy();
    for (const read of this._clipboardReads || []) read.cancel();
    this._pasteSets?.close().catch((error) => {
      Main.notifyError(_('Could not save paste sets.'), error.message);
    });
    if (this._sessionOverSignal) {
      Gio.DBus.session.signal_unsubscribe(this._sessionOverSignal);
      this._sessionOverSignal = undefined;
    }
    this._stopPasteDragFeedback();
    this._pasteInsertionLine?.destroy();
    this._pasteInsertionLine = undefined;
    this._cancelPasteCommand();
    closeConfirmDialog();
    this._hideModeHint();
    this._pasteSetDialog?.destroy();
    if (this._pasteDragEndTimer) {
      GLib.Source.remove(this._pasteDragEndTimer);
      this._pasteDragEndTimer = undefined;
    }
    this._copyFeedback.destroy();
    this._copyFeedback = undefined;
    this._notifSource?.destroy();
    this._notifSource = undefined;
    if (this._quickPasteInputTimer) {
      GLib.Source.remove(this._quickPasteInputTimer);
      this._quickPasteInputTimer = undefined;
    }
    if (this._quickPasteTimer) {
      GLib.Source.remove(this._quickPasteTimer);
      this._quickPasteTimer = undefined;
    }
    this._finishQuickPaste(false);
    this._disconnectSettings();
    this._unbindShortcuts();
    this._disconnectSelectionListener();

    if (this._initialFocusCallbackId) {
      GLib.Source.remove(this._initialFocusCallbackId);
      this._initialFocusCallbackId = undefined;
    }

    super.destroy();
  }

  _buildMenu() {
    this.searchEntry = new St.Entry({
      name: 'searchEntry',
      style_class: 'search-entry ci-history-search-entry',
      can_focus: true,
      hint_text: _('Search items…'),
      accessible_name: _('Search items in the paste panel'),
      track_hover: true,
      x_expand: true,
      y_expand: false,
      y_align: Clutter.ActorAlign.CENTER,
    });

    const header = new St.BoxLayout({
      style_class: 'ci-search-header',
      x_expand: true,
      x_align: Clutter.ActorAlign.FILL,
    });
    header.add_child(this.searchEntry);
    this._allTabsCheck = new CheckBox.CheckBox(_('All tabs'));
    this._allTabsCheck.x_expand = false;
    this._allTabsCheck.x_align = Clutter.ActorAlign.END;
    this._allTabsCheck.y_align = Clutter.ActorAlign.CENTER;
    this._allTabsCheck.y_expand = false;
    // Shell's checkbox aligns its indicator to the first text line. This
    // single-line header control needs both children centered as one row.
    for (const actor of this._allTabsCheck.get_child().get_children())
      actor.y_align = Clutter.ActorAlign.CENTER;

    this._allTabsCheck.checked = this._searchAllTabs;
    this._allTabsCheck.connectObject(
      'clicked',
      () => {
        const enabled = this._allTabsCheck.checked;
        if (
          !this.settings.set_boolean(SettingsFields.SEARCH_ALL_TABS, enabled)
        ) {
          this._allTabsCheck.checked = this._searchAllTabs;
          return;
        }
        if (enabled !== this._searchAllTabs) {
          this._searchAllTabs = enabled;
          this._onSearchTextChanged();
        }
      },
      this,
    );
    header.add_child(this._allTabsCheck);
    this.menu.box.add_child(header);
    this._activePasteTab = 'history';
    const tabsScroll = new St.ScrollView({
      style_class: 'ci-paste-tabs',
      x_expand: true,
      reactive: true,
    });
    this._tabsScroll = tabsScroll;
    tabsScroll.set_policy(St.PolicyType.NEVER, St.PolicyType.NEVER);
    tabsScroll.connect('notify::allocation', () =>
      this._updatePasteTabScroll(),
    );
    this._tabsBox = new St.BoxLayout({
      style_class: 'ci-paste-tabs-box',
      x_expand: true,
      reactive: true,
    });
    tabsScroll.add_child(this._tabsBox);
    this._makePasteTabSpaceDropTarget(tabsScroll);
    this._makePasteTabSpaceDropTarget(this._tabsBox);
    this.menu.box.add_child(tabsScroll);
    this._pathExplorer = new PathExplorer(this.searchEntry, (text) => {
      this.searchEntry.clutter_text.grab_key_focus();
      this._activatePasteEntry({
        type: DS.TYPE_TEXT,
        pasteSetItem: true,
        preserveWhitespace: true,
        text,
      });
    });
    this.menu.box.add_child(this._pathExplorer.actor);
    this._panelGeneration = 0;
    this.menu.connectObject(
      'open-state-changed',
      (_menu, open) => this._onPanelOpenChanged(open),
      this,
    );

    // History
    this.historySection = new PopupMenu.PopupMenuSection();

    this.scrollViewMenuSection = new PopupMenu.PopupMenuSection();
    this.historyScrollView = new St.ScrollView({
      style_class: 'ci-history-menu-section',
      overlay_scrollbars: true,
    });
    this._secretEntries = [];
    this._historySequence = 0;
    this.historySection.actor.connect('notify::mapped', () =>
      this._syncSecretCountdown(),
    );
    this.historyScrollView.add_child(this.historySection.actor);
    this._watchHistoryScroll(this.historyScrollView, 'history');

    this.scrollViewMenuSection.actor.add_child(this.historyScrollView);

    this.menu.addMenuItem(this.scrollViewMenuSection);
    this._pasteSetContainer = new PopupMenu.PopupMenuSection();
    this._pasteSetSection = new PopupMenu.PopupMenuSection();
    this._pasteSetScroll = new St.ScrollView({
      style_class: 'ci-history-menu-section',
    });
    this._pasteSetScroll.add_child(this._pasteSetSection.actor);
    this._watchHistoryScroll(this._pasteSetScroll, 'set');
    this._pasteSetContainer.actor.add_child(this._pasteSetScroll);
    this.menu.addMenuItem(this._pasteSetContainer);
    this._pasteSetContainer.actor.hide();
    this._searchResultsContainer = new PopupMenu.PopupMenuSection();
    this._searchResultsSection = new PopupMenu.PopupMenuSection();
    this._searchResultsScroll = new St.ScrollView({
      style_class: 'ci-history-menu-section',
      overlay_scrollbars: true,
    });
    this._searchResultsScroll.add_child(this._searchResultsSection.actor);
    this._watchHistoryScroll(this._searchResultsScroll, 'search');
    this._searchResultsContainer.actor.add_child(this._searchResultsScroll);
    this.menu.addMenuItem(this._searchResultsContainer);
    this._searchResultsContainer.actor.hide();

    this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

    const actionsSection = new PopupMenu.PopupMenuSection();
    const actionsBox = new St.BoxLayout({
      style_class: 'ci-history-actions-section',
    });

    actionsSection.actor.add_child(actionsBox);
    this._footerSection = actionsSection;
    this._footerActions = actionsBox;
    this.menu.addMenuItem(actionsSection);
    actionsBox.add_child(new St.BoxLayout({ x_expand: true }));

    this.privateModeMenuItem = this._createModeButton(
      'view-private-symbolic',
      _('Private mode: pause history recording'),
      SettingsFields.PRIVATE_MODE,
    );
    this.keepMenuOpenItem = this._createModeButton(
      'view-pin-symbolic',
      _('Pin the panel'),
      SettingsFields.KEEP_MENU_OPEN,
    );
    this.pausePreviewsItem = this._createModeButton(
      'media-playback-pause-symbolic',
      _('Pause automatic commands'),
      SettingsFields.PAUSE_COMMAND_PREVIEWS,
    );
    actionsBox.add_child(this.privateModeMenuItem);
    actionsBox.add_child(this.keepMenuOpenItem);
    actionsBox.add_child(this.pausePreviewsItem);
    this.refreshGeneratedItem = this._setActionButton(
      'view-refresh-symbolic',
      _('Refresh generated items'),
      () => this._refreshGeneratedTab(),
    );
    this.refreshGeneratedItem.hide();
    actionsBox.add_child(this.refreshGeneratedItem);
    actionsBox.add_child(
      this._setActionButton('tab-new-symbolic', _('Add a paste set'), () =>
        this._editPasteSetName(),
      ),
    );
    actionsBox.add_child(
      this._setActionButton(
        'document-edit-symbolic',
        _('Edit the current tab'),
        () => this._editCurrentPasteTab(),
      ),
    );
    this._buildPasteActionChooser(actionsSection);
    this._syncModeButtons();
    this._updatePrivateModeState();

    const clearMenuItem = new PopupMenu.PopupBaseMenuItem();
    this._clearTabAction = clearMenuItem;
    this._updateClearAction();
    this._connectModeHint(clearMenuItem);
    clearMenuItem.add_child(
      new St.Icon({
        icon_name: 'edit-delete-symbolic',
        style_class: 'popup-menu-icon',
      }),
    );
    actionsBox.add_child(clearMenuItem);

    const settingsMenuItem = new PopupMenu.PopupBaseMenuItem();
    settingsMenuItem.accessible_name = _('Open preferences');
    this._connectModeHint(settingsMenuItem);
    settingsMenuItem.add_child(
      new St.Icon({
        icon_name: 'emblem-system-symbolic',
        style_class: 'popup-menu-icon',
      }),
    );
    settingsMenuItem.connect('activate', this._openSettings.bind(this));
    actionsBox.add_child(settingsMenuItem);

    if (ENABLE_KEYBINDING) {
      this._bindShortcuts();
    }
    this._quickPasteKeysHeld = new Set();
    // Track releases before child widgets consume them, and suppress repeats.
    this.menu.actor.connectObject(
      'captured-event',
      (_, event) => this._captureQuickPasteKey(event),
      this,
    );
    this.menu.actor.connectObject(
      'key-press-event',
      (_, event) => this._handleGlobalKeyEvent(event),
      this,
    );
    global.stage.connectObject(
      'notify::key-focus',
      () => {
        if (!this.menu.isOpen || this._destroyed || PRIVATE_MODE) return;
        const focused = global.stage.get_key_focus();
        if (!focused) return;
        const row = this._visiblePasteCandidates().find(
          (item) => item === focused || item.contains(focused),
        );
        if (row)
          this._searchReturnCandidate = {
            id: row.entry.id,
            source: row.entry.pasteSetItem ? row.entry.sourceSetId : 'history',
          };
      },
      this,
    );

    const startupEpoch = this._clipboardQueryEpoch;
    this.settings.connectObject(
      'changed::private-mode',
      () => {
        PRIVATE_MODE = this.settings.get_boolean(SettingsFields.PRIVATE_MODE);
        this._updatePrivateModeState();
        this._syncModeButtons();
      },
      this,
    );

    Store.buildClipboardStateFromLog(
      async (entries, archivedEntries, nextId, nextDiskId) => {
        if (this._destroyed) return;
        const discard = await this._prepareHistorySession();
        if (this._destroyed) return;
        if (discard) entries = new DS.LinkedList();
        /**
         * This field stores the number of items in the historySection to avoid calling _getMenuItems
         * since that method is slow.
         */
        this.activeHistoryMenuItems = 0;
        /**
         * These two IDs are extremely important: making a mistake with either one breaks the
         * extension. Both IDs are globally unique within compaction intervals. The normal ID is
         * *always* present and valid -- it allows us to find copied items in O(1) time.
         * Disk IDs are reassigned when the append-only log is compacted.
         */
        this.nextId = nextId;
        this.nextDiskId = nextDiskId || nextId;
        /**
         * DS.LinkedList is the actual clipboard history and source of truth. Never use historySection
         * as the source of truth: older rows are created only when needed.
         *
         * Entries *may* have a menuItem attached, meaning they are currently visible. On the other
         * hand, menu items must always have an entry attached.
         */
        this.entries = entries;
        this._archivedHistoryEntries = archivedEntries;
        if (discard) this._saveClearedSessionHistory();

        this._currentClipboardEntry = undefined;
        this._ensureHistoryRows();
        await this._setupPasteSets();
        if (this._destroyed) return;

        this._settingsChangedId = this.settings.connect(
          'changed',
          this._onSettingsChange.bind(this),
        );

        this.searchEntry
          .get_clutter_text()
          .connect('text-changed', this._onSearchTextChanged.bind(this));
        clearMenuItem.connect('activate', this._removeAll.bind(this));

        this._setupSelectionChangeListener();
        this._diagnosticService = new DiagnosticService(this.settings, () => ({
          selection: this.selection,
          type: Meta.SelectionType.SELECTION_CLIPBOARD,
          historyText: this.entries?.last()?.text ?? null,
          confidential: this._inheritedSecret,
          application:
            global.display.get_focus_window()?.get_wm_class() ?? null,
        }));
        if (this._clipboardQueryEpoch === startupEpoch)
          this._queryClipboard(true, true);
      },
    );
  }

  _onPanelOpenChanged(open) {
    // PopupMenuManager must receive grab changes, but they are not menu opens.
    if (this._changingPasteGrab || this._destroyed) return;
    if (open && this._pasteSets && this._activePasteTab !== 'history')
      this._switchPasteTab('history');
    if (this._initialFocusCallbackId) {
      GLib.Source.remove(this._initialFocusCallbackId);
      this._initialFocusCallbackId = undefined;
    }
    if (!open && !this.menu.isOpen) {
      this._panelGeneration++;
      if (this._pathExplorer?.actor.visible) this._leavePathMode(false);
      this._tabContextMenu?.close();
      this._cancelPreviewPriorityUpdate();
      this._commandPreviews?.clear();
      this._generatedTabs?.clear();
      this._pendingGeneratedRender = false;
      this._generatedSelectionText = undefined;
      this._searchResultsSection?.removeAll();
      this._searchReturnCandidate = undefined;
      this._stopPasteDragFeedback();
      this._cancelPasteCommand();
      this._choosingPasteAction = false;
      this._updatePasteActionChooser();
      this._quickPasteKeysHeld?.clear();
      this._hideModeHint();
    }
    if (open) {
      this._updateCandidateNumbers();
      this._setMenuWidth();
      const wasEmpty = this.entries && !this.searchEntry.get_text();
      this.searchEntry.set_text('');
      // Reopening starts with the latest history and a bounded initial batch.
      if (wasEmpty) this._onSearchTextChanged();
      this._initialFocusCallbackId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        1,
        () => {
          this._initialFocusCallbackId = undefined;
          if (!this.menu.isOpen) return GLib.SOURCE_REMOVE;
          const firstCandidate = this._visiblePasteCandidates()[0];
          global.stage.set_key_focus(firstCandidate || this.searchEntry);
          return false;
        },
      );
    }
  }

  async _prepareHistorySession() {
    const clearOnLogout = this.settings.get_boolean(
      SettingsFields.CLEAR_ON_LOGOUT,
    );
    // Cleanup at logout must remain connected even if metadata or login lookup fails.
    try {
      if (!this._sessionOverSignal) {
        this._sessionOverSignal = Gio.DBus.session.signal_subscribe(
          'org.gnome.SessionManager',
          'org.gnome.SessionManager',
          'SessionOver',
          '/org/gnome/SessionManager',
          null,
          Gio.DBusSignalFlags.NONE,
          () => this._onSessionOver(),
        );
      }
    } catch (error) {
      if (!this._destroyed)
        this._showNotification(
          _('Could not prepare history cleanup on logout'),
          error.message,
        );
    }
    try {
      const session =
        await LoginManager.getLoginManager().getCurrentSessionProxy();
      if (this._destroyed) return false;
      if (!session?.Id)
        throw new Error(_('Cannot identify the login session.'));
      const bootId = Gio.File.new_for_path('/proc/sys/kernel/random/boot_id');
      const bytes = await new Promise((resolve, reject) => {
        bootId.load_contents_async(null, (file, result) => {
          try {
            resolve(file.load_contents_finish(result)[1]);
          } catch (error) {
            reject(error);
          }
        });
      });
      if (this._destroyed) return false;
      const identity = `${new TextDecoder().decode(bytes).trim()}:${
        session.Id
      }`;
      this._historySession = new HistorySession(
        GLib.build_filenamev([GLib.get_user_cache_dir(), this.extension.uuid]),
        identity,
        this.settings.get_boolean(SettingsFields.CLEAR_ON_LOGOUT),
      );
      if (this._historySession.recoveredFrom)
        this._showNotification(
          _('Session information was recovered'),
          format(
            _('The original session information was preserved at: %s'),
            this._historySession.recoveredFrom,
          ),
        );
      return this._historySession.discardHistory;
    } catch (error) {
      if (!this._destroyed)
        this._showNotification(
          _('Could not prepare history cleanup on logout'),
          error.message,
        );
      return clearOnLogout;
    }
  }

  _saveClearedSessionHistory() {
    const session = this._historySession;
    Store.resetDatabase(this._currentStateBuilder.bind(this), () => {
      if (this._destroyed || this._historySession !== session) return;
      try {
        session?.cleared();
      } catch (error) {
        this._showNotification(
          _('Could not save session metadata'),
          error.message,
        );
      }
    });
  }

  _onSessionOver() {
    this._forgetSecrets?.();
    if (this._destroyed || !CLEAR_ON_LOGOUT || !this.entries) return;
    this._loggingOut = true;
    this._cancelPasteCommand();
    try {
      this._historySession?.end();
    } catch (error) {
      console.error(this.extension.uuid, error);
    }
    this._clearCurrentClipboardEntry(false);
    this.entries = new DS.LinkedList();
    this.historySection.removeAll();
    this._saveClearedSessionHistory();
  }

  async _setupPasteSets() {
    try {
      // A previous disabled instance may still be finishing its atomic write.
      await PasteSets.waitForWrites();
      if (this._destroyed) return;
      this._pasteSets = new PasteSets(
        GLib.build_filenamev([GLib.get_user_config_dir(), this.extension.uuid]),
        {
          getItemLimit: () => MAX_REGISTRY_LENGTH,
          onError: (error) => {
            if (!this._destroyed)
              this._showNotification(
                _('Could not save paste sets.'),
                error.message,
              );
          },
        },
      );
      this._backupService = new BackupService(
        this._pasteSets,
        this.settings,
        () => {
          if (this._destroyed) return;
          if (this._quickPasteBusy) this._pendingGeneratedRender = true;
          else this._renderPasteSets();
        },
      );
      this._renderPasteSets();
    } catch (error) {
      this._showNotification(_('Could not load paste sets'), error.message);
      this._tabsBox.hide();
    }
  }

  _visiblePasteCandidates() {
    if (PRIVATE_MODE || this._pathExplorer?.actor.visible) return [];
    if (this._isCrossTabSearch?.())
      return this._searchResultsSection
        ._getMenuItems()
        .filter((item) => item.entry);
    if (this._pasteSets && this._activePasteTab !== 'history')
      return this._pasteSetSection._getMenuItems().filter((item) => item.entry);
    return this.historySection
      ._getMenuItems()
      .filter((item) => item.entry && item.visible !== false);
  }

  _isCrossTabSearch() {
    return Boolean(
      !this._pathExplorer?.actor.visible &&
      this._pasteSets &&
      this._searchAllTabs &&
      searchTerms(this.searchEntry?.get_text() || '').length,
    );
  }

  _applyPasteSetVisibility() {
    this._updateClearAction?.();
    if (this._pathExplorer?.actor.visible) {
      this.scrollViewMenuSection.actor.hide();
      this._pasteSetContainer.actor.hide();
      this._searchResultsContainer.actor.hide();
      return;
    }
    if (this._secretEntries?.length) this._syncSecretCountdown();
    const cross = this._isCrossTabSearch();
    const history = !this._pasteSets || this._activePasteTab === 'history';
    this.scrollViewMenuSection.actor.visible =
      history && !cross && !PRIVATE_MODE;
    this._pasteSetContainer.actor.visible = !history && !cross && !PRIVATE_MODE;
    this._searchResultsContainer.actor.visible = cross && !PRIVATE_MODE;
  }

  _switchPasteTab(id) {
    if (this._quickPasteBusy) return;
    this._tabContextMenu?.close();
    if (this._activePasteTab !== id) {
      this._commandPreviews?.clear();
      this._generatedTabs?.suspend();
      this._generatedSelectionText = undefined;
      this._searchReturnCandidate = undefined;
    }
    this._activePasteTab = id;
    this._pasteSetRenderLimit = HISTORY_BATCH_SIZE;
    this._pasteSetScroll.vadjustment.value = 0;
    this.searchEntry.set_text('');
    this._renderPasteSets();
    if (id === 'history') {
      this._historyRenderLimit = HISTORY_BATCH_SIZE;
      this.historyScrollView.vadjustment.value = 0;
      this._removeRenderedHistoryRows();
      this._ensureHistoryRows();
    }
    if (this._initialFocusCallbackId)
      GLib.Source.remove(this._initialFocusCallbackId);
    this._initialFocusCallbackId = GLib.timeout_add(
      GLib.PRIORITY_DEFAULT,
      1,
      () => {
        this._initialFocusCallbackId = undefined;
        if (this.menu.isOpen && !this._destroyed) {
          const first = this._visiblePasteCandidates()[0];
          global.stage.set_key_focus(first || this.searchEntry);
        }
        return GLib.SOURCE_REMOVE;
      },
    );
  }

  _updatePasteTabScroll() {
    if (!this._tabsScroll || this._tabsScroll.width <= 0) return;
    const [, natural] = this._tabsBox.get_preferred_width(-1);
    const policy =
      natural > this._tabsScroll.width + 1
        ? St.PolicyType.AUTOMATIC
        : St.PolicyType.NEVER;
    if (this._tabsScroll.hscrollbar_policy !== policy)
      this._tabsScroll.set_policy(policy, St.PolicyType.NEVER);
  }

  _cyclePasteTab(direction) {
    if (!this._pasteSets || this._quickPasteBusy) return;
    const ids = ['history', ...this._pasteSets.data.sets.map((set) => set.id)];
    const current = Math.max(0, ids.indexOf(this._activePasteTab));
    this._switchPasteTab(ids[(current + direction + ids.length) % ids.length]);
  }

  _makePasteItemDraggable(row) {
    row.pasteDragOwner = this;
    row.getPasteDragContent = () => ({
      text: row.entry.text,
      name: row.entry.name || '',
      sourceSetId: row.entry.sourceSetId,
      id: row.entry.id,
      kind: row.entry.kind || 'text',
      command: row.entry.command,
      executionMode: row.entry.executionMode || 'direct',
      trimTrailingNewlines: row.entry.trimTrailingNewlines,
      previewOnOpen: row.entry.previewOnOpen,
    });
    row.getDragActor = () =>
      new St.Label({
        text: this._truncated(row.label.get_text(), 60),
        style_class: 'ci-paste-drag-label',
      });
    row.getDragActorSource = () => row.label;
    const draggable = DND.makeDraggable(row, { dragActorOpacity: 220 });
    draggable.connectObject(
      'drag-begin',
      () => {
        this._hideModeHint();
        this._draggingPasteItem = true;
        this._stopPasteDragFeedback();
        this._pasteDragMonitor = {
          dragMotion: () => {
            this._clearPasteDropHighlight();
            return DND.DragMotionResult.CONTINUE;
          },
        };
        DND.addDragMonitor(this._pasteDragMonitor);
        // Follow scrolling and popup movement without contributing to row layout.
        this._pasteInsertionTimer = GLib.timeout_add(
          GLib.PRIORITY_DEFAULT,
          33,
          () => {
            this._updatePasteInsertionLine();
            return GLib.SOURCE_CONTINUE;
          },
        );
      },
      row,
    );
    draggable.connectObject(
      'drag-end',
      () => {
        this._stopPasteDragFeedback();
        if (this._pasteDragEndTimer)
          GLib.Source.remove(this._pasteDragEndTimer);
        this._pasteDragEndTimer = GLib.timeout_add(
          GLib.PRIORITY_DEFAULT,
          1,
          () => {
            this._pasteDragEndTimer = undefined;
            this._draggingPasteItem = false;
            if (!this._destroyed) {
              this._clearPasteDropHighlight();
              if (this._pasteDropChanged) {
                this._pasteDropChanged = false;
                const created = this._pasteDropNewTab;
                this._pasteDropNewTab = undefined;
                if (created) this._switchPasteTab(created);
                else this._renderPasteSets();
              }
            }
            return GLib.SOURCE_REMOVE;
          },
        );
      },
      row,
    );
  }

  _clearPasteDropHighlight() {
    this._tabsBox
      ?.get_children()
      .forEach((tab) => tab.remove_style_pseudo_class('drop'));
    this._tabsScroll?.remove_style_pseudo_class('drop-new');
    this._pasteDropPlacement = undefined;
    this._pasteInsertionLine?.hide();
  }

  _stopPasteDragFeedback() {
    if (this._pasteDragMonitor) {
      DND.removeDragMonitor(this._pasteDragMonitor);
      this._pasteDragMonitor = undefined;
    }
    if (this._pasteInsertionTimer) {
      GLib.Source.remove(this._pasteInsertionTimer);
      this._pasteInsertionTimer = undefined;
    }
    this._clearPasteDropHighlight();
  }

  _showPasteInsertionLine(row, after) {
    if (!this._pasteInsertionLine) {
      this._pasteInsertionLine = new St.Widget({
        style_class: 'ci-paste-insertion-line',
        reactive: false,
        can_focus: false,
      });
      Main.uiGroup.add_child(this._pasteInsertionLine);
    }
    // PopupMenu raises its actor every time it opens; the reused overlay must
    // be raised again too, otherwise it remains hidden behind the panel.
    Main.uiGroup.set_child_above_sibling(this._pasteInsertionLine, null);
    this._pasteDropPlacement = { row, after };
    this._updatePasteInsertionLine();
  }

  _updatePasteInsertionLine() {
    const placement = this._pasteDropPlacement;
    if (!placement) return;
    const rows = this._pasteSetSection
      ._getMenuItems()
      .filter((item) => item.entry);
    const index = rows.indexOf(placement.row);
    if (index < 0 || !this.menu.isOpen || !this._pasteSetScroll.mapped) {
      this._clearPasteDropHighlight();
      return;
    }
    const [x, y] = placement.row.get_transformed_position();
    const [width, height] = placement.row.get_transformed_size();
    const neighbor = rows[index + (placement.after ? 1 : -1)];
    let boundary = placement.after ? y + height : y;
    if (neighbor) {
      const [, otherY] = neighbor.get_transformed_position();
      const [, otherHeight] = neighbor.get_transformed_size();
      boundary =
        (boundary + (placement.after ? otherY : otherY + otherHeight)) / 2;
    }
    const [clipX, clipY] = this._pasteSetScroll.get_transformed_position();
    const [clipWidth, clipHeight] = this._pasteSetScroll.get_transformed_size();
    const left = Math.max(x + 8, clipX);
    const right = Math.min(x + width - 8, clipX + clipWidth);
    if (
      boundary < clipY ||
      boundary > clipY + clipHeight ||
      right <= left ||
      clipHeight < 2
    ) {
      this._pasteInsertionLine.hide();
      return;
    }
    this._pasteInsertionLine.set_position(
      Math.round(left),
      Math.round(
        Math.max(clipY, Math.min(boundary - 1, clipY + clipHeight - 2)),
      ),
    );
    this._pasteInsertionLine.set_size(Math.round(right - left), 2);
    this._pasteInsertionLine.show();
  }

  _makePasteItemDropTarget(row) {
    const canDrop = (source) =>
      !this._quickPasteBusy &&
      source?.pasteDragOwner === this &&
      typeof source.getPasteDragContent === 'function' &&
      source.getPasteDragContent().sourceSetId === row.entry.sourceSetId &&
      source.getPasteDragContent().id !== row.entry.id;
    // PopupMenuItem already delegates to itself; retain its activation behavior.
    row.handleDragOver = (source, actor, x, y) => {
      this._clearPasteDropHighlight();
      if (!canDrop(source)) return DND.DragMotionResult.NO_DROP;
      this._showPasteInsertionLine(row, y >= row.height / 2);
      return DND.DragMotionResult.MOVE_DROP;
    };
    row.acceptDrop = (source, actor, x, y) => {
      if (!canDrop(source)) return false;
      try {
        this._pasteSets.moveRelative(
          row.entry.sourceSetId,
          source.getPasteDragContent().id,
          row.entry.id,
          y >= row.height / 2,
        );
        this._pasteDropChanged = true;
        return true;
      } catch (error) {
        this._showNotification(_('Could not move the item'), error.message);
        return false;
      }
    };
    row.connect('destroy', () => {
      if (this._pasteDropPlacement?.row === row)
        this._clearPasteDropHighlight();
    });
  }

  _canDropPasteItem(source, setId) {
    return (
      !this._quickPasteBusy &&
      source?.pasteDragOwner === this &&
      typeof source.getPasteDragContent === 'function' &&
      setId !== 'history' &&
      source.getPasteDragContent().sourceSetId !== setId &&
      Boolean(
        this._pasteSets?.data.sets.some(
          (set) => set.id === setId && set.kind !== 'generated',
        ),
      )
    );
  }

  _makePasteTabDropTarget(button, setId) {
    button._delegate = {
      handleDragOver: (source) => {
        this._clearPasteDropHighlight();
        if (!this._canDropPasteItem(source, setId))
          return DND.DragMotionResult.NO_DROP;
        button.add_style_pseudo_class('drop');
        return DND.DragMotionResult.COPY_DROP;
      },
      acceptDrop: (source) => {
        if (!this._canDropPasteItem(source, setId)) return false;
        const item = source.getPasteDragContent();
        try {
          this._pasteSets.put(setId, { ...item, id: undefined });
          this._pasteDropChanged = true;
          return true;
        } catch (error) {
          this._showNotification(
            _('Could not add to the paste set'),
            error.message,
          );
          return false;
        }
      },
    };
  }

  _isPasteTabSpace(actor, x, y) {
    if (
      actor.width <= 0 ||
      actor.height <= 0 ||
      x < 0 ||
      y < 0 ||
      x >= actor.width ||
      y >= actor.height
    )
      return false;
    const [left, top] = actor.get_transformed_position();
    const [width, height] = actor.get_transformed_size();
    const stageX = left + (x * width) / actor.width;
    const stageY = top + (y * height) / actor.height;
    const [inside, sx, sy] = this._tabsScroll.transform_stage_point(
      stageX,
      stageY,
    );
    if (
      !inside ||
      sx < 0 ||
      sy < 0 ||
      sx >= this._tabsScroll.width ||
      sy >= this._tabsScroll.height
    )
      return false;
    // Failed drops onto existing tabs must not bubble into new-tab creation.
    return !this._tabsBox.get_children().some((tab) => {
      const [valid, tx, ty] = tab.transform_stage_point(stageX, stageY);
      return valid && tx >= 0 && ty >= 0 && tx < tab.width && ty < tab.height;
    });
  }

  _makePasteTabSpaceDropTarget(actor) {
    const canDrop = (source, x, y) =>
      !this._destroyed &&
      !PRIVATE_MODE &&
      !this._quickPasteBusy &&
      Boolean(this._pasteSets) &&
      source?.pasteDragOwner === this &&
      typeof source.getPasteDragContent === 'function' &&
      this._isPasteTabSpace(actor, x, y);
    actor._delegate = {
      handleDragOver: (source, dragActor, x, y) => {
        this._clearPasteDropHighlight();
        if (!canDrop(source, x, y)) return DND.DragMotionResult.NO_DROP;
        this._tabsScroll.add_style_pseudo_class('drop-new');
        return DND.DragMotionResult.COPY_DROP;
      },
      acceptDrop: (source, dragActor, x, y) => {
        if (!canDrop(source, x, y)) return false;
        try {
          this._pasteDropNewTab = this._pasteSets.createFromItem(
            source.getPasteDragContent(),
          );
          this._pasteDropChanged = true;
          return true;
        } catch (error) {
          this._showNotification(
            _('Could not create the paste set'),
            error.message,
          );
          return false;
        }
      },
    };
  }

  _setActionButton(icon, name, action) {
    const button = new St.Button({
      can_focus: true,
      accessible_name: name,
      style_class: 'ci-mode-button',
      child: new St.Icon({ icon_name: icon, style_class: 'popup-menu-icon' }),
    });
    button.connect('clicked', action);
    this._connectModeHint(button);
    return button;
  }

  _styleRowAction(button) {
    button.set_style_class_name('ci-action-btn');
    button.connect('notify::hover', () => {
      const color = button.hover
        ? button.get_theme_node().get_foreground_color()
        : null;
      button.set_style(
        color
          ? `border: 1px solid rgb(${color.red}, ${color.green}, ${color.blue});`
          : null,
      );
    });
  }

  _connectModeHint(button) {
    button.connect('notify::hover', () =>
      button.hover ? this._showModeHint(button) : this._hideModeHint(),
    );
    button.connect('key-focus-in', () => this._showModeHint(button));
    button.connect('key-focus-out', () => this._hideModeHint());
  }

  _ensureGeneratedTabs() {
    this._generatedTabs ??= new GeneratedTabs(
      () => this._onGeneratedTabsChanged(),
      { getItemLimit: () => MAX_REGISTRY_LENGTH },
    );
  }

  _onGeneratedTabsChanged() {
    if (this._destroyed || PRIVATE_MODE || !this.menu.isOpen) return;
    if (this._quickPasteBusy) {
      this._pendingGeneratedRender = true;
      return;
    }
    this._pendingGeneratedRender = false;
    this._renderPasteSets();
    if (this._isCrossTabSearch()) return;
    const record = this._generatedTabs.record;
    if (record?.state !== 'ready') return;
    if (
      global.stage.get_key_focus() === this.searchEntry.clutter_text &&
      this.searchEntry.get_text()
    )
      return;
    const rows = this._visiblePasteCandidates();
    const selected =
      rows.find((row) => row.entry.text === this._generatedSelectionText) ||
      rows[0];
    if (selected) selected.grab_key_focus();
  }

  _generatedTabRecord(set) {
    this._ensureGeneratedTabs();
    if (!this.menu.isOpen || PRIVATE_MODE) {
      this._generatedTabs.clear();
      return null;
    }
    return this._generatedTabs.sync(set, {
      autoRun: !this._previewsPaused && set.runOnOpen !== false,
    });
  }

  _refreshGeneratedTab() {
    if (
      this._quickPasteBusy ||
      this._destroyed ||
      PRIVATE_MODE ||
      !this.menu.isOpen
    )
      return;
    const set = this._pasteSets?.data.sets.find(
      (set) => set.id === this._activePasteTab,
    );
    if (set?.kind !== 'generated') return;
    this._generatedTabRecord(set);
    if (this._generatedTabs.record?.state === 'pending')
      this._generatedTabs.stop();
    else {
      this._generatedSelectionText =
        this._focusedHistoryCandidate()?.entry.text ??
        this._generatedSelectionText;
      this._generatedTabs.refresh(set);
    }
    this._renderPasteSets();
  }

  _renderAllTabSearch() {
    if (!this._pasteSets) {
      this._searchResultsSection?.removeAll();
      this._applyPasteSetVisibility();
      if (this.entries && !PRIVATE_MODE) this._onSearchTextChanged();
      return;
    }
    const section = this._searchResultsSection;
    const oldItems = section._getMenuItems();
    const oldRows = oldItems.filter((row) => row.entry);
    const focus = global.stage.get_key_focus();
    const focused = oldRows.find(
      (row) => focus && (row === focus || row.contains(focus)),
    );
    const pasteFocused = oldRows.find(
      (row) => row === this._quickPasteFocusedCandidate,
    );
    // Snapshot identities before retained rows receive updated entry objects.
    const identity = (row) =>
      row && {
        id: row.entry.id,
        sourceSetId: row.entry.sourceSetId,
        generated: row.entry.generated,
        text: row.entry.text,
        index: oldRows.indexOf(row),
      };
    const focusedIdentity = identity(focused);
    const pasteIdentity = identity(pasteFocused);
    if (PRIVATE_MODE || !this.entries) {
      section.removeAll();
      this._applyPasteSetVisibility();
      return;
    }
    this._ensureGeneratedTabs();
    this._generatedTabs.search(
      this._pasteSets.data.sets,
      this.menu.isOpen && !this._destroyed && !this._previewsPaused,
    );
    const results = collectSearchResults({
      query: this.searchEntry.get_text(),
      history: newestHistory(this.entries),
      historyName: this._pasteSets.data.historyName || _('History'),
      sets: this._pasteSets.data.sets,
      getGenerated: (set) => this._generatedTabs?.get(set),
      getPreview: (item) => this._commandPreviews?.get(item),
      limit: this._searchRenderLimit || HISTORY_BATCH_SIZE,
    });
    // Keep unchanged actors (including focused action buttons). Only removed
    // results are destroyed; new rows and notices are inserted at their positions.
    const previous = new Map(oldItems.map((row) => [row._searchKey, row]));
    const desired = [];
    const retain = (key, create) => {
      const row = previous.get(key) || create();
      row._searchKey = key;
      desired.push(row);
      return row;
    };
    this._crossSearchHasMore = results.hasMore;
    for (const group of results.groups) {
      const heading = retain(JSON.stringify(['heading', group.id]), () => {
        const row = new PopupMenu.PopupBaseMenuItem({
          reactive: false,
          can_focus: false,
        });
        const label = new St.Label({ style_class: 'ci-search-group-label' });
        label.opacity = 190;
        row.add_child(label);
        row._searchHeadingLabel = label;
        return row;
      });
      if (heading._searchHeadingLabel.text !== group.name)
        heading._searchHeadingLabel.text = group.name;
      for (const item of group.items) {
        const history = group.id === 'history';
        const set = this._pasteSets.data.sets.find(
          (set) => set.id === group.id,
        );
        const entry = history
          ? item
          : {
              ...item,
              type: DS.TYPE_TEXT,
              sourceSetId: group.id,
              pasteSetItem: true,
              generated: set.kind === 'generated',
              // A selected command is an explicit execution. Never require a
              // preview that was not acquired by visiting its source tab.
              previewOnOpen: Boolean(
                item.previewOnOpen && this._commandPreviews?.get(item),
              ),
            };
        const label =
          item.name ||
          this._truncated(
            item.kind === 'command' ? item.command : item.text,
            MAX_VISIBLE_CHARS,
          );
        const key = JSON.stringify(['item', group.id, item.id]);
        const actionKind = history
          ? 'history'
          : entry.generated
            ? 'generated'
            : 'manual';
        const old = previous.get(key);
        if (old && old._searchActionKind !== actionKind) previous.delete(key);
        const row = retain(key, () => {
          const row = new PopupMenu.PopupMenuItem(label, { hover: false });
          row._searchActionKind = actionKind;
          row.add_style_class_name('ci-clipboard-row');
          row.label.x_expand = true;
          this._hideCandidateOrnament(row);

          row.shortcutLabel = new St.Label({
            style_class: 'ci-shortcut-number',
            y_align: Clutter.ActorAlign.CENTER,
          });
          row.insert_child_at_index(row.shortcutLabel, 1);
          row.connect('key-focus-in', () => {
            if (
              !this._restoringSearchScroll &&
              !this._focusingVisibleSearchTail
            )
              ensureActorVisibleInScrollView(this._searchResultsScroll, row);
          });
          row.connect('activate', () => {
            GObject.signal_stop_emission_by_name(row, 'activate');
            if (!this._quickPasteBusy) this._activatePasteEntry(row.entry);
          });
          if (history) {
            for (const [icon, title, action] of [
              [
                'list-add-symbolic',
                _('Add to a paste set'),
                () => this._addToPasteSet(row.entry.text, row.entry.id),
              ],
              [
                'edit-delete-symbolic',
                _('Delete from history'),
                () => this._deleteEntryAndRestoreLatest(row.entry),
              ],
            ]) {
              const button = this._setActionButton(icon, title, action);
              this._styleRowAction(button);
              row.add_child(button);
            }
          } else if (!entry.generated) {
            for (const [icon, title, action] of [
              [
                'document-edit-symbolic',
                _('Edit name and content'),
                () =>
                  this._editPasteSetItem(
                    row.entry.sourceSetId,
                    row._searchSourceItem,
                  ),
              ],
              [
                'edit-delete-symbolic',
                _('Delete item'),
                () =>
                  this._confirmPasteSetDelete(
                    row.entry.sourceSetId,
                    row._searchSourceItem,
                  ),
              ],
            ]) {
              const button = this._setActionButton(icon, title, action);
              this._styleRowAction(button);
              row.add_child(button);
            }
          }
          return row;
        });
        row.entry = entry;
        row._searchSourceItem = item;
        row.searchGroupName = group.name;
        if (row.label.text !== label) row.label.text = label;
      }
    }
    if (!results.count)
      retain(
        'empty',
        () =>
          new PopupMenu.PopupMenuItem(_('No matching items'), {
            reactive: false,
            can_focus: false,
          }),
      );
    for (const missing of results.missing) {
      let text = format(
        missing.state === 'pending'
          ? _('Generating candidates: %s')
          : missing.state === 'error'
            ? _('Could not generate candidates: %s')
            : missing.state === 'stopped'
              ? _('Generation stopped: %s')
              : _('Generated candidates not searched: %s'),
        this._truncated(missing.name, 60),
      );
      if (missing.state === 'error') {
        const set = this._pasteSets.data.sets.find(
          (set) => set.id === missing.id,
        );
        const error = this._generatedTabs?.get(set)?.error;
        if (error?.message)
          text +=
            ': ' + this._truncated(error.message.replace(/\s+/gu, ' '), 160);
      }
      const notice = retain(JSON.stringify(['notice', missing.id]), () => {
        const row = new PopupMenu.PopupMenuItem('', {
          reactive: false,
          can_focus: false,
        });
        row.label.add_style_class_name('ci-search-group-label');
        row.label.opacity = 190;
        return row;
      });
      if (notice.label.text !== text) notice.label.text = text;
    }
    const kept = new Set(desired);
    for (const row of oldItems) if (!kept.has(row)) row.destroy();
    const ordered = section._getMenuItems();
    desired.forEach((row, index) => {
      if (ordered[index] === row) return;
      const oldIndex = ordered.indexOf(row);
      if (oldIndex < 0) section.addMenuItem(row, index);
      else {
        section.moveMenuItem(row, index);
        ordered.splice(oldIndex, 1);
      }
      ordered.splice(index, 0, row);
    });
    if (this.refreshGeneratedItem) this.refreshGeneratedItem.hide();
    this._applyPasteSetVisibility();
    this._updateCandidateNumbers();
    this._updatePasteTabScroll();
    this._queuePreviewPriorityUpdate();
    // Preserve an existing child focus; replace it only if its result disappeared.
    // Paste restoration also keeps the identity from before the update.
    const rows = this._visiblePasteCandidates();
    const restore = (old) =>
      rows.find(
        (row) =>
          row.entry.id === old.id &&
          row.entry.sourceSetId === old.sourceSetId &&
          (!old.generated || row.entry.text === old.text),
      ) || rows[Math.min(old.index, rows.length - 1)];
    if (pasteIdentity)
      this._quickPasteFocusedCandidate = restore(pasteIdentity);
    if (focusedIdentity) {
      // Loading more rows must not scroll back to an offscreen focused row.
      // Keyboard navigation still reveals the row on the next focus change.
      this._restoringSearchScroll = Boolean(this._loadingScrollRows);
      try {
        const target = restore(focusedIdentity) || this.searchEntry;
        const currentFocus = global.stage.get_key_focus();
        if (
          target !== currentFocus &&
          !(currentFocus && target.contains(currentFocus))
        )
          target.grab_key_focus();
      } finally {
        this._restoringSearchScroll = false;
      }
    }
  }

  _renderPasteSets() {
    if (this._pathExplorer?.actor.visible) return;
    if (!this._pasteSets) return;
    this._clearPasteDropHighlight();
    const sets = this._pasteSets.data.sets;
    if (
      this._activePasteTab !== 'history' &&
      !sets.some((set) => set.id === this._activePasteTab)
    )
      this._activePasteTab = 'history';
    const tabs = [
      ['history', this._pasteSets.data.historyName || _('History')],
      ...sets.map((set) => [set.id, set.name]),
    ];
    const signature = JSON.stringify(tabs);
    if (signature !== this._pasteTabsSignature) {
      this._tabsBox.get_children().forEach((actor) => actor.destroy());
      this._pasteTabButtons = new Map();
      for (const [id, name] of tabs) {
        const button = new St.Button({
          can_focus: true,
          accessible_role: Atk.Role.PAGE_TAB,
          accessible_name: name,
          style_class: 'ci-paste-tab',
        });
        const tabContent = new St.BoxLayout({
          style_class: 'ci-paste-tab-content',
        });
        tabContent.set_vertical(true);
        tabContent.add_child(new St.Label({ text: name }));
        tabContent.add_child(
          new St.Widget({ style_class: 'ci-tab-underline', x_expand: true }),
        );
        button.set_child(tabContent);
        this._makePasteTabDropTarget(button, id);
        button.connect('clicked', () => this._switchPasteTab(id));
        button.connect('button-press-event', (_, event) => {
          if (event.get_button() !== Clutter.BUTTON_SECONDARY)
            return Clutter.EVENT_PROPAGATE;
          this._openTabContextMenu(button, id);
          return Clutter.EVENT_STOP;
        });
        button.connect('destroy', () => {
          if (this._tabContextMenu?.sourceActor === button)
            this._destroyTabContextMenu();
        });
        this._tabsBox.add_child(button);
        this._pasteTabButtons.set(id, button);
      }
      this._pasteTabsSignature = signature;
    }
    for (const [id, button] of this._pasteTabButtons) {
      if (id === this._activePasteTab) {
        button.add_style_pseudo_class('checked');
        button.add_accessible_state(Atk.StateType.SELECTED);
      } else {
        button.remove_style_pseudo_class('checked');
        button.remove_accessible_state(Atk.StateType.SELECTED);
      }
    }
    if (this._isCrossTabSearch()) {
      this._renderAllTabSearch();
      return;
    }
    this._searchResultsSection?.removeAll();
    const set = sets.find((item) => item.id === this._activePasteTab);
    const generated = set?.kind === 'generated';
    const generation = generated ? this._generatedTabRecord(set) : null;
    if (!generated) this._generatedTabs?.suspend();
    const sourceItems = generated ? generation?.items || [] : set?.items || [];
    if (this.refreshGeneratedItem) {
      this.refreshGeneratedItem.visible = Boolean(generated && !PRIVATE_MODE);
      const pending = generation?.state === 'pending';
      this.refreshGeneratedItem.accessible_name = pending
        ? _('Stop generating items')
        : _('Refresh generated items');
      this.refreshGeneratedItem.get_child().icon_name = pending
        ? 'process-stop-symbolic'
        : 'view-refresh-symbolic';
    }
    this._commandPreviews ??= new CommandPreviews((id) => {
      if (this._destroyed || PRIVATE_MODE || !this.menu.isOpen) return;
      if (this._isCrossTabSearch()) {
        if (this._quickPasteBusy) this._pendingGeneratedRender = true;
        else this._renderAllTabSearch();
        return;
      }
      const row = this._pasteSetSection
        ._getMenuItems()
        .find((row) => row.entry?.id === id);
      if (row) this._updateCommandPreviewRow(row);
    });
    const query = this.searchEntry.get_text();
    const terms = searchTerms(query);
    // Search all data before applying the actor budget. The matching prefix
    // supplies initial priority until newly created actors have an allocation.
    const matchingItems = sourceItems.filter((item) =>
      matchesSearch(terms, item.name, item.text, item.command),
    );
    if (this.menu.isOpen && !PRIVATE_MODE && !this._previewsPaused)
      this._commandPreviews.sync(sourceItems, {
        priorityIds: matchingItems
          .slice(0, this._pasteSetRenderLimit || HISTORY_BATCH_SIZE)
          .map((item) => item.id),
      });
    else this._commandPreviews.clear();
    const previous = new Map();
    if (set) {
      const focus = global.stage.get_key_focus();
      const focusedRow = this._pasteSetSection
        ._getMenuItems()
        .find(
          (row) =>
            row.entry?.sourceSetId === set.id &&
            focus &&
            (row === focus || row.contains(focus)),
        );
      const focusedIndex = matchingItems.findIndex(
        (item) => item.id === focusedRow?.entry.id,
      );
      if (focusedIndex >= (this._pasteSetRenderLimit || HISTORY_BATCH_SIZE))
        this._pasteSetRenderLimit =
          Math.ceil((focusedIndex + 1) / HISTORY_BATCH_SIZE) *
          HISTORY_BATCH_SIZE;
      const items = matchingItems.slice(
        0,
        this._pasteSetRenderLimit || HISTORY_BATCH_SIZE,
      );
      this._pasteSetHasMore = matchingItems.length > items.length;
      const positions = new Map(
        sourceItems.map((item, index) => [item.id, index]),
      );
      const matched = new Map(items.map((item) => [item.id, item]));
      for (const row of this._pasteSetSection._getMenuItems()) {
        const item = row.entry && matched.get(row.entry.id);
        if (
          item &&
          row.entry.sourceSetId === set.id &&
          Boolean(row.entry.generated) === generated &&
          [
            'name',
            'text',
            'kind',
            'command',
            'executionMode',
            'trimTrailingNewlines',
            'previewOnOpen',
          ].every((key) => row.entry[key] === item[key])
        )
          previous.set(item.id, row);
        else row.destroy();
      }
      const orderedRows = this._pasteSetSection._getMenuItems();
      items.forEach((item, index) => {
        const position = positions.get(item.id);
        const existing = previous.get(item.id);
        if (existing) {
          this._updateCommandPreviewRow(existing);
          existing._moveButtons.forEach((button, direction) => {
            const enabled =
              direction === 0 ? position > 0 : position < set.items.length - 1;
            button.reactive = button.can_focus = enabled;
            button.opacity = enabled ? 255 : 80;
          });
          if (orderedRows[index] !== existing) {
            this._pasteSetSection.moveMenuItem(existing, index);
            orderedRows.splice(orderedRows.indexOf(existing), 1);
            orderedRows.splice(index, 0, existing);
          }
          return;
        }
        const row = new PopupMenu.PopupMenuItem(
          item.name ||
            this._truncated(
              item.kind === 'command' ? item.command : item.text,
              MAX_VISIBLE_CHARS,
            ),
          { hover: false },
        );
        row.add_style_class_name('ci-clipboard-row');
        row.label.x_expand = true;
        this._hideCandidateOrnament(row);
        row.entry = {
          ...item,
          type: DS.TYPE_TEXT,
          sourceSetId: set.id,
          pasteSetItem: true,
          generated,
        };
        if (item.kind === 'command')
          row.insert_child_at_index(
            new St.Icon({
              icon_name: 'utilities-terminal-symbolic',
              style_class: 'popup-menu-icon',
            }),
            1,
          );
        if (item.kind === 'command' && item.previewOnOpen) {
          const position = row.get_children().indexOf(row.label);
          row.remove_child(row.label);
          const content = new St.BoxLayout({ x_expand: true });
          content.set_vertical(true);
          content.add_child(row.label);
          row.previewLabel = new St.Label({
            text: '',
            style_class: 'ci-command-preview',
            x_expand: true,
          });
          row.previewLabel.opacity = 205;
          content.add_child(row.previewLabel);
          row.insert_child_at_index(content, position);
          this._updateCommandPreviewRow(row);
        }
        if (!generated) {
          this._makePasteItemDraggable(row);
          this._makePasteItemDropTarget(row);
        }
        row.connect('key-focus-in', () => {
          if (generated) this._generatedSelectionText = row.entry.text;
          if (!this._focusingVisibleSearchTail)
            ensureActorVisibleInScrollView(this._pasteSetScroll, row);
        });
        row.shortcutLabel = new St.Label({
          style_class: 'ci-shortcut-number',
          y_align: Clutter.ActorAlign.CENTER,
        });
        row.insert_child_at_index(row.shortcutLabel, 1);
        row.connect('activate', () => {
          // Keep the grab until asynchronous paste releases it itself.
          GObject.signal_stop_emission_by_name(row, 'activate');
          if (!this._quickPasteBusy && !this._draggingPasteItem)
            this._activatePasteEntry(row.entry);
        });
        row._moveButtons = [];
        const rowActions = generated
          ? []
          : [
              [
                'go-up-symbolic',
                _('Move up'),
                () =>
                  this._changePasteSet(() =>
                    this._pasteSets.move(set.id, item.id, -1),
                  ),
                position > 0,
              ],
              [
                'go-down-symbolic',
                _('Move down'),
                () =>
                  this._changePasteSet(() =>
                    this._pasteSets.move(set.id, item.id, 1),
                  ),
                position < set.items.length - 1,
              ],
              [
                'document-edit-symbolic',
                _('Edit name and content'),
                () => this._editPasteSetItem(set.id, item),
                true,
              ],
              [
                'edit-delete-symbolic',
                _('Delete item'),
                () => this._confirmPasteSetDelete(set.id, item),
                true,
              ],
            ];
        for (const [icon, label, action, enabled] of rowActions) {
          const button = this._setActionButton(icon, label, action);
          this._styleRowAction(button);
          button.reactive = button.can_focus = enabled;
          button.opacity = enabled ? 255 : 80;
          row.add_child(button);
          if (icon === 'go-up-symbolic' || icon === 'go-down-symbolic')
            row._moveButtons.push(button);
        }
        this._pasteSetSection.addMenuItem(row, index);
        orderedRows.splice(index, 0, row);
      });
      if (!items.length) {
        const empty = new PopupMenu.PopupMenuItem(
          query
            ? _('No matching items')
            : generated
              ? generation?.state === 'pending'
                ? _('Generating items…')
                : generation?.state === 'error'
                  ? format(
                      _('Could not generate items: %s'),
                      generation.error.message,
                    )
                  : generation?.state === 'idle'
                    ? _(
                        'Automatic generation paused. Use Refresh to load items.',
                      )
                    : generation?.state === 'stopped'
                      ? _('Generation stopped. Use Refresh to try again.')
                      : _('The command returned no items.')
              : _('Drag a history item onto this tab to add it'),
          { reactive: false, can_focus: false },
        );
        this._pasteSetSection.addMenuItem(empty);
      }
    }
    if (!set) this._pasteSetSection.removeAll();
    this._applyPasteSetVisibility();
    this._updateCandidateNumbers();
    this._updatePasteTabScroll();
    this._queuePreviewPriorityUpdate();
  }

  _cancelPreviewPriorityUpdate() {
    if (!this._previewPriorityIdle) return;
    GLib.Source.remove(this._previewPriorityIdle);
    this._previewPriorityIdle = undefined;
  }

  _queuePreviewPriorityUpdate() {
    if (
      this._previewPriorityIdle ||
      this._destroyed ||
      PRIVATE_MODE ||
      !this.menu.isOpen ||
      this._previewsPaused ||
      !this._commandPreviews?.queue.length
    )
      return;
    this._previewPriorityIdle = GLib.idle_add(
      GLib.PRIORITY_DEFAULT_IDLE,
      () => {
        this._previewPriorityIdle = undefined;
        this._prioritizeVisiblePreviews();
        return GLib.SOURCE_REMOVE;
      },
    );
  }

  _prioritizeVisiblePreviews() {
    if (
      this._destroyed ||
      PRIVATE_MODE ||
      !this.menu.isOpen ||
      this._previewsPaused ||
      !this._commandPreviews?.queue.length
    )
      return;
    const crossSearch = this._isCrossTabSearch();
    const scroll = crossSearch
      ? this._searchResultsScroll
      : this._pasteSetScroll;
    const section = crossSearch
      ? this._searchResultsSection
      : this._pasteSetSection;
    if (!scroll?.mapped || (!crossSearch && this._activePasteTab === 'history'))
      return;
    const [, top] = scroll.get_transformed_position();
    const [, height] = scroll.get_transformed_size();
    if (height <= 0) return;
    const ids = [];
    for (const row of section._getMenuItems()) {
      if (!row.mapped || row.entry?.kind !== 'command') continue;
      const [, y] = row.get_transformed_position();
      const [, rowHeight] = row.get_transformed_size();
      if (rowHeight > 0 && y < top + height && y + rowHeight > top)
        ids.push(row.entry.id);
    }
    this._commandPreviews.prioritize(ids);
  }

  _updateCommandPreviewRow(row) {
    if (!row.previewLabel) return;
    const record = this._commandPreviews?.get(row.entry);
    row.previewLabel.text = this._previewsPaused
      ? _('Automatic previews paused')
      : record?.state === 'ready'
        ? previewSummary(record.text)
        : record?.state === 'error'
          ? _('Preview unavailable')
          : _('Generating preview…');
    this._setCandidateAccessibleName(row);
  }

  _changePasteSet(change) {
    if (this._quickPasteBusy || this._destroyed) return;
    try {
      change();
      this._renderPasteSets();
    } catch (error) {
      this._showNotification(_('Could not save paste sets'), error.message);
    }
  }

  _openPasteSetDialog(dialog, candidateId = null) {
    if (this._quickPasteBusy || this._destroyed) {
      dialog.destroy();
      return;
    }
    const preservePanel =
      this.menu.isOpen && Boolean(this.searchEntry.get_text());
    if (!preservePanel) this.menu.close();
    this._pasteSetDialog?.destroy();
    this._pasteSetDialog = dialog;
    dialog.connectObject(
      'closed',
      () => {
        if (this._pasteSetDialog === dialog) this._pasteSetDialog = undefined;
      },
      this,
    );
    if (preservePanel) {
      const focus = global.stage.get_key_focus();
      const candidate = this._visiblePasteCandidates().find(
        (row) => row === focus || (focus && row.contains(focus)),
      );
      this._openPanelModal(() => {
        dialog.open();
        return dialog;
      }, candidateId ?? candidate?.entry.id);
    } else dialog.open();
  }

  _destroyTabContextMenu() {
    this._tabContextMenu?.destroy();
    this._tabContextMenu = undefined;
  }

  _openTabContextMenu(button, id) {
    if (
      this._destroyed ||
      this._quickPasteBusy ||
      !this.menu.isOpen ||
      !this._pasteSets
    )
      return;
    if (
      id !== 'history' &&
      !this._pasteSets.data.sets.some((set) => set.id === id)
    )
      return;
    this._destroyTabContextMenu();
    if (this._initialFocusCallbackId) {
      GLib.Source.remove(this._initialFocusCallbackId);
      this._initialFocusCallbackId = undefined;
    }
    const menu = new PopupMenu.PopupMenu(button, 0.5, St.Side.TOP);
    this._tabContextMenu = menu;
    Main.uiGroup.add_child(menu.actor);
    menu.actor.hide();
    this._tabContextManager ??= new PopupMenu.PopupMenuManager(this);
    this._tabContextManager.addMenu(menu);
    const edit = new PopupMenu.PopupMenuItem(_('Edit tab…'));
    menu.addMenuItem(edit);
    edit.connect('activate', () => {
      menu.close();
      this._editCurrentPasteTab(id);
    });
    if (id !== 'history') {
      const remove = new PopupMenu.PopupMenuItem(_('Delete tab…'));
      menu.addMenuItem(remove);
      remove.connect('activate', () => {
        menu.close();
        this._confirmPasteSetDelete(id);
      });
    }
    menu.open();
    edit.grab_key_focus();
  }

  _editCurrentPasteTab(id = this._activePasteTab) {
    if (!this._pasteSets || this._quickPasteBusy || this._destroyed) return;
    const set = this._pasteSets.data.sets.find((item) => item.id === id);
    const name =
      id === 'history'
        ? this._pasteSets.data.historyName || _('History')
        : set?.name;
    if (!name) return;
    this._openPasteSetDialog(
      new PasteSetDialog(
        _('Edit tab'),
        name,
        id === 'history' ? null : set.command || '',
        (nextName, command, options = {}) => {
          if (this._destroyed) return;
          if (id === 'history') this._pasteSets.renameHistory(nextName);
          else
            this._pasteSets.configure(id, nextName, {
              kind: options.kind === 'command' ? 'generated' : 'manual',
              command,
              executionMode: options.executionMode,
              runOnSearch: options.runOnSearch,
              runOnOpen: options.runOnOpen,
            });
          this._renderPasteSets();
        },
        id === 'history' ? null : () => this._confirmPasteSetDelete(id),
        {
          tabEditor: id !== 'history',
          kind: set?.kind === 'generated' ? 'command' : 'text',
          executionMode: set?.executionMode || 'direct',
          runOnSearch: set?.runOnSearch === true,
          runOnOpen: set?.runOnOpen !== false,
          trimTrailingNewlines: false,
          canPreview: () => !PRIVATE_MODE && !this._destroyed,
        },
      ),
    );
  }

  _editPasteSetName(id = null, initialText = null, candidateId = null) {
    if (!this._pasteSets) return;
    const set = this._pasteSets.data.sets.find((item) => item.id === id);
    this._openPasteSetDialog(
      new PasteSetDialog(
        id ? _('Rename paste set') : _('Create paste set'),
        set?.name || '',
        initialText === null ? set?.command || '' : null,
        (name, command, options = {}) => {
          if (this._destroyed) return;
          if (initialText === null) {
            const configuration = {
              kind: options.kind === 'command' ? 'generated' : 'manual',
              command,
              executionMode: options.executionMode,
              runOnSearch: options.runOnSearch,
              runOnOpen: options.runOnOpen,
            };
            if (id) this._pasteSets.configure(id, name, configuration);
            else
              this._activePasteTab = this._pasteSets.create(
                name,
                configuration,
              );
          } else if (id) this._pasteSets.rename(id, name);
          else {
            // Create and add atomically when capturing a history item.
            const newId = GLib.uuid_string_random();
            this._pasteSets.change((sets) =>
              sets.push({
                id: newId,
                name,
                items: [
                  {
                    id: GLib.uuid_string_random(),
                    name: '',
                    kind: 'text',
                    text: initialText,
                  },
                ],
              }),
            );
            this._activePasteTab = newId;
          }
          this._renderPasteSets();
        },
        null,
        {
          tabEditor: initialText === null,
          kind: set?.kind === 'generated' ? 'command' : 'text',
          executionMode: set?.executionMode || 'direct',
          runOnSearch: set?.runOnSearch === true,
          runOnOpen: set?.runOnOpen !== false,
          trimTrailingNewlines: false,
          canPreview: () => !PRIVATE_MODE && !this._destroyed,
        },
      ),
      candidateId,
    );
  }

  _editPasteSetItem(setId, item = null) {
    this._openPasteSetDialog(
      new PasteSetDialog(
        item ? _('Edit paste item') : _('Add paste item'),
        item?.name || '',
        (item?.kind === 'command' ? item.command : item?.text) || '',
        (name, text, options) => {
          if (this._destroyed) return;
          this._pasteSets.put(setId, {
            id: item?.id,
            name,
            ...options,
            text: options.kind === 'command' ? '' : text,
            command: options.kind === 'command' ? text : undefined,
          });
          this._renderPasteSets();
        },
        null,
        {
          kind: item?.kind || 'text',
          executionMode: item?.executionMode || 'direct',
          trimTrailingNewlines: item?.trimTrailingNewlines !== false,
          previewOnOpen: item?.previewOnOpen === true,
          canPreview: () => !PRIVATE_MODE && !this._destroyed,
        },
      ),
      item?.id,
    );
  }

  _addToPasteSet(text, candidateId = null) {
    if (!this._pasteSets || this._quickPasteBusy) return;
    const sets = this._pasteSets.data.sets.filter(
      (set) => set.kind !== 'generated',
    );
    if (!sets.length) {
      this._editPasteSetName(null, text, candidateId);
      return;
    }
    this._openPasteSetDialog(
      new PasteSetTargetDialog(sets, (id) => {
        if (this._destroyed) return;
        this._pasteSets.put(id, { name: '', text });
        this._renderPasteSets();
      }),
      candidateId,
    );
  }

  _confirmPanelAction(
    title,
    message,
    detail,
    accept,
    cancel,
    action,
    candidateId = null,
  ) {
    return this._openPanelModal(
      () => openConfirmDialog(title, message, detail, accept, cancel, action),
      candidateId,
    );
  }

  _openPanelModal(open, candidateId = null) {
    if (this._destroyed || this._quickPasteBusy) return;
    if (this._initialFocusCallbackId) {
      GLib.Source.remove(this._initialFocusCallbackId);
      this._initialFocusCallbackId = undefined;
    }
    const candidates = this._visiblePasteCandidates();
    const selected = candidateId ?? this._focusedHistoryCandidate()?.entry.id;
    const index = Math.max(
      0,
      candidates.findIndex((row) => row.entry.id === selected),
    );
    // Keep only this popup's system-modal handler from closing it while our
    // confirmation opens. Other system dialogs and other panels keep their policy.
    const handler = this.menu.isOpen ? this.menu._systemModalOpenedId : 0;
    if (handler) GObject.signal_handler_block(Main.layoutManager, handler);
    let dialog;
    try {
      dialog = open();
    } finally {
      if (
        handler &&
        GObject.signal_handler_is_connected(Main.layoutManager, handler)
      )
        GObject.signal_handler_unblock(Main.layoutManager, handler);
    }
    if (dialog && this.menu.actor) {
      const parent = this.menu.actor.get_parent();
      const modalGroup = Main.layoutManager.modalDialogGroup;
      if (parent === modalGroup.get_parent())
        parent.set_child_below_sibling(this.menu.actor, modalGroup);
    }
    dialog?.connectObject(
      'closed',
      () => {
        if (this._destroyed || !this.menu.isOpen) return;
        this.menu.actor
          ?.get_parent()
          ?.set_child_above_sibling(this.menu.actor, null);
        const remaining = this._visiblePasteCandidates();
        const next =
          remaining.find((row) => row.entry.id === selected) ||
          remaining[Math.min(index, remaining.length - 1)];
        global.stage.set_key_focus(next || this.searchEntry);
      },
      this,
    );
  }

  _confirmPasteSetDelete(setId, item = null) {
    const set = this._pasteSets.data.sets.find((entry) => entry.id === setId);
    if (!set) return;
    this._confirmPanelAction(
      item ? _('Delete this item?') : _('Delete this paste set?'),
      item ? item.name || _('Selected item') : set.name,
      item
        ? _('This item will be removed from the paste set.')
        : _('All items in this paste set will also be deleted.'),
      _('Delete'),
      _('Cancel'),
      () => {
        if (this._destroyed) return;
        this._changePasteSet(() =>
          item
            ? this._pasteSets.removeItem(setId, item.id)
            : this._pasteSets.remove(setId),
        );
      },
      item?.id,
    );
  }

  _setMenuWidth() {
    const display = global.display;
    const screen_width = display.get_monitor_geometry(
      display.get_primary_monitor(),
    ).width;

    this.menu.actor.width = screen_width * (WINDOW_WIDTH_PERCENTAGE / 100);
  }

  _handleGlobalKeyEvent(event) {
    if (this._pathExplorer?.actor.visible) return Clutter.EVENT_PROPAGATE;
    return (
      this._handleCtrlSelectKeyEvent(event) ||
      this._handleSettingsKeyEvent(event) ||
      this._handleFocusSearchKeyEvent(event)
    );
  }

  _createModeButton(icon, description, key) {
    const button = new St.Button({
      style_class: 'ci-mode-button',
      can_focus: true,
      accessible_role: Atk.Role.TOGGLE_BUTTON,
      child: new St.Icon({ icon_name: icon, style_class: 'popup-menu-icon' }),
    });
    button.modeDescription = description;
    button.connect('clicked', () => {
      if (key === SettingsFields.KEEP_MENU_OPEN) {
        if (this._quickPasteBusy) return;
        if (this._keepMenuOpen) {
          this._choosingPasteAction = false;
          this.settings.set_boolean(key, false);
        } else {
          this._pasteAfterAction = 'none';
          this._choosingPasteAction = false;
          this.settings.set_boolean(key, true);
        }
      } else if (key === SettingsFields.PAUSE_COMMAND_PREVIEWS) {
        this._togglePreviewPause();
      } else {
        this.settings.set_boolean(key, !this.settings.get_boolean(key));
      }
    });
    button.connect('notify::hover', () => {
      if (button.hover) this._showModeHint(button);
      else this._hideModeHint();
    });
    button.connect('key-focus-in', () => this._showModeHint(button));
    button.connect('key-focus-out', () => this._hideModeHint());
    return button;
  }

  _buildPasteActionChooser(section) {
    this._pasteAfterAction = 'none';
    this._pasteActionRow = new St.BoxLayout({
      style_class: 'ci-paste-action-row',
    });
    this._pasteActionRow.add_child(
      new St.Label({
        text: _('After paste'),
        y_align: Clutter.ActorAlign.CENTER,
      }),
    );
    this._pasteActionButtons = [];
    for (const [value, label] of [
      ['none', _('No action')],
      ['enter', 'Enter'],
      ['tab', 'Tab'],
    ]) {
      const button = new St.Button({
        label,
        can_focus: true,
        style_class: 'ci-paste-action-choice',
        accessible_role: Atk.Role.TOGGLE_BUTTON,
        accessible_name:
          value === 'none'
            ? _('No key after paste')
            : format(_('Send %s after paste'), label),
      });
      button.connect('clicked', () => {
        if (this._quickPasteBusy) return;
        this._pasteAfterAction = value;
        this._choosingPasteAction = false;
        if (!this._keepMenuOpen)
          this.settings.set_boolean(SettingsFields.KEEP_MENU_OPEN, true);
        this._updatePasteActionChooser();
      });
      this._pasteActionButtons.push([value, button]);
      this._pasteActionRow.add_child(button);
    }
    section.actor.add_child(this._pasteActionRow);
  }

  _updatePasteActionChooser() {
    if (!this._pasteActionRow) return;
    if (!this._keepMenuOpen && !this._choosingPasteAction)
      this._pasteAfterAction = 'none';
    this._pasteActionRow.visible = Boolean(
      this._keepMenuOpen || this._choosingPasteAction,
    );
    for (const [value, button] of this._pasteActionButtons) {
      if (value === this._pasteAfterAction) {
        button.add_style_pseudo_class('checked');
        button.add_accessible_state(Atk.StateType.CHECKED);
      } else {
        button.remove_style_pseudo_class('checked');
        button.remove_accessible_state(Atk.StateType.CHECKED);
      }
    }
  }

  _syncModeButtons() {
    this._updatePasteActionChooser();
    for (const [button, active] of [
      [this.privateModeMenuItem, PRIVATE_MODE],
      [this.keepMenuOpenItem, this._keepMenuOpen],
      [this.pausePreviewsItem, this._previewsPaused],
    ]) {
      button.accessible_name = format(
        _('%s: %s'),
        button.modeDescription,
        active ? _('On') : _('Off'),
      );
      if (active) {
        button.add_style_pseudo_class('checked');
        button.add_accessible_state(Atk.StateType.CHECKED);
      } else {
        button.remove_style_pseudo_class('checked');
        button.remove_accessible_state(Atk.StateType.CHECKED);
      }
    }
    this._hideModeHint();
  }

  _hideModeHint() {
    this._modeHint?.destroy();
    this._modeHint = undefined;
  }

  _showModeHint(button) {
    this._hideModeHint();
    if (!this.menu.isOpen || this._destroyed) return;
    const monitor = Main.layoutManager.findMonitorForActor(button);
    if (!monitor) return;
    const hint = new St.Label({
      text: button.accessible_name,
      style_class: 'ci-copy-bubble',
      reactive: false,
      can_focus: false,
    });
    this._modeHint = hint;
    Main.uiGroup.add_child(hint);
    const [, width] = hint.get_preferred_width(-1);
    const [, height] = hint.get_preferred_height(width);
    const [x, y] = button.get_transformed_position();
    hint.set_size(width, height);
    hint.set_position(
      Math.max(
        monitor.x + 6,
        Math.min(x, monitor.x + monitor.width - width - 6),
      ),
      Math.max(monitor.y + 6, y - height - 6),
    );
  }

  _captureQuickPasteKey(event) {
    const type = event.type();
    if (!this.menu.isOpen) return Clutter.EVENT_PROPAGATE;
    if (
      type !== Clutter.EventType.KEY_PRESS &&
      type !== Clutter.EventType.KEY_RELEASE
    )
      return Clutter.EVENT_PROPAGATE;
    const code = event.get_key_code();
    if (type === Clutter.EventType.KEY_RELEASE) {
      this._quickPasteKeysHeld.delete(code);
      return this._quickPasteBusy
        ? Clutter.EVENT_STOP
        : Clutter.EVENT_PROPAGATE;
    }
    // Only the initiating number key needs event-based tracking. Modifier
    // state is checked separately and IME can replay modifier presses.
    // Escape first cancels IME composition; only a later Escape closes.
    if (
      event.get_key_symbol() === Clutter.KEY_Escape &&
      this._isSearchActor(global.stage.get_key_focus()) &&
      this.searchEntry?.clutter_text?.has_preedit()
    ) {
      // Keep PopupMenu's own Escape handler from closing during composition.
      this.searchEntry.clutter_text.event(event, false);
      return Clutter.EVENT_STOP;
    }
    if (this._quickPasteBusy) {
      // Allow closing while a command or paste is in progress.
      const bits = modifierBits(event.get_state(), Clutter.ModifierType);
      if (
        event.get_key_symbol() === Clutter.KEY_Escape ||
        ((bits === 1 ||
          (this._historyPasteModifiers > 0 &&
            bits === this._historyPasteModifiers)) &&
          event.get_key_unicode() === '0')
      )
        this.menu.close();
      return Clutter.EVENT_STOP;
    }
    if (this._pathEnabled && !PRIVATE_MODE && this.entries) {
      const symbol = event.get_key_symbol();
      const bits = modifierBits(event.get_state(), Clutter.ModifierType);
      const inEntry = this._isSearchActor(global.stage.get_key_focus());
      if (this._pathExplorer.actor.visible) {
        if (symbol === Clutter.KEY_Escape) {
          this._leavePathMode(true);
          return Clutter.EVENT_STOP;
        }
        if (!bits && this._pathExplorer.handleKey(event, inEntry))
          return Clutter.EVENT_STOP;
        if (
          !inEntry &&
          (bits === 0 || bits === 4) &&
          (event.get_key_unicode() || symbol === Clutter.KEY_BackSpace)
        ) {
          const text = this.searchEntry.clutter_text;
          text.grab_key_focus();
          text.event(event, false);
          return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
      }
      if (
        inEntry &&
        !bits &&
        symbol === Clutter.KEY_Tab &&
        !this.searchEntry.clutter_text.has_preedit() &&
        (this.searchEntry.get_text() === '~' ||
          isPathQuery(this.searchEntry.get_text()))
      ) {
        this._generatedTabs?.endSearch();
        this._generatedTabs?.suspend();
        this._commandPreviews?.clear();
        this._pathExplorer.start();
        this._allTabsCheck.hide();
        this._tabsScroll.hide();
        this._footerSection.actor.hide();
        this._applyPasteSetVisibility();
        return Clutter.EVENT_STOP;
      }
      const ch =
        symbol === Clutter.KEY_asciitilde ? '~' : event.get_key_unicode();
      if (
        !inEntry &&
        (bits === 0 || bits === 4) &&
        (ch === '~' || (ch === '/' && !this.searchEntry.get_text()))
      ) {
        if (this._initialFocusCallbackId) {
          GLib.Source.remove(this._initialFocusCallbackId);
          this._initialFocusCallbackId = undefined;
        }
        const text = this.searchEntry.clutter_text;
        text.grab_key_focus();
        text.delete_selection();
        text.insert_text(ch, text.get_cursor_position());
        return Clutter.EVENT_STOP;
      }
    }
    if (this._handleSearchToggleKeyEvent?.(event)) return Clutter.EVENT_STOP;
    if (this._handleSearchLastKeyEvent?.(event)) return Clutter.EVENT_STOP;
    if (this._handleCtrlSelectKeyEvent(event)) return Clutter.EVENT_STOP;
    const symbol = event.get_key_symbol();
    if (symbol === Clutter.KEY_Escape) {
      this.menu.close();
      return Clutter.EVENT_STOP;
    }
    if (
      this._pasteSets &&
      [
        Clutter.KEY_Left,
        Clutter.KEY_Right,
        Clutter.KEY_KP_Left,
        Clutter.KEY_KP_Right,
      ].includes(symbol) &&
      modifierBits(event.get_state(), Clutter.ModifierType) === 0 &&
      !this._isSearchActor(global.stage.get_key_focus())
    ) {
      this._cyclePasteTab(
        [Clutter.KEY_Left, Clutter.KEY_KP_Left].includes(symbol) ? -1 : 1,
      );
      return Clutter.EVENT_STOP;
    }
    if (
      [Clutter.KEY_Tab, Clutter.KEY_ISO_Left_Tab].includes(symbol) &&
      (modifierBits(event.get_state(), Clutter.ModifierType) & ~4) === 0
    ) {
      const backward =
        symbol === Clutter.KEY_ISO_Left_Tab ||
        Boolean(modifierBits(event.get_state(), Clutter.ModifierType) & 4);
      return this._focusNextMenuControl(backward)
        ? Clutter.EVENT_STOP
        : Clutter.EVENT_PROPAGATE;
    }
    if (
      global.stage.get_key_focus() instanceof St.Button &&
      [Clutter.KEY_space, Clutter.KEY_Return, Clutter.KEY_KP_Enter].includes(
        symbol,
      )
    )
      return Clutter.EVENT_PROPAGATE;
    if (
      [
        Clutter.KEY_Up,
        Clutter.KEY_Down,
        Clutter.KEY_KP_Up,
        Clutter.KEY_KP_Down,
      ].includes(symbol) &&
      modifierBits(event.get_state(), Clutter.ModifierType) === 0
    )
      return Clutter.EVENT_PROPAGATE;
    if (
      [
        Clutter.KEY_Control_L,
        Clutter.KEY_Control_R,
        Clutter.KEY_Shift_L,
        Clutter.KEY_Shift_R,
        Clutter.KEY_Alt_L,
        Clutter.KEY_Alt_R,
        Clutter.KEY_Super_L,
        Clutter.KEY_Super_R,
        Clutter.KEY_Meta_L,
        Clutter.KEY_Meta_R,
        Clutter.KEY_ISO_Level3_Shift,
      ].includes(symbol)
    )
      return Clutter.EVENT_PROPAGATE;
    if (this._isSearchActor(global.stage.get_key_focus()))
      return Clutter.EVENT_PROPAGATE;
    if (
      [Clutter.KEY_Return, Clutter.KEY_KP_Enter].includes(symbol) &&
      modifierBits(event.get_state(), Clutter.ModifierType) === 0
    ) {
      const focused = global.stage.get_key_focus();
      const candidates = this._visiblePasteCandidates();
      const candidate = candidates.find((item) => item === focused);
      if (candidate) {
        this._activatePasteEntry(candidate.entry);
        return Clutter.EVENT_STOP;
      }
      // Preserve Enter activation for action buttons, rather than closing.
      return Clutter.EVENT_PROPAGATE;
    }
    // Keep slash as a focus-only shortcut; letters and digits start typing.
    if (
      event.get_key_unicode() === '/' &&
      modifierBits(event.get_state(), Clutter.ModifierType) === 0
    ) {
      global.stage.set_key_focus(this.searchEntry);
      return Clutter.EVENT_STOP;
    }
    const bits = modifierBits(event.get_state(), Clutter.ModifierType);
    const target =
      this._historyPasteModifiers > 0 && bits === this._historyPasteModifiers
        ? 'history'
        : null;
    const digit = event.get_key_unicode();
    if (
      target &&
      (/^[1-9]$/.test(digit) || (bits & 4 && code >= 10 && code <= 18))
    )
      return Clutter.EVENT_STOP;
    if (this._handleTypeToSearch(event)) return Clutter.EVENT_STOP;
    // Unassigned keys belong to the focused Shell control/input method.
    // Close only on explicit actions, never by guessing an unfamiliar key.
    return Clutter.EVENT_PROPAGATE;
  }

  _focusNextMenuControl(backward) {
    const order = [];
    const collect = (actor) => {
      if (!actor?.visible) return;
      if (actor.can_focus && actor.reactive) {
        order.push(actor);
        return;
      }
      for (const child of actor.get_children()) collect(child);
    };
    collect(this.searchEntry);
    collect(this._allTabsCheck);
    collect(this._tabsBox);
    const rows = this._visiblePasteCandidates();
    for (const row of rows) {
      if (row.visible && row.can_focus && row.reactive) order.push(row);
      for (const child of row.get_children()) collect(child);
    }
    collect(this._footerActions);
    collect(this._pasteActionRow);
    if (!order.length) return false;
    let focused = global.stage.get_key_focus();
    let index = -1;
    while (focused && index < 0) {
      index = order.indexOf(focused);
      focused = focused.get_parent();
    }
    const next =
      index < 0
        ? backward
          ? order[order.length - 1]
          : order[0]
        : order[(index + (backward ? -1 : 1) + order.length) % order.length];
    global.stage.set_key_focus(next);
    const row = rows.find((item) => item === next || item.contains(next));
    if (row)
      ensureActorVisibleInScrollView(
        this._isCrossTabSearch?.()
          ? this._searchResultsScroll
          : row.entry.pasteSetItem
            ? this._pasteSetScroll
            : this.historyScrollView,
        row,
      );
    return true;
  }

  _isSearchActor(actor) {
    for (let current = actor; current; current = current.get_parent()) {
      if (current === this.searchEntry) return true;
    }
    return false;
  }

  _quickPasteKeysAreHeld() {
    return (
      this._quickPasteKeysHeld.size > 0 ||
      Boolean(
        global.get_pointer()[2] &
        (Clutter.ModifierType.CONTROL_MASK |
          Clutter.ModifierType.SHIFT_MASK |
          Clutter.ModifierType.MOD1_MASK |
          Clutter.ModifierType.MOD4_MASK |
          Clutter.ModifierType.SUPER_MASK),
      )
    );
  }

  _suspendQuickPasteInput() {
    const focus = global.stage.get_key_focus();
    this._quickPasteSearchFocus = this._isSearchActor(focus) ? focus : null;
    this._quickPasteFocusedCandidate = this._focusedHistoryCandidate(focus);
    this._quickPasteInputReleased = true;
    this._emitPasteGrabState(false);
    global.stage.set_key_focus(null);
  }

  _emitPasteGrabState(open) {
    this._changingPasteGrab = true;
    try {
      this.menu.emit('open-state-changed', open);
    } finally {
      this._changingPasteGrab = false;
    }
  }

  _resumeQuickPasteInput() {
    if (this._quickPasteInputTimer) {
      GLib.Source.remove(this._quickPasteInputTimer);
      this._quickPasteInputTimer = undefined;
    }
    if (!this._quickPasteInputReleased) return;
    this._quickPasteInputReleased = false;
    const previous = this._quickPasteFocusedCandidate;
    const searchFocus = this._quickPasteSearchFocus;
    this._quickPasteFocusedCandidate = undefined;
    this._quickPasteSearchFocus = null;
    if (!this._destroyed && this.menu.isOpen) {
      this._emitPasteGrabState(true);
      const target =
        searchFocus || (previous && this._focusedHistoryCandidate(previous));
      if (target) {
        if (this._initialFocusCallbackId) {
          GLib.Source.remove(this._initialFocusCallbackId);
          this._initialFocusCallbackId = undefined;
        }
        global.stage.set_key_focus(target);
      } else {
        global.stage.set_key_focus(
          this._visiblePasteCandidates()[0] || this.searchEntry,
        );
      }
    }
  }

  _focusedHistoryCandidate(actor = global.stage.get_key_focus()) {
    return this._visiblePasteCandidates().find((item) => item === actor);
  }

  _handleCtrlSelectKeyEvent(event) {
    if (!this.menu.isOpen) return;
    const bits = modifierBits(event.get_state(), Clutter.ModifierType);
    const target =
      this._historyPasteModifiers > 0 && bits === this._historyPasteModifiers
        ? 'history'
        : null;
    let digit = event.get_key_unicode();
    // Shift changes number-row symbols; Mutter uses XKB codes 10..19.
    const code = event.get_key_code();
    if (bits & 4 && !/^[0-9]$/.test(digit) && code >= 10 && code <= 19)
      digit = String((code - 9) % 10);
    if (!/^[0-9]$/.test(digit)) return;
    const index = Number(digit);
    if (index === 0 && (bits === 1 || target)) {
      this.menu.close();
      return true;
    }
    if (!target) return;
    if (this._quickPasteBusy) {
      return true;
    }
    if (index <= 0) {
      return;
    }

    const items = this._visiblePasteCandidates();
    if (index > items.length) {
      return;
    }

    this._quickPasteKeysHeld.add(event.get_key_code());
    this._quickPaste(items[index - 1].entry, {
      closeAfterPaste: !this._keepMenuOpen,
    });
    return true;
  }

  _quickPaste(
    entry,
    {
      closeAfterPaste = false,
      commitSelection = false,
      pasteShortcut = null,
      copyOnly = false,
    } = {},
  ) {
    if (PRIVATE_MODE || this._destroyed) {
      this._quickPasteKeysHeld?.clear();
      return;
    }
    const panelGeneration = this._panelGeneration;
    const epoch = this._clipboardQueryEpoch || 0;
    commitSelection =
      commitSelection && !this._keepMenuOpen && !entry.pasteSetItem;
    if (entry.pasteSetItem && entry.kind === 'command') {
      this._quickPasteCommand(entry, { closeAfterPaste });
      return;
    }
    if (entry.type !== DS.TYPE_TEXT || !global.display.focus_window) {
      this._quickPasteKeysHeld?.clear();
      return;
    }
    const target = global.display.focus_window;
    let shortcut;
    try {
      shortcut = pasteShortcut || this._capturePasteShortcut();
    } catch (error) {
      this._quickPasteKeysHeld?.clear();
      this._showNotification(_('Could not paste'), error.message);
      return;
    }
    const afterAction =
      !closeAfterPaste && this._keepMenuOpen ? this._pasteAfterAction : 'none';
    const generation = this._clipboardGeneration || 0;
    this._quickPasteBusy = true;
    const canStartPaste = () =>
      !this._destroyed &&
      !PRIVATE_MODE &&
      epoch === (this._clipboardQueryEpoch || 0) &&
      this.menu.isOpen &&
      panelGeneration === this._panelGeneration &&
      generation === (this._clipboardGeneration || 0);
    const onRead = (_clipboard, original, readError) => {
      if (!canStartPaste()) {
        this._endQuickPasteTracking();
        return;
      }
      const keepSelectedText =
        this._allowTextOnlyFallback &&
        readError?.code === 'previous-text-unavailable';
      if (
        readError &&
        !keepSelectedText &&
        !(
          readError.code === 'secret-clipboard' &&
          (entry.secret || commitSelection)
        )
      ) {
        this._endQuickPasteTracking();
        if (readError.code === 'text-only-fallback-disabled')
          this._showNotification(
            readError.message,
            _(
              'To prioritize the selected item, enable “Paste the selected item even if the previous copy cannot be restored” in Settings.',
            ),
            (notification) =>
              notification.addAction(_('Open Settings'), () => {
                this.extension
                  .getSettings(SettingsFields.NAVIGATION_SCHEMA)
                  .set_int64('focus-fallback', GLib.get_real_time());
                this._openSettings();
              }),
          );
        else this._showNotification(readError.message, '');
        return;
      }
      // A null read has no restorable text (including an explicitly replaced image).
      if (
        (original != null && !textFitsLimit(original)) ||
        !textFitsLimit(entry.text)
      ) {
        this._endQuickPasteTracking();
        this._showNotification(_('Copied text exceeds the size limit.'), '');
        return;
      }
      let attempts = 0;
      // Wait for the physical shortcut keys to be released before injecting paste.
      this._quickPasteTimer = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        25,
        () => {
          if (!canStartPaste() || global.display.focus_window !== target) {
            this._quickPasteTimer = undefined;
            this._endQuickPasteTracking();
            return GLib.SOURCE_REMOVE;
          }
          if (this._quickPasteKeysAreHeld()) {
            if (++attempts < 80) return GLib.SOURCE_CONTINUE;
            this._quickPasteTimer = undefined;
            this._endQuickPasteTracking();
            this._showNotification(
              _('Could not paste'),
              _('Timed out waiting for the shortcut keys to be released.'),
            );
            return GLib.SOURCE_REMOVE;
          }
          this._quickPasteTimer = undefined;
          this._quickPasteState = {
            panelGeneration,
            original,
            changed: false,
            keepClipboard: keepSelectedText,
            clipboardWriteAttempted: false,
          };
          if (entry.secret) {
            this._pasteSecret(
              entry,
              target,
              shortcut,
              closeAfterPaste,
              copyOnly,
              afterAction,
              copyOnly ||
                keepSelectedText ||
                readError?.code === 'secret-clipboard',
            );
            return GLib.SOURCE_REMOVE;
          }
          let wroteSelection = false;
          try {
            if (this.menu.isOpen) this._suspendQuickPasteInput();
            this._quickPasteState.clipboardWriteAttempted = true;
            Clipboard.set_text(St.ClipboardType.CLIPBOARD, entry.text);
            wroteSelection = true;
            if (keepSelectedText && !commitSelection)
              this._setCurrentClipboardEntry(entry, false);
            this._sendQuickPasteKeys(closeAfterPaste, shortcut);
          } catch (error) {
            if (wroteSelection && original == null)
              this._pendingClipboardCopy = true;
            this._finishQuickPaste(true);
            this._showNotification(_('Could not paste'), error.message);
            return GLib.SOURCE_REMOVE;
          }
          // A successful temporary paste into a previously empty clipboard clears it again.
          this._quickPasteState.original ??= '';
          if (commitSelection && !entry.pasteSetItem) {
            this._quickPasteState.keepClipboard = true;
            this._moveEntryFirst(entry);
            this._setCurrentClipboardEntry(entry, false);
          }
          this._schedulePasteCompletion(target, afterAction, epoch);
          if (keepSelectedText) {
            try {
              if (
                this.settings.get_boolean(SettingsFields.SHOW_FALLBACK_BUBBLE)
              )
                this._copyFeedback.showFallbackPaste();
            } catch (error) {
              console.error(error);
            }
          }
          return GLib.SOURCE_REMOVE;
        },
      );
    };
    try {
      this._readClipboard(St.ClipboardType.CLIPBOARD, onRead, {
        requireRestorableText: !commitSelection,
        allowTextOnlyFallback: this._allowTextOnlyFallback,
      });
    } catch (error) {
      this._endQuickPasteTracking();
      this._showNotification(
        _('Could not read clipboard text.'),
        error.message,
      );
    }
  }

  _cancelPasteCommand() {
    const running = this._pasteCommandRun;
    if (!running) return;
    this._pasteCommandRun = undefined;
    try {
      running.cancel();
    } catch (error) {
      console.error(error);
    } finally {
      this._endQuickPasteTracking();
    }
  }

  _quickPasteCommand(
    entry,
    { closeAfterPaste = false, copyOnly = false } = {},
  ) {
    if (this._quickPasteBusy) return;
    if (PRIVATE_MODE || this._destroyed || !global.display.focus_window) {
      this._quickPasteKeysHeld?.clear();
      return;
    }
    const target = global.display.focus_window;
    let pasteShortcut;
    const generation = this._clipboardGeneration || 0;
    const epoch = this._clipboardQueryEpoch || 0;
    this._quickPasteBusy = true;
    let running;
    try {
      pasteShortcut = this._capturePasteShortcut();
      if (entry.previewOnOpen && !this._previewsPaused) {
        const request = this._commandPreviews?.request(entry);
        if (!request) {
          this._endQuickPasteTracking();
          this._showNotification(_('Preview unavailable'), '');
          return;
        }
        running = {
          promise: request.promise,
          preview: true,
          cancel: () => {
            request.cancel();
            this._commandPreviews?.clear();
          },
        };
      } else {
        running = runCommand(entry.command, {
          trimTrailingNewlines: entry.trimTrailingNewlines,
          executionMode: entry.executionMode,
        });
      }
    } catch (error) {
      this._endQuickPasteTracking();
      this._showNotification(_('Could not execute the command'), error.message);
      return;
    }
    this._pasteCommandRun = running;
    running.promise
      .then((text) => {
        if (this._pasteCommandRun !== running) return;
        this._pasteCommandRun = undefined;
        const canUseOutput = () =>
          !this._destroyed &&
          !PRIVATE_MODE &&
          this.menu.isOpen &&
          global.display.focus_window === target &&
          generation === (this._clipboardGeneration || 0) &&
          epoch === (this._clipboardQueryEpoch || 0);
        const keepShortcut = !copyOnly && canUseOutput();
        let handedOff = false;
        try {
          this._endQuickPasteTracking({ keepShortcut });
          if (!canUseOutput()) return;
          // Pasting is temporary; explicit copy-only actions also enter history.
          const output = { ...entry, kind: 'text', text };
          if (copyOnly) this._copyPasteEntry(output);
          else if (keepShortcut) {
            this._quickPaste(output, { closeAfterPaste, pasteShortcut });
            handedOff = true;
          }
        } catch (error) {
          if (!this._destroyed)
            this._showNotification(
              copyOnly
                ? _('Could not copy command output')
                : _('Could not paste'),
              error.message,
            );
        } finally {
          if (keepShortcut && !handedOff) this._quickPasteKeysHeld?.clear();
        }
      })
      .catch((error) => {
        if (this._pasteCommandRun !== running) return;
        this._pasteCommandRun = undefined;
        this._endQuickPasteTracking();
        if (!this._destroyed)
          this._showNotification(
            _('Could not execute the command'),
            error.message,
          );
      });
  }

  _schedulePasteCompletion(target, afterAction, epoch) {
    const state = this._quickPasteState;
    if (this._quickPasteTimer) GLib.Source.remove(this._quickPasteTimer);
    // Allow time for the application to read the clipboard before cleanup.
    this._quickPasteTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
      this._quickPasteTimer = undefined;
      const cleanedUp = this._finishQuickPaste(true);
      if (
        cleanedUp &&
        afterAction !== 'none' &&
        state.panelGeneration === this._panelGeneration &&
        !state.changed &&
        !state.inputRecoveryFailed &&
        !PRIVATE_MODE &&
        epoch === (this._clipboardQueryEpoch || 0) &&
        !this._destroyed &&
        this.menu.isOpen &&
        global.display.focus_window === target &&
        this._keepMenuOpen &&
        !this._quickPasteKeysAreHeld()
      )
        this._sendPostPasteAction(afterAction);
      return GLib.SOURCE_REMOVE;
    });
  }

  _sendPostPasteAction(action) {
    if (PRIVATE_MODE || this._destroyed) return;
    const code = action === 'enter' ? 28 : action === 'tab' ? 15 : null;
    if (code === null) return;
    const finish = (error = null) => {
      try {
        try {
          this._endQuickPasteTracking();
        } finally {
          this._resumeQuickPasteInput();
        }
      } catch (cleanupError) {
        error ??= cleanupError;
      }
      if (error) this._showNotification(_('Could not paste'), error.message);
    };
    this._quickPasteBusy = true;
    try {
      this._suspendQuickPasteInput();
      this._sendKeyCodes([code]);
      this._quickPasteInputTimer = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        40,
        () => {
          this._quickPasteInputTimer = undefined;
          finish();
          return GLib.SOURCE_REMOVE;
        },
      );
    } catch (error) {
      finish(error);
    }
  }

  _sendKeyCodes(codes) {
    const keyboard = VirtualKeyboard();
    const time = GLib.get_monotonic_time();
    const held = [];
    let failure;
    try {
      for (const code of codes) {
        held.push(code);
        keyboard.notify_key(time, code, Clutter.KeyState.PRESSED);
      }
    } catch (error) {
      failure = error;
    } finally {
      for (const code of held.reverse()) {
        try {
          keyboard.notify_key(time, code, Clutter.KeyState.RELEASED);
        } catch (error) {
          failure ??= error;
        }
      }
    }
    if (failure) throw failure;
  }

  _capturePasteShortcut() {
    const appId =
      Shell.WindowTracker.get_default().get_focus_app()?.get_id() || '';
    return resolveShortcut(readOverrides(this.settings), appId);
  }

  _sendQuickPasteKeys(
    closeAfterPaste = false,
    shortcut = this._capturePasteShortcut(),
  ) {
    if (shortcut.custom) {
      sendShortcut(
        VirtualKeyboard(),
        shortcut,
        GLib.get_monotonic_time(),
        Clutter.KeyState,
      );
    } else {
      // Preserve the existing key-code path for applications without an override.
      this._sendKeyCodes([29, ...(shortcut.modifiers & 4 ? [42] : []), 47]);
    }
    if (closeAfterPaste) {
      this.menu.close();
      this._quickPasteInputReleased = false;
      this._quickPasteFocusedCandidate = undefined;
      this._quickPasteSearchFocus = null;
      return;
    }
    if (this._quickPasteInputTimer)
      GLib.Source.remove(this._quickPasteInputTimer);
    // Clipboard transfer does not need the keyboard grab to remain released.
    this._quickPasteInputTimer = GLib.timeout_add(
      GLib.PRIORITY_DEFAULT,
      40,
      () => {
        this._quickPasteInputTimer = undefined;
        try {
          this._resumeQuickPasteInput();
        } catch (error) {
          if (this._quickPasteState)
            this._quickPasteState.inputRecoveryFailed = true;
          this._showNotification(_('Could not paste'), error.message);
        }
        return GLib.SOURCE_REMOVE;
      },
    );
  }

  _finishQuickPaste(resume) {
    const state = this._quickPasteState;
    if (!state) return;
    this._quickPasteState = undefined;
    try {
      try {
        if (
          state.clipboardWriteAttempted &&
          state.original != null &&
          !state.changed &&
          (!state.secretToken ||
            this._canRevokeSecretOffer(state.secretToken)) &&
          !state.keepClipboard
        ) {
          this._quickPasteRestoring = true;
          Clipboard.set_text(St.ClipboardType.CLIPBOARD, state.original);
        }
      } finally {
        this._quickPasteRestoring = false;
        try {
          this._endQuickPasteTracking();
        } finally {
          if (resume) this._resumeQuickPasteInput();
        }
      }
    } catch (error) {
      if (this._destroyed) console.error(error);
      else this._showNotification(_('Could not paste'), error.message);
      return false;
    }
    return true;
  }

  _endQuickPasteTracking({ keepShortcut = false } = {}) {
    this._quickPasteBusy = false;
    if (!keepShortcut) this._quickPasteKeysHeld?.clear();
    try {
      if (this._pendingGeneratedRender) {
        this._pendingGeneratedRender = false;
        this._onGeneratedTabsChanged();
      }
    } finally {
      // Search rendering and an external copy are independent. A failed
      // redraw must not prevent capturing the user's next clipboard value.
      if (this._pendingClipboardCopy) {
        this._pendingClipboardCopy = false;
        if (!this._destroyed) this._queryClipboard(true);
      }
    }
  }

  _handleSettingsKeyEvent(event) {
    if (event.get_state() !== 12 || event.get_key_unicode() !== 's') {
      return;
    }

    this._openSettings();
    return true;
  }

  _handleTypeToSearch(event) {
    if (
      !this.menu.isOpen ||
      this._destroyed ||
      this._quickPasteBusy ||
      PRIVATE_MODE ||
      this._isSearchActor(global.stage.get_key_focus())
    )
      return false;
    const bits = modifierBits(event.get_state(), Clutter.ModifierType);
    const symbol = event.get_key_symbol();
    // Dedicated input-mode keysyms, not user-specific shortcuts such as Ctrl+Space.
    // Some standard modes (e.g. Romaji) are produced with an Alt modifier.
    const inputMode = [
      Clutter.KEY_Kanji,
      Clutter.KEY_Muhenkan,
      Clutter.KEY_Henkan_Mode,
      Clutter.KEY_Romaji,
      Clutter.KEY_Hiragana,
      Clutter.KEY_Katakana,
      Clutter.KEY_Hiragana_Katakana,
      Clutter.KEY_Zenkaku,
      Clutter.KEY_Hankaku,
      Clutter.KEY_Zenkaku_Hankaku,
      Clutter.KEY_Kana_Lock,
      Clutter.KEY_Kana_Shift,
      Clutter.KEY_Eisu_Shift,
      Clutter.KEY_Eisu_toggle,
      Clutter.KEY_Hangul,
    ].some((key) => key !== undefined && symbol === key);
    if (!inputMode && bits !== 0 && bits !== 4) return false;
    const composing =
      symbol === Clutter.KEY_Multi_key ||
      (symbol >= Clutter.KEY_dead_grave && symbol <= Clutter.KEY_dead_currency);
    if (
      !inputMode &&
      !composing &&
      !/^[\p{L}\p{N}]$/u.test(event.get_key_unicode())
    )
      return false;
    if (this._initialFocusCallbackId) {
      GLib.Source.remove(this._initialFocusCallbackId);
      this._initialFocusCallbackId = undefined;
    }
    const text = this.searchEntry.clutter_text;
    global.stage.set_key_focus(text);
    // Let Clutter/its input method process the original key, including the first
    // character and compose sequences. Consume the outer event to avoid repeats.
    text.event(event, false);
    return true;
  }

  _handleSearchLastKeyEvent(event) {
    if (
      !this.menu.isOpen ||
      !this.entries ||
      this._destroyed ||
      this._quickPasteBusy ||
      PRIVATE_MODE ||
      !this._isSearchActor(global.stage.get_key_focus()) ||
      ![Clutter.KEY_Up, Clutter.KEY_KP_Up].includes(event.get_key_symbol()) ||
      modifierBits(event.get_state(), Clutter.ModifierType) !== 0 ||
      this.searchEntry.clutter_text.has_preedit()
    )
      return false;
    if (this._initialFocusCallbackId) {
      GLib.Source.remove(this._initialFocusCallbackId);
      this._initialFocusCallbackId = undefined;
    }
    const scroll = this._isCrossTabSearch()
      ? this._searchResultsScroll
      : this._pasteSets && this._activePasteTab !== 'history'
        ? this._pasteSetScroll
        : this.historyScrollView;
    const [, top] = scroll.get_transformed_position();
    const [, height] = scroll.get_transformed_size();
    const bottom = top + height;
    let target;
    for (const row of this._visiblePasteCandidates()) {
      if (!row.mapped) continue;
      const [, y] = row.get_transformed_position();
      const [, rowHeight] = row.get_transformed_size();
      if (y >= bottom) break;
      if (rowHeight <= 0 || y + rowHeight <= top) continue;
      target = row;
    }
    // A partly clipped bottom row is still visible. Focus it without
    // scrolling it fully into view or extending the list.
    if (target) {
      this._focusingVisibleSearchTail = true;
      try {
        target.grab_key_focus();
      } finally {
        this._focusingVisibleSearchTail = false;
      }
    }
    return true;
  }

  _handleSearchToggleKeyEvent(event) {
    if (!this.menu.isOpen || this._destroyed || this._quickPasteBusy)
      return false;
    if (
      modifierBits(event.get_state(), Clutter.ModifierType) !== 1 ||
      ![Clutter.KEY_f, Clutter.KEY_F].includes(event.get_key_symbol())
    )
      return false;
    if (this._initialFocusCallbackId) {
      GLib.Source.remove(this._initialFocusCallbackId);
      this._initialFocusCallbackId = undefined;
    }
    if (this._isSearchActor(global.stage.get_key_focus())) {
      const rows = this._visiblePasteCandidates();
      const previous = this._searchReturnCandidate;
      const row =
        rows.find(
          (item) =>
            item.entry.id === previous?.id &&
            (item.entry.pasteSetItem ? item.entry.sourceSetId : 'history') ===
              previous?.source,
        ) || rows[0];
      if (row) global.stage.set_key_focus(row);
    } else global.stage.set_key_focus(this.searchEntry.clutter_text);
    return true;
  }

  _handleFocusSearchKeyEvent(event) {
    if (event.get_key_unicode() !== '/') {
      return;
    }

    global.stage.set_key_focus(this.searchEntry);
    return true;
  }

  _addEntry(entry, selectEntry, updateClipboard, insertIndex) {
    if (
      this.activeHistoryMenuItems >=
      (this._historyRenderLimit || HISTORY_BATCH_SIZE)
    ) {
      const items = this.historySection
        ._getMenuItems()
        .filter((item) => !item.entry.secret);
      const item = items[items.length - 1];
      this._rewriteMenuItem(item, entry);
      this.historySection.moveMenuItem(item, 0);
      if (!this._addingHistoryBatch) this._updateCandidateNumbers();

      if (selectEntry) {
        this._setCurrentClipboardEntry(entry, updateClipboard);
      }
      return;
    }

    const menuItem = new PopupMenu.PopupMenuItem('', { hover: false });
    menuItem.add_style_class_name('ci-clipboard-row');
    menuItem.label.x_expand = true;
    this._hideCandidateOrnament(menuItem);

    menuItem.entry = entry;
    this._makePasteItemDraggable(menuItem);
    entry.menuItem = menuItem;
    menuItem.shortcutLabel = new St.Label({
      text: '',
      style_class: 'ci-shortcut-number',
      y_align: Clutter.ActorAlign.CENTER,
    });
    menuItem.insert_child_at_index(menuItem.shortcutLabel, 1);
    menuItem.label.connectObject(
      'notify::text',
      () => this._setCandidateAccessibleName(menuItem),
      menuItem,
    );

    menuItem.connectObject(
      'activate',
      this._activateHistoryRow.bind(this),
      menuItem,
    );

    this._setEntryLabel(menuItem);

    // Add this history text to a paste set without changing the clipboard.
    const iconfav = new St.Icon({
      icon_name: 'list-add-symbolic',
      style_class: 'system-status-icon',
    });

    const icofavBtn = new St.Button({
      can_focus: true,
      accessible_name: _('Add to a paste set'),
      child: iconfav,
      x_align: Clutter.ActorAlign.END,
      x_expand: false,
      y_expand: true,
    });

    this._styleRowAction(icofavBtn);
    menuItem.actor.add_child(icofavBtn);
    icofavBtn.connect('clicked', () => {
      this._addToPasteSet(menuItem.entry.text, menuItem.entry.id);
    });

    // Delete button
    const icon = new St.Icon({
      icon_name: 'edit-delete-symbolic',
      style_class: 'system-status-icon',
    });

    const icoBtn = new St.Button({
      can_focus: true,
      accessible_name: _('Delete from history'),
      child: icon,
      x_align: Clutter.ActorAlign.END,
      x_expand: false,
      y_expand: true,
    });

    this._styleRowAction(icoBtn);
    menuItem.actor.add_child(icoBtn);
    icoBtn.connect('clicked', () => {
      this._deleteEntryAndRestoreLatest(menuItem.entry);
    });

    menuItem.connect('destroy', () => {
      if (menuItem.entry.menuItem === menuItem) delete menuItem.entry.menuItem;
      this.activeHistoryMenuItems--;
    });
    menuItem.connect('key-focus-in', () => {
      if (!this._focusingVisibleSearchTail)
        ensureActorVisibleInScrollView(this.historyScrollView, menuItem);
    });

    this.historySection.addMenuItem(menuItem, insertIndex);
    this.activeHistoryMenuItems++;

    if (!this._addingHistoryBatch) this._updateCandidateNumbers();
    if (selectEntry) {
      this._setCurrentClipboardEntry(entry, updateClipboard);
    }
  }

  _updateButtonText(entry) {
    if (
      !(TOPBAR_DISPLAY_MODE === 1 || TOPBAR_DISPLAY_MODE === 2) ||
      (entry && entry.type !== DS.TYPE_TEXT)
    ) {
      return;
    }

    if (PRIVATE_MODE) {
      this._buttonText.set_text('…');
    } else if (entry) {
      this._buttonText.set_text(this._truncated(entry.text, MAX_TOPBAR_LENGTH));
    } else {
      this._buttonText.set_text('');
    }
  }

  _hideCandidateOrnament(item) {
    item.setOrnament(PopupMenu.Ornament.NONE);
    item._ornamentIcon.hide();
  }

  _setCandidateAccessibleName(item) {
    const shortcut = item.shortcutLabel?.get_text();
    let description =
      item.entry.kind === 'command'
        ? format(_('Command: %s'), item.label.get_text())
        : item.label.get_text();
    if (item.previewLabel) description += `. ${item.previewLabel.text}`;
    if (item.searchGroupName)
      description = `${item.searchGroupName}. ${description}`;
    item.accessible_name = shortcut
      ? `${item.shortcutLabel.shortcutName || shortcut}. ${description}`
      : description;
  }

  _updateCandidateNumbers() {
    if (this._destroyed) return;
    for (const [section, modifiers] of [
      [this.historySection, this._historyPasteModifiers],
      [this._pasteSetSection, this._historyPasteModifiers],
    ]) {
      if (!section) continue;
      const items = section
        ._getMenuItems()
        .filter((row) => row.visible !== false);
      items.forEach((item, index) => {
        if (!item.shortcutLabel) return;
        item.shortcutLabel.shortcutName =
          modifiers > 0 && index < 9
            ? `${modifierLabel(modifiers)}+${index + 1}`
            : '';
        item.shortcutLabel.set_text(
          modifiers > 0 && index < 9 ? String(index + 1) : '',
        );
        this._setCandidateAccessibleName(item);
      });
    }
    const results =
      this._searchResultsSection
        ?._getMenuItems()
        .filter((item) => item.entry) || [];
    results.forEach((row, index) => {
      row.shortcutLabel.shortcutName =
        this._historyPasteModifiers > 0 && index < 9
          ? `${modifierLabel(this._historyPasteModifiers)}+${index + 1}`
          : '';
      row.shortcutLabel.set_text(
        this._historyPasteModifiers > 0 && index < 9 ? String(index + 1) : '',
      );
      this._setCandidateAccessibleName(row);
    });
  }

  _setEntryLabel(menuItem) {
    const entry = menuItem.entry;
    if (entry.type === DS.TYPE_TEXT) {
      menuItem.label.set_text(this._truncated(entry.text, MAX_VISIBLE_CHARS));
    } else {
      throw new TypeError('Unknown type: ' + entry.type);
    }
  }

  _updateClearAction() {
    const button = this._clearTabAction;
    if (!button) return;
    const set = this._pasteSets?.data.sets.find(
      (set) => set.id === this._activePasteTab,
    );
    const generated = set?.kind === 'generated';
    const history = !this._pasteSets || this._activePasteTab === 'history';
    button.accessible_name = generated
      ? _('Generated tabs cannot be emptied')
      : history
        ? _('Empty history')
        : _('Empty this paste set');
    button.setSensitive(!generated && (history || Boolean(set)));
    if (this._modeHint && (button.hover || button.has_key_focus()))
      this._showModeHint(button);
  }

  _removeAll() {
    if (this._destroyed || this._quickPasteBusy) return;
    const id = this._activePasteTab || 'history';
    if (id === 'history' || !this._pasteSets) {
      this._confirmRemoveAll();
      return;
    }
    const set = this._pasteSets.data.sets.find((set) => set.id === id);
    if (!set || set.kind === 'generated') return;
    this._confirmPanelAction(
      _('Empty this paste set?'),
      set.name,
      _('All items will be removed. The tab and clipboard will be kept.'),
      _('Clear'),
      _('Cancel'),
      () => {
        if (!this._destroyed)
          this._changePasteSet(() => {
            this._pasteSets.clear(id);
            this._commandPreviews?.clear();
          });
      },
    );
  }

  _confirmRemoveAll() {
    this._confirmPanelAction(
      _('Clear history?'),
      _('All clipboard history will be removed.'),
      this._secretEntries?.some(
        (entry) =>
          entry.transfer?.token &&
          this._hasClipboardToken(entry.transfer.token),
      )
        ? _(
            'The confidential item on the clipboard will also be cleared. Paste sets will be kept.',
          )
        : _('The clipboard and paste sets will be kept.'),
      _('Clear'),
      _('Cancel'),
      () => {
        if (!this._destroyed) this._clearHistory();
      },
    );
  }

  _clearHistory() {
    this._forgetSecrets?.();
    // Reads started before clearing must not repopulate the emptied history.
    this._clipboardQueryEpoch = (this._clipboardQueryEpoch || 0) + 1;
    for (const read of this._clipboardReads || []) read.cancel();
    this._clearCurrentClipboardEntry(false);
    this._lastPrimaryEntry = undefined;

    // Paste sets and archived history records are independent of ordinary history.
    this.entries = new DS.LinkedList();
    this.historySection.removeAll();
    this.activeHistoryMenuItems = 0;

    Store.resetDatabase(this._currentStateBuilder.bind(this));
    if (this._isCrossTabSearch?.()) this._renderAllTabSearch();
  }

  _removeEntry(entry, fullyDelete, humanGenerated, deferRefresh = false) {
    if (fullyDelete) {
      entry.detach();

      if (entry.diskId) {
        Store.deleteTextEntry(entry.diskId);
      }
    }

    if (entry.id === this._currentClipboardEntry?.id) {
      this._clearCurrentClipboardEntry(humanGenerated);
    }
    entry.menuItem?.destroy();
    this._updateCandidateNumbers();
    if (fullyDelete && !deferRefresh) this._refreshHistoryAfterRemoval();
  }

  _refreshHistoryAfterRemoval() {
    if (this._isCrossTabSearch?.()) {
      this._renderAllTabSearch();
      return;
    }
    const query = this.searchEntry.get_text();
    if (query) {
      this.populateSearchResults(query);
    } else this._ensureHistoryRows();
  }

  _pruneOldestEntries() {
    let removed = false;
    while (
      this.entries.length + (this._secretEntries?.length || 0) >
      MAX_REGISTRY_LENGTH
    ) {
      const regular = this.entries.head;
      const secret = this._secretEntries?.at(-1);
      if (
        secret &&
        (!regular || secret.historyOrder < (regular.historyOrder || 0))
      )
        this._forgetSecret(secret);
      else this._removeEntry(regular, true, false, true);
      removed = true;
    }
    let entry = this.entries.head;
    while (
      entry &&
      (this.entries.bytes > MAX_BYTES ||
        this.entries.bytes +
          this.entries.length * 2 +
          (this._archivedHistoryEntries?.bytes || 0) +
          (this._archivedHistoryEntries?.length || 0) * 7 >
          MAX_LOG_BYTES)
    ) {
      const next = entry.next;
      this._removeEntry(entry, true, false, true);
      removed = true;
      entry = next;
    }

    if (removed) this._refreshHistoryAfterRemoval();

    Store.maybePerformLogCompaction(this._currentStateBuilder.bind(this));
  }

  _setCurrentClipboardEntry(entry, updateClipboard) {
    // Tracks the actual clipboard, independently of keyboard focus.
    this._currentClipboardEntry = entry;

    this._updateButtonText(entry);
    if (updateClipboard !== false) {
      if (entry.type === DS.TYPE_TEXT) {
        this._setClipboardText(entry.text);
      } else {
        throw new TypeError('Unknown type: ' + entry.type);
      }
    }
  }

  _setClipboardText(text) {
    this._quickPasteRestoring = true;
    try {
      Clipboard.set_text(St.ClipboardType.CLIPBOARD, text);
    } finally {
      this._quickPasteRestoring = false;
    }
  }

  _activateHistoryRow(menuItem) {
    if (this._draggingPasteItem) {
      GObject.signal_stop_emission_by_name(menuItem, 'activate');
      return;
    }
    // PopupMenu's default activation would close before Clipboard.get_text
    // completes, aborting unpinned pastes (and cancelling command execution).
    GObject.signal_stop_emission_by_name(menuItem, 'activate');
    this._activatePasteEntry(menuItem.entry);
  }

  _activatePasteEntry(entry) {
    if (PRIVATE_MODE || this._destroyed) return;
    if (this._quickPasteBusy) return;
    if (entry.secret) {
      this._quickPaste(entry, {
        closeAfterPaste: !this._keepMenuOpen,
        copyOnly: !PASTE_ON_SELECTION,
      });
      return;
    }
    if (PASTE_ON_SELECTION) {
      this._quickPaste(entry, {
        closeAfterPaste: !this._keepMenuOpen,
        commitSelection: !entry.pasteSetItem && !this._keepMenuOpen,
      });
      return;
    }
    if (entry.pasteSetItem && entry.kind === 'command')
      this._quickPasteCommand(entry, {
        closeAfterPaste: !this._keepMenuOpen,
        copyOnly: true,
      });
    else this._copyPasteEntry(entry);
  }

  _copyPasteEntry(entry) {
    if (PRIVATE_MODE || this._destroyed) return;
    // Copy-only is an explicit clipboard change, including sets and command output.
    const stripText = STRIP_TEXT && !entry.preserveWhitespace;
    const text = stripText ? entry.text.trim() : entry.text;
    this._quickPasteRestoring = true;
    try {
      Clipboard.set_text(St.ClipboardType.CLIPBOARD, text);
    } finally {
      this._quickPasteRestoring = false;
    }
    this._processClipboardContent(text, true, true, {
      preserveWhitespace: true,
    });
    if (!this._keepMenuOpen) this.menu.close();
  }

  _clearCurrentClipboardEntry(resetClipboard) {
    this._currentClipboardEntry = undefined;
    this._updateButtonText();
    if (resetClipboard) {
      this._setClipboardText('');
    }
  }

  _removeRenderedHistoryRows() {
    this.historySection.removeAll();
  }

  _ensureHistoryRows() {
    if (this._secretEntries?.length) {
      this._renderMixedHistory();
      return;
    }
    const items = this.historySection
      ._getMenuItems()
      .filter((item) => !item.entry.secret);
    let entry = items.length
      ? items[items.length - 1].entry.prev
      : this.entries.last();
    const limit = this._historyRenderLimit || HISTORY_BATCH_SIZE;
    this._addingHistoryBatch = true;
    try {
      while (entry && this.activeHistoryMenuItems < limit) {
        this._addEntry(entry, this._currentClipboardEntry === entry, false);
        entry = entry.prev;
      }
    } finally {
      this._addingHistoryBatch = false;
      this._updateCandidateNumbers();
    }
  }

  _renderMixedHistory() {
    const limit = this._historyRenderLimit || HISTORY_BATCH_SIZE;
    const visible = [];
    let regular = this.entries.last();
    let index = 0;
    while (visible.length < limit) {
      const secret = this._secretEntries[index];
      if (
        secret &&
        (!regular || secret.historyOrder > (regular.historyOrder || 0))
      ) {
        visible.push(secret);
        index++;
      } else if (regular) {
        visible.push(regular);
        regular = regular.prev;
      } else break;
    }
    const wanted = new Set(visible);
    for (const row of this.historySection._getMenuItems())
      if (!wanted.has(row.entry)) row.destroy();
    this._addingHistoryBatch = true;
    try {
      visible.forEach((entry, position) => {
        if (!entry.menuItem) {
          if (entry.secret) this._addSecretRow(entry, position);
          else this._addEntry(entry, false, false, position);
        } else if (
          this.historySection.box.get_child_at_index(position) !==
          entry.menuItem
        )
          this.historySection.moveMenuItem(entry.menuItem, position);
      });
    } finally {
      this._addingHistoryBatch = false;
    }
    this._syncSecretCountdown();
    this._updateCandidateNumbers();
  }

  // St.ScrollView disposes its adjustment before emitting destroy. Native
  // connections on the adjustment end at disposal; disconnect them earlier
  // on normal extension disable while the view is still alive.
  _watchHistoryScroll(scroll, kind) {
    const adjustment = scroll.vadjustment;
    const handlers = [];
    this._scrollHandlers ??= new Map();
    this._scrollHandlers.set(adjustment, handlers);
    scroll.connectObject(
      'destroy',
      () => this._scrollHandlers.delete(adjustment),
      this,
    );
    if (kind !== 'history') {
      scroll.connectObject(
        'notify::allocation',
        () => this._queuePreviewPriorityUpdate(),
        this,
      );
      for (const property of ['upper', 'page-size'])
        handlers.push(
          adjustment.connect(`notify::${property}`, () =>
            this._queuePreviewPriorityUpdate(),
          ),
        );
    }
    handlers.push(
      adjustment.connect('notify::value', () => {
        if (kind !== 'history') this._queuePreviewPriorityUpdate();
        if (
          !this.menu.isOpen ||
          PRIVATE_MODE ||
          this._quickPasteBusy ||
          this._destroyed ||
          this._loadingScrollRows ||
          adjustment.upper <= adjustment.page_size ||
          adjustment.value + adjustment.page_size < adjustment.upper - 80
        )
          return;
        this._loadMoreScrollRows(kind);
      }),
    );
  }

  _loadMoreScrollRows(kind) {
    if (
      this._loadingScrollRows ||
      this._destroyed ||
      PRIVATE_MODE ||
      this._quickPasteBusy
    )
      return;
    this._loadingScrollRows = true;
    try {
      if (kind === 'search' && this._isCrossTabSearch()) {
        if (!this._crossSearchHasMore) return;
        this._searchRenderLimit =
          (this._searchRenderLimit || HISTORY_BATCH_SIZE) + HISTORY_BATCH_SIZE;
        this._renderAllTabSearch();
      } else if (
        kind === 'set' &&
        !this._isCrossTabSearch() &&
        this._activePasteTab !== 'history'
      ) {
        if (!this._pasteSetHasMore) return;
        this._pasteSetRenderLimit =
          (this._pasteSetRenderLimit || HISTORY_BATCH_SIZE) +
          HISTORY_BATCH_SIZE;
        this._renderPasteSets();
      } else if (
        kind === 'history' &&
        !this._isCrossTabSearch() &&
        (!this._pasteSets || this._activePasteTab === 'history')
      ) {
        this._historyRenderLimit =
          (this._historyRenderLimit || HISTORY_BATCH_SIZE) + HISTORY_BATCH_SIZE;
        if (this.searchEntry.get_text())
          this.populateSearchResults(this.searchEntry.get_text());
        else this._ensureHistoryRows();
      }
    } finally {
      this._loadingScrollRows = false;
    }
  }

  _rewriteMenuItem(item, entry) {
    if (item.entry.menuItem === item) delete item.entry.menuItem;
    item.entry = entry;
    entry.menuItem = item;

    this._setEntryLabel(item);
  }

  _leavePathMode(restoreSearch) {
    const original = this._pathExplorer.stop();
    this._allTabsCheck.show();
    this._tabsScroll.show();
    this._footerSection.actor.show();
    this._applyPasteSetVisibility();
    if (restoreSearch) {
      this.searchEntry.clutter_text.grab_key_focus();
      if (original !== this.searchEntry.get_text())
        this.searchEntry.set_text(original);
      else this._onSearchTextChanged();
    }
  }

  _onSearchTextChanged() {
    if (this._pathExplorer?.actor.visible) {
      this._pathExplorer.update();
      return;
    }
    if (!this._isCrossTabSearch()) this._generatedTabs?.endSearch();
    this._historyRenderLimit = HISTORY_BATCH_SIZE;
    this._searchRenderLimit = HISTORY_BATCH_SIZE;
    this._pasteSetRenderLimit = HISTORY_BATCH_SIZE;
    this._pasteSetScroll.vadjustment.value = 0;
    this.historyScrollView.vadjustment.value = 0;
    this._searchResultsScroll.vadjustment.value = 0;
    if (this._isCrossTabSearch()) {
      this._renderPasteSets();
      return;
    }
    this._searchResultsSection?.removeAll();
    this._applyPasteSetVisibility();
    if (this._pasteSets && this._activePasteTab !== 'history') {
      this._renderPasteSets();
      return;
    }
    const query = this.searchEntry.get_text();

    if (!query) {
      this._removeRenderedHistoryRows();

      this._ensureHistoryRows();
      return;
    }

    this.populateSearchResults(query);
  }

  populateSearchResults(query) {
    const terms = searchTerms(query);
    const firstTerm = terms[0] || '';
    const matches = [];
    const limit = this._historyRenderLimit || HISTORY_BATCH_SIZE;
    for (
      let entry = this.entries.last();
      entry && matches.length < limit;
      entry = entry.prev
    ) {
      if (entry.type !== DS.TYPE_TEXT)
        throw new TypeError('Unknown type: ' + entry.type);
      if (matchesSearch(terms, entry.text)) matches.push(entry);
    }
    const rows = this.historySection._getMenuItems();
    const append =
      rows.length <= matches.length &&
      rows.every((row, index) => row.entry === matches[index]);
    if (!append) this._removeRenderedHistoryRows();
    this._addingHistoryBatch = true;
    try {
      for (const entry of matches.slice(append ? rows.length : 0))
        this._addEntry(entry, entry === this._currentClipboardEntry, false);
    } finally {
      this._addingHistoryBatch = false;
      this._updateCandidateNumbers();
    }
    for (const entry of matches) {
      const match = entry.text.toLowerCase().indexOf(firstTerm);
      entry.menuItem.label.set_text(
        this._truncated(entry.text, match - 40, match + MAX_VISIBLE_CHARS - 40),
      );
    }
  }

  _readClipboard(type, callback, options) {
    this._clipboardReadByType ??= new Map();
    this._clipboardReadByType.get(type)?.cancel();
    if (type === St.ClipboardType.CLIPBOARD && this._inheritedSecret) {
      const error = new Error(
        _('Paste skipped to protect a confidential clipboard item.'),
      );
      error.code = 'secret-clipboard';
      callback(null, null, error);
      return;
    }
    const reading = readClipboardText(
      this.selection,
      type === St.ClipboardType.CLIPBOARD
        ? Meta.SelectionType.SELECTION_CLIPBOARD
        : Meta.SelectionType.SELECTION_PRIMARY,
      options,
    );
    this._clipboardReads ??= new Set();
    this._clipboardReads.add(reading);
    this._clipboardReadByType.set(type, reading);
    reading.promise
      .then(
        (text) => callback(null, text, null),
        (error) => callback(null, null, error),
      )
      .catch((error) => console.error(error))
      .finally(() => {
        this._clipboardReads.delete(reading);
        if (this._clipboardReadByType.get(type) === reading)
          this._clipboardReadByType.delete(type);
      });
  }

  _hasClipboardToken(token) {
    return !!this.selection
      ?.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD)
      ?.includes(token);
  }

  _canRevokeSecretOffer(token) {
    if (!token) return false;
    const formats =
      this.selection?.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD) ||
      [];
    // The helper can reach its deadline just before the Shell's expiry callback.
    return (
      formats.includes(token) ||
      (!formats.length && this._lostSecretToken === token)
    );
  }

  _forgetSecrets() {
    this._secretCaptureVersion = (this._secretCaptureVersion || 0) + 1;
    for (const entry of [...(this._secretEntries || [])])
      this._forgetSecret(entry);
  }

  _forgetSecret(entry) {
    if (entry.timer) GLib.Source.remove(entry.timer);
    entry.timer = null;
    entry.text = '';
    for (const transfer of [entry.transfer, entry.pendingTransfer]) {
      if (!transfer) continue;
      if (this._canRevokeSecretOffer(transfer.token))
        this._revokeSecretOffer(transfer.token);
      transfer.stop();
    }
    entry.pendingTransfer = null;
    entry.transfer = null;
    this._secretEntries.splice(this._secretEntries.indexOf(entry), 1);
    entry.menuItem?.destroy();
    this._syncSecretCountdown();
    this._updateCandidateNumbers();
  }

  _revokeSecretOffer(token) {
    const state = this._quickPasteState;
    const restore =
      state?.secretToken === token && !state.changed && !state.keepClipboard;
    this._setClipboardText(restore ? (state.original ?? '') : '');
  }

  _secretTimeLeft(deadline, now) {
    const seconds = Math.max(0, Math.ceil((deadline - now) / 1_000_000));
    return seconds >= 60
      ? format(_('%d min %d sec left'), Math.floor(seconds / 60), seconds % 60)
      : format(_('%d sec left'), seconds);
  }

  _syncSecretCountdown() {
    const rows =
      this._destroyed ||
      !this.historySection?.actor.mapped ||
      this.searchEntry.get_text()
        ? []
        : this.historySection._getMenuItems().filter((row) => row.entry.secret);
    if (!rows.length) {
      if (this._secretCountdownTimer)
        GLib.Source.remove(this._secretCountdownTimer);
      this._secretCountdownTimer = 0;
      return;
    }
    const update = () => {
      const now = GLib.get_monotonic_time();
      for (const row of this.historySection._getMenuItems()) {
        if (!row.entry.secret) continue;
        const text = this._secretTimeLeft(row.entry.deadline, now);
        if (row.countdown.text !== text) row.countdown.text = text;
      }
      return GLib.SOURCE_CONTINUE;
    };
    update();
    this._secretCountdownTimer ||= GLib.timeout_add(
      GLib.PRIORITY_DEFAULT,
      1000,
      update,
    );
  }

  _rememberSecret(text, generation) {
    const entries = this._secretEntries;
    if (entries.some((entry) => entry.generation === generation)) return;
    const deadline =
      this._clipboardOwnerSince +
      this.settings.get_int(SettingsFields.SECRET_MINUTES) * 60_000_000;
    const remaining = Math.ceil((deadline - GLib.get_monotonic_time()) / 1000);
    if (remaining <= 0) return;
    const byteLength = new TextEncoder().encode(text).length;
    let total = entries.reduce(
      (sum, entry) => sum + entry.byteLength,
      byteLength,
    );
    while (entries.length && total > MAX_TEXT_BYTES) {
      const oldest = entries.at(-1);
      total -= oldest.byteLength;
      this._forgetSecret(oldest);
    }
    const entry = {
      type: DS.TYPE_TEXT,
      id: GLib.uuid_string_random(),
      secret: true,
      historyOrder: ++this._historySequence,
      byteLength,
      text,
      deadline,
      generation,
    };
    entries.unshift(entry);
    entry.timer = GLib.timeout_add(0, remaining, () => {
      entry.timer = null;
      this._forgetSecret(entry);
      this._refreshHistoryAfterRemoval();
      return GLib.SOURCE_REMOVE;
    });
    this._pruneOldestEntries();
    if (!this.searchEntry.get_text()) this._ensureHistoryRows();
  }

  _promoteSecret(entry) {
    const index = this._secretEntries.indexOf(entry);
    if (index < 0) return;
    this._secretEntries.splice(index, 1);
    entry.historyOrder = ++this._historySequence;
    this._secretEntries.unshift(entry);
  }

  _addSecretRow(entry, position) {
    const row = new PopupMenu.PopupMenuItem(_('Confidential item'), {
      hover: false,
    });
    row.entry = entry;
    row.add_style_class_name('ci-clipboard-row');
    row.label.x_expand = true;
    this._hideCandidateOrnament(row);
    row.shortcutLabel = new St.Label({
      style_class: 'ci-shortcut-number',
      y_align: Clutter.ActorAlign.CENTER,
    });
    row.insert_child_at_index(row.shortcutLabel, 1);
    row.connect('activate', this._activateHistoryRow.bind(this));
    row.countdown = new St.Label({
      style_class: 'ci-secret-countdown',
      y_align: Clutter.ActorAlign.CENTER,
      accessible_role: Atk.Role.REDUNDANT_OBJECT,
    });
    row.add_child(row.countdown);
    row.connect('key-focus-in', () => {
      row
        .get_accessible()
        .set_description(
          this._secretTimeLeft(entry.deadline, GLib.get_monotonic_time()),
        );
    });
    entry.menuItem = row;
    row.connect('destroy', () => {
      delete entry.menuItem;
    });
    this.historySection.addMenuItem(row, position);
  }

  _pasteSecret(
    entry,
    target,
    shortcut,
    closeAfterPaste,
    copyOnly,
    afterAction,
    keepClipboard,
  ) {
    const state = this._quickPasteState;
    const epoch = this._clipboardQueryEpoch || 0;
    try {
      if (!entry.text || GLib.get_monotonic_time() >= entry.deadline) {
        this._finishQuickPaste(true);
        return;
      }
      if (entry.transfer && this._hasClipboardToken(entry.transfer.token)) {
        if (copyOnly) {
          if (closeAfterPaste) this.menu.close();
          this._finishQuickPaste(true);
        } else {
          state.secretToken = entry.transfer.token;
          state.keepClipboard = true;
          this._suspendQuickPasteInput();
          this._sendQuickPasteKeys(closeAfterPaste, shortcut);
          this._schedulePasteCompletion(target, afterAction, epoch);
        }
        return;
      }
      this._suspendQuickPasteInput();
      state.keepClipboard = keepClipboard;
      const originalToken = this._ownerSecretToken;
      const original =
        originalToken && this._hasClipboardToken(originalToken)
          ? this._secretEntries.find(
              (item) => item.transfer?.token === originalToken,
            )
          : null;
      const panelOpen = () =>
        this.menu.isOpen && state.panelGeneration === this._panelGeneration;
      this._prepareSecretTransfer(
        entry,
        target,
        panelOpen,
        (transfer) => {
          if (copyOnly) {
            if (closeAfterPaste) this.menu.close();
          } else this._sendQuickPasteKeys(closeAfterPaste, shortcut);
          if (
            state.keepClipboard &&
            !state.changed &&
            this._hasClipboardToken(transfer.token)
          ) {
            // The confidential clipboard owner is tracked by its transfer token.
            this._setCurrentSecretEntry(entry);
          }
          state.original ??= '';
          this._schedulePasteCompletion(
            target,
            copyOnly ? 'none' : afterAction,
            epoch,
          );
        },
        (transfer) =>
          this._abortSecretPaste(state, entry, transfer, original, target),
      );
    } catch (error) {
      this._finishQuickPaste(true);
      this._showNotification(_('Could not paste'), error.message);
    }
  }

  _abortSecretPaste(state, entry, transfer, original, target) {
    const cleanup = () => {
      state.keepClipboard = false;
      if (
        transfer &&
        this._hasClipboardToken(transfer.token) &&
        state.original == null
      )
        this._setClipboardText('');
      this._finishQuickPaste(true);
      this._discardSecretTransfer(entry, transfer);
    };
    if (
      !transfer ||
      state.changed ||
      !original?.text ||
      GLib.get_monotonic_time() >= original.deadline ||
      this._secretTransferLostFocus(
        global.display.focus_window,
        target,
        transfer,
      ) ||
      !this._hasClipboardToken(transfer.token)
    ) {
      cleanup();
      return;
    }

    // B is still ours. Publish A with its existing deadline and secret marker.
    // Keep B alive until the new offer has actually replaced it.
    if (this.menu.isOpen) this._suspendQuickPasteInput();
    this._prepareSecretTransfer(
      original,
      target,
      () => true,
      () => {
        this._discardSecretTransfer(entry, transfer);
        state.keepClipboard = true;
        this._setCurrentSecretEntry(original);
        this._finishQuickPaste(true);
      },
      (failed) => {
        if (failed && this._hasClipboardToken(failed.token))
          this._setClipboardText('');
        this._discardSecretTransfer(original, failed);
        cleanup();
      },
      transfer.token,
    );
  }

  _setCurrentSecretEntry(entry) {
    this._clearCurrentClipboardEntry(false);
    this._promoteSecret(entry);
    if (!this.searchEntry.get_text()) this._ensureHistoryRows();
  }

  _secretTransferLostFocus(focus, target, transfer) {
    return focus && focus !== target && !transfer.client.owns_window(focus);
  }

  _discardSecretTransfer(entry, transfer) {
    if (!transfer) return;
    if (entry.pendingTransfer === transfer) entry.pendingTransfer = null;
    if (entry.transfer === transfer) entry.transfer = null;
    transfer.stop();
  }

  _prepareSecretTransfer(
    entry,
    target,
    canContinue,
    ready,
    abort,
    expectedToken = null,
  ) {
    const state = this._quickPasteState;
    const token = 'application/x-paste-board-' + GLib.uuid_string_random();
    let transfer;
    try {
      transfer = publishSecret(
        entry,
        this.extension.path + '/secretProvider.js',
        token,
        expectedToken,
      );
    } catch (error) {
      abort(null);
      this._showNotification(_('Could not paste'), error.message);
      return;
    }
    state.secretToken = token;
    entry.pendingTransfer = transfer;
    let failed = false;
    let triggeredProvider = false;
    let activatedProvider = false;
    let attempts = 0;
    transfer.done.catch(() => {
      failed = true;
    });
    if (this._quickPasteTimer) GLib.Source.remove(this._quickPasteTimer);
    this._quickPasteTimer = GLib.timeout_add(0, 15, () => {
      try {
        const focus = global.display.focus_window;
        const owns = this._hasClipboardToken(token);
        if (owns) state.clipboardWriteAttempted = true;
        if (
          failed ||
          state.changed ||
          !canContinue() ||
          !entry.text ||
          GLib.get_monotonic_time() >= entry.deadline ||
          ++attempts > 150 ||
          (expectedToken && !owns && !this._hasClipboardToken(expectedToken)) ||
          this._secretTransferLostFocus(focus, target, transfer)
        ) {
          this._quickPasteTimer = undefined;
          abort(transfer);
          if (failed || attempts > 150)
            this._showNotification(
              _('Could not paste'),
              _('Could not provide the confidential item to the application.'),
            );
          return GLib.SOURCE_REMOVE;
        }
        if (
          !owns &&
          focus &&
          transfer.client.owns_window(focus) &&
          !triggeredProvider
        ) {
          triggeredProvider = true;
          // A Shift tap supplies the provider's Wayland input serial.
          this._sendKeyCodes([42]);
        }
        if (!owns && focus === target && !activatedProvider) {
          const providerWindow = global
            .get_window_actors()
            .map((actor) => actor.meta_window)
            .find((window) => transfer.client.owns_window(window));
          if (providerWindow?.get_compositor_private()?.mapped) {
            activatedProvider = true;
            providerWindow.activate(global.get_current_time());
          }
        }
        if (!owns || focus !== target) return GLib.SOURCE_CONTINUE;
        this._quickPasteTimer = undefined;
        const previous = entry.transfer;
        entry.transfer = transfer;
        entry.pendingTransfer = null;
        previous?.stop();
        ready(transfer);
      } catch (error) {
        this._quickPasteTimer = undefined;
        abort(transfer);
        this._showNotification(_('Could not paste'), error.message);
      }
      return GLib.SOURCE_REMOVE;
    });
  }

  _queryClipboard(externalCopy = false, restoreEmpty = false) {
    if (this._destroyed || !this.entries || PRIVATE_MODE) {
      return;
    }

    const generation = this._clipboardGeneration || 0;
    const epoch = this._clipboardQueryEpoch || 0;
    let secret = false;
    const secretVersion = this._secretCaptureVersion;
    this._readClipboard(
      St.ClipboardType.CLIPBOARD,
      (_, text, readError) => {
        if (
          this._destroyed ||
          PRIVATE_MODE ||
          epoch !== (this._clipboardQueryEpoch || 0) ||
          generation !== (this._clipboardGeneration || 0)
        )
          return;
        if (readError) {
          this._clearCurrentClipboardEntry(false);
          if (readError.code === 'size-limit')
            this._showNotification(readError.message, '');
          return;
        }
        if (secret) {
          this._clearCurrentClipboardEntry(false);
          if (
            text &&
            this._temporarySecrets &&
            secretVersion === this._secretCaptureVersion
          )
            this._rememberSecret(text, generation);
          return;
        }
        if (!text && restoreEmpty && this.entries.last()) {
          const mimetypes =
            this.selection.get_mimetypes(
              Meta.SelectionType.SELECTION_CLIPBOARD,
            ) || [];
          // Restore only an empty/text-only clipboard, never images or other data.
          if (
            !mimetypes.length ||
            (text === '' && mimetypes.every(isPlainTextTarget))
          ) {
            this._setCurrentClipboardEntry(this.entries.last(), true);
            return;
          }
        }
        this._processClipboardContent(text, true, externalCopy);
      },
      {
        onSecret: () => {
          secret = true;
          return (
            this._temporarySecrets &&
            !!this._clipboardOwnerSince &&
            !this.selection
              .get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD)
              ?.some((m) => m.startsWith('application/x-paste-board-'))
          );
        },
      },
    );
  }

  _queryPrimaryClipboard() {
    if (
      this._destroyed ||
      !this.entries ||
      !PROCESS_PRIMARY_SELECTION ||
      PRIVATE_MODE
    ) {
      return;
    }

    const epoch = this._clipboardQueryEpoch || 0;
    const generation = (this._primaryQueryGeneration =
      (this._primaryQueryGeneration || 0) + 1);
    this._readClipboard(St.ClipboardType.PRIMARY, (_, text, readError) => {
      if (
        this._destroyed ||
        PRIVATE_MODE ||
        !PROCESS_PRIMARY_SELECTION ||
        epoch !== (this._clipboardQueryEpoch || 0) ||
        generation !== this._primaryQueryGeneration
      )
        return;
      if (readError) return;
      const last = this._lastPrimaryEntry;
      text = this._processClipboardContent(text, false);
      this._lastPrimaryEntry = text
        ? this.entries.findTextItem(text)
        : undefined;
      if (
        last &&
        last.list === this.entries &&
        last !== this._currentClipboardEntry &&
        last !== this._lastPrimaryEntry &&
        text &&
        text.length !== last.text.length &&
        (text.endsWith(last.text) ||
          text.startsWith(last.text) ||
          last.text.endsWith(text) ||
          last.text.startsWith(text))
      ) {
        this._removeEntry(last, true);
      }
    });
  }

  _processClipboardContent(
    text,
    selectEntry,
    externalCopy = false,
    { preserveWhitespace = false } = {},
  ) {
    if (this._loggingOut || this._destroyed) return;
    if (this._quickPasteBusy || this._quickPasteRestoring) {
      if (externalCopy) this._pendingClipboardCopy = true;
      return;
    }
    if (text && !textFitsLimit(text, Math.min(MAX_BYTES, MAX_TEXT_BYTES))) {
      if (selectEntry) this._clearCurrentClipboardEntry(false);
      this._showNotification(_('Copied text exceeds the size limit.'), '');
      return;
    }
    if (STRIP_TEXT && !preserveWhitespace && text) text = text.trim();
    if (!text) {
      if (selectEntry) this._clearCurrentClipboardEntry(false);
      return;
    }
    const current = this._currentClipboardEntry;

    let entry = this.entries.findTextItem(text);
    if (entry) {
      const isFirst = entry === this.entries.last();
      if (isFirst && this._secretEntries?.length)
        entry.historyOrder = ++this._historySequence;
      if (!isFirst) {
        this._moveEntryFirst(entry);
      }
      if (selectEntry && (!isFirst || entry !== this._currentClipboardEntry)) {
        this._setCurrentClipboardEntry(entry, false);
      }
    } else {
      entry = new DS.LLNode();
      entry.historyOrder = ++this._historySequence;
      entry.id = this.nextId++;
      entry.diskId = this.nextDiskId++;
      entry.type = DS.TYPE_TEXT;
      entry.text = text;
      this.entries.append(entry);
      this._addEntry(entry, selectEntry, false, 0);

      Store.storeTextEntry(text);
    }

    // PRIMARY selections are saved immediately below the current clipboard.
    // Moving both entries also persists their order in the existing history log.
    if (
      !selectEntry &&
      current &&
      current !== entry &&
      current.list === this.entries
    )
      this._moveEntryFirst(current);
    if (!selectEntry && !current && this._secretEntries?.length) {
      const secret = this._secretEntries.find(
        (item) =>
          item.generation === this._clipboardGeneration ||
          (this._inheritedSecret &&
            item.generation === this._lostMarkedGeneration) ||
          (this._ownerSecretToken &&
            item.transfer?.token === this._ownerSecretToken),
      );
      if (secret) this._promoteSecret(secret);
    }
    this._pruneOldestEntries();

    if (this._secretEntries?.length && !this.searchEntry.get_text())
      this._ensureHistoryRows();

    if (COPY_FEEDBACK !== 0) {
      this._highlightCopy();
    }

    if (
      this.menu?.isOpen &&
      !this._pathExplorer?.actor.visible &&
      this.searchEntry?.get_text().trim()
    ) {
      if (this._isCrossTabSearch?.()) this._renderAllTabSearch();
      else if (this._activePasteTab === 'history') this._onSearchTextChanged();
    }
    return text;
  }

  _highlightCopy() {
    if (
      this._destroyed ||
      PRIVATE_MODE ||
      this._quickPasteBusy ||
      this._quickPasteRestoring
    )
      return;
    this._copyFeedback.show(COPY_FEEDBACK);
  }

  _moveEntryFirst(entry) {
    entry.historyOrder = ++this._historySequence;
    if (entry.menuItem) {
      this.historySection.moveMenuItem(entry.menuItem, 0);
      this._updateCandidateNumbers();
    } else {
      this._addEntry(entry, false, false, 0);
    }

    this.entries.append(entry);
    if (entry.diskId) {
      Store.moveEntryToEnd(entry.diskId);
      Store.maybePerformLogCompaction(this._currentStateBuilder.bind(this));
    }
  }

  _currentStateBuilder() {
    const state = [];

    this.nextDiskId = 1;
    // Preserve archived log records without exposing a second history UI.
    for (const entry of this._archivedHistoryEntries) {
      entry.diskId = this.nextDiskId++;
      state.push(entry);
    }
    for (const entry of this.entries) {
      entry.diskId = this.nextDiskId++;
      state.push(entry);
    }

    return state;
  }

  _setupSelectionChangeListener() {
    this.selection = Shell.Global.get().get_display().get_selection();
    this._markedOwner = !!this.selection
      .get_mimetypes?.(Meta.SelectionType.SELECTION_CLIPBOARD)
      ?.some((mime) => mime.toLowerCase() === SECRET_HINT.toLowerCase());
    this._selectionOwnerChangedId = this.selection.connect(
      'owner-changed',
      (_, selectionType, source) => {
        if (selectionType === Meta.SelectionType.SELECTION_CLIPBOARD) {
          // Mutter can take over a disappearing owner's plain text without its
          // original marker. Do not record that cached offer as a new copy.
          const inherited = !!(
            source &&
            this._lostMarkedOwner &&
            source instanceof Meta.SelectionSourceMemory
          );
          const orphanedTransfer = inherited && this._lostSecretToken;
          if (!source && this._markedOwner && !this._inheritedSecret)
            this._lostMarkedGeneration = this._clipboardGeneration;
          this._lostMarkedOwner = !source && this._markedOwner;
          this._lostSecretToken = !source && this._ownerSecretToken;
          const formats = source?.get_mimetypes() || [];
          this._ownerSecretToken = formats.find(
            (mime) =>
              mime.startsWith('application/x-paste-board-') &&
              this._secretEntries?.some(
                (entry) =>
                  entry.transfer?.token === mime ||
                  this._quickPasteState?.secretToken === mime,
              ),
          );
          this._inheritedSecret = inherited;
          this._markedOwner =
            inherited ||
            formats.some(
              (mime) => mime.toLowerCase() === SECRET_HINT.toLowerCase(),
            );
          this._clipboardOwnerSince = GLib.get_monotonic_time();
          this._clipboardGeneration = (this._clipboardGeneration || 0) + 1;
          if (orphanedTransfer && !this._quickPasteRestoring) {
            this._revokeSecretOffer(orphanedTransfer);
            return;
          }
          if (this._quickPasteRestoring) return;
          if (this._quickPasteState) {
            if (this._quickPasteState.secretToken) {
              if (
                !source &&
                this._lostSecretToken === this._quickPasteState.secretToken
              ) {
                // A following cached offer belongs to this transfer; a new external owner does not.
                return;
              }
              if (!this._hasClipboardToken(this._quickPasteState.secretToken)) {
                this._quickPasteState.changed = true;
                this._pendingClipboardCopy = true;
              }
              return;
            }
            if (this._quickPasteState.owned) {
              this._quickPasteState.changed = true;
              this._clearCurrentClipboardEntry(false);
              this._pendingClipboardCopy = true;
            }
            this._quickPasteState.owned = true;
            return;
          }
          // A deletion during the pending read must not replace the new owner.
          this._clearCurrentClipboardEntry(false);
          if (this._quickPasteBusy) {
            this._pendingClipboardCopy = true;
            return;
          }
          this._queryClipboard();
        } else if (
          PROCESS_PRIMARY_SELECTION &&
          !this._quickPasteRestoring &&
          selectionType === Meta.SelectionType.SELECTION_PRIMARY
        ) {
          this._queryPrimaryClipboard();
        }
      },
    );
  }

  _disconnectSelectionListener() {
    if (!this._selectionOwnerChangedId) {
      return;
    }

    this.selection.disconnect(this._selectionOwnerChangedId);
    this.selection = undefined;
    this._selectionOwnerChangedId = undefined;
  }

  _deleteEntryAndRestoreLatest(entry) {
    const wasCurrent = this._currentClipboardEntry === entry;
    this._removeEntry(entry, true, true, wasCurrent);

    if (wasCurrent) {
      const nextEntry = this.entries.last();
      if (nextEntry) {
        if (this._secretEntries?.length)
          nextEntry.historyOrder = ++this._historySequence;
        this._setCurrentClipboardEntry(nextEntry, true);
      }
      this._refreshHistoryAfterRemoval();
    }
  }

  _initNotifSource() {
    if (this._notifSource) {
      return;
    }

    this._notifSource = new MessageTray.Source({
      title: this.extension.indicatorName,
      iconName: INDICATOR_ICON,
    });
    this._notifSource.connectObject(
      'destroy',
      () => {
        this._notifSource = undefined;
      },
      this,
    );
    Main.messageTray.add(this._notifSource);
  }

  _showNotification(title, message, transformFn) {
    const dndOn = () =>
      !Main.panel.statusArea.dateMenu._indicator._settings.get_boolean(
        'show-banners',
      );
    if (PRIVATE_MODE || dndOn()) {
      return;
    }

    this._initNotifSource();

    let notification;
    if (this._notifSource.count === 0) {
      notification = new MessageTray.Notification({
        source: this._notifSource,
        title,
        body: message,
        isTransient: true,
      });
    } else {
      notification = this._notifSource.notifications[0];
      notification.set({
        title,
        body: message,
      });
      notification.clearActions();
    }

    if (typeof transformFn === 'function') {
      transformFn(notification);
    }

    this._notifSource.addNotification(notification);
  }

  _updatePrivateModeState() {
    // Invalidate reads started before a privacy transition.
    this._clipboardQueryEpoch = (this._clipboardQueryEpoch || 0) + 1;
    this._pendingClipboardCopy = false;
    if (PRIVATE_MODE && this._pathExplorer?.actor.visible)
      this._leavePathMode(true);
    // We hide the history in private mode because it will be out of sync
    // (selected item will not reflect clipboard)
    this.scrollViewMenuSection.actor.visible = !PRIVATE_MODE;
    this._applyPasteSetVisibility();

    if (PRIVATE_MODE) {
      this._forgetSecrets?.();
      for (const read of this._clipboardReads || []) read.cancel();
      this._commandPreviews?.clear();
      this._generatedTabs?.clear();
      this._generatedSelectionText = undefined;
      this._searchResultsSection?.removeAll();
      this._searchReturnCandidate = undefined;
      this._pasteSetDialog?._cancelCommandPreview?.();
      this._cancelPasteCommand();
      this._clearCurrentClipboardEntry(false);
      this.icon.add_style_class_name('private-mode');
      this._updateButtonText();
    } else {
      this.icon.remove_style_class_name('private-mode');
      if (this._currentClipboardEntry) {
        this._setCurrentClipboardEntry(this._currentClipboardEntry, false);
      } else {
        this._clearCurrentClipboardEntry(false);
      }
      // Resume recording on the next copy, leaving private content unread.
      if (this._isCrossTabSearch?.()) this._renderAllTabSearch();
    }
  }

  _togglePreviewPause() {
    const key = SettingsFields.PAUSE_COMMAND_PREVIEWS;
    const paused = !this.settings.get_boolean(key);
    if (!this.settings.set_boolean(key, paused)) return;
    // The footer is usable before history loading connects settings signals.
    // Apply the safety switch immediately even during that startup window.
    if (this._previewsPaused !== paused) {
      this._previewsPaused = paused;
      this._updatePreviewPauseState();
      this._syncModeButtons();
    }
  }

  _updatePreviewPauseState() {
    if (this._previewsPaused) {
      // Only an automatic preview selected for paste is cancelled here;
      // explicitly executed commands keep their normal lifecycle.
      if (this._pasteCommandRun?.preview) this._cancelPasteCommand();
      this._commandPreviews?.clear();
      this._generatedTabs?.clear();
    }
    if (this._pasteSets) this._renderPasteSets();
  }

  _fetchSettings() {
    this._temporarySecrets = this.settings.get_boolean(
      SettingsFields.TEMPORARY_SECRETS,
    );
    this._searchAllTabs = this.settings.get_boolean(
      SettingsFields.SEARCH_ALL_TABS,
    );
    if (this._allTabsCheck) this._allTabsCheck.checked = this._searchAllTabs;
    this._previewsPaused = this.settings.get_boolean(
      SettingsFields.PAUSE_COMMAND_PREVIEWS,
    );
    this._keepMenuOpen = this.settings.get_boolean(
      SettingsFields.KEEP_MENU_OPEN,
    );
    this._historyPasteModifiers = this.settings.get_int(
      SettingsFields.QUICK_PASTE_MODIFIERS,
    );
    MAX_REGISTRY_LENGTH = this.settings.get_int(SettingsFields.HISTORY_SIZE);
    MAX_BYTES =
      (1 << 20) * this.settings.get_int(SettingsFields.CACHE_FILE_SIZE);
    WINDOW_WIDTH_PERCENTAGE = this.settings.get_int(
      SettingsFields.WINDOW_WIDTH_PERCENTAGE,
    );
    COPY_FEEDBACK = this.settings.get_int(SettingsFields.COPY_FEEDBACK);
    CLEAR_ON_LOGOUT = this.settings.get_boolean(SettingsFields.CLEAR_ON_LOGOUT);
    ENABLE_KEYBINDING = this.settings.get_boolean(
      SettingsFields.ENABLE_KEYBINDING,
    );
    MAX_TOPBAR_LENGTH = this.settings.get_int(
      SettingsFields.TOPBAR_PREVIEW_SIZE,
    );
    TOPBAR_DISPLAY_MODE = this.settings.get_int(
      SettingsFields.TOPBAR_DISPLAY_MODE_ID,
    );
    DISABLE_DOWN_ARROW = this.settings.get_boolean(
      SettingsFields.DISABLE_DOWN_ARROW,
    );
    this._pathEnabled = this.settings.get_boolean(
      SettingsFields.PATH_COMPLETION,
    );
    this._allowTextOnlyFallback = this.settings.get_boolean(
      SettingsFields.ALLOW_TEXT_ONLY_FALLBACK,
    );
    STRIP_TEXT = this.settings.get_boolean(SettingsFields.STRIP_TEXT);
    PRIVATE_MODE = this.settings.get_boolean(SettingsFields.PRIVATE_MODE);
    PASTE_ON_SELECTION = this.settings.get_boolean(
      SettingsFields.PASTE_ON_SELECTION,
    );
    PROCESS_PRIMARY_SELECTION = this.settings.get_boolean(
      SettingsFields.PROCESS_PRIMARY_SELECTION,
    );
  }

  _onSettingsChange() {
    const prevItemLimit = MAX_REGISTRY_LENGTH;
    const prevClearOnLogout = CLEAR_ON_LOGOUT;
    const prevPreviewsPaused = this._previewsPaused;
    const prevSearchAllTabs = this._searchAllTabs;

    this._fetchSettings();
    if (!this._temporarySecrets) {
      const hadSecrets = this._secretEntries?.length;
      this._forgetSecrets?.();
      if (hadSecrets) this._refreshHistoryAfterRemoval();
    }
    if (!this._pathEnabled && this._pathExplorer?.actor.visible)
      this._leavePathMode(true);
    if (prevItemLimit !== MAX_REGISTRY_LENGTH)
      this._generatedTabs?.refreshItemLimit();
    if (prevSearchAllTabs !== this._searchAllTabs) this._onSearchTextChanged();
    if (prevPreviewsPaused !== this._previewsPaused)
      this._updatePreviewPauseState();
    if (prevClearOnLogout !== CLEAR_ON_LOGOUT) {
      try {
        this._historySession?.setEnabled(CLEAR_ON_LOGOUT);
      } catch (error) {
        this._showNotification(
          _('Could not save session metadata'),
          error.message,
        );
      }
    }
    this._updateCandidateNumbers();
    this._syncModeButtons();
    if (COPY_FEEDBACK === 0 || PRIVATE_MODE) this._copyFeedback.clear();

    // Remove old entries in case the registry size changed
    this._pruneOldestEntries();

    this._updateButtonText(this._currentClipboardEntry);
    this._updateTopbarLayout();
    this._setMenuWidth();

    if (ENABLE_KEYBINDING) {
      this._bindShortcuts();
    } else {
      this._unbindShortcuts();
    }
  }

  _bindShortcuts() {
    this._unbindShortcuts();
    this._bindShortcut(SETTING_KEY_TOGGLE_MENU, () => this.menu.toggle());
  }

  _unbindShortcuts() {
    this._shortcutsBindingIds.forEach((id) => Main.wm.removeKeybinding(id));

    this._shortcutsBindingIds = [];
  }

  _bindShortcut(name, cb) {
    const ModeType = Shell.hasOwnProperty('ActionMode')
      ? Shell.ActionMode
      : Shell.KeyBindingMode;

    Main.wm.addKeybinding(
      name,
      this.settings,
      Meta.KeyBindingFlags.NONE,
      ModeType.ALL,
      cb.bind(this),
    );

    this._shortcutsBindingIds.push(name);
  }

  _updateTopbarLayout() {
    if (TOPBAR_DISPLAY_MODE === 3) {
      this.icon.visible = false;
      this._buttonText.visible = false;

      this._style_class ??= this.style_class;
      this.style_class = '';
    } else if (this._style_class != null) {
      this.style_class = this._style_class;
      this._style_class = undefined;
    }

    if (TOPBAR_DISPLAY_MODE === 0) {
      this.icon.visible = true;
      this._buttonText.visible = false;
    }
    if (TOPBAR_DISPLAY_MODE === 1) {
      this.icon.visible = false;
      this._buttonText.visible = true;
    }
    if (TOPBAR_DISPLAY_MODE === 2) {
      this.icon.visible = true;
      this._buttonText.visible = true;
    }
    this._downArrow.visible = TOPBAR_DISPLAY_MODE !== 3 && !DISABLE_DOWN_ARROW;
  }

  _disconnectSettings() {
    if (!this._settingsChangedId) {
      return;
    }

    this.settings.disconnect(this._settingsChangedId);
    this._settingsChangedId = undefined;
  }

  _openSettings() {
    this.extension.openPreferences();
    this.menu.close();
  }

  _truncated(s, start, end) {
    if (start < 0) {
      start = 0;
    }
    if (!end) {
      end = start;
      start = 0;
    }
    if (end > s.length) {
      end = s.length;
    }

    const includesStart = start === 0;
    const includesEnd = end === s.length;
    const isMiddle = !includesStart && !includesEnd;
    const length = end - start;
    const overflow = s.length > length;

    // Reduce regex search space. If the string is mostly whitespace,
    // we might end up removing too many characters, but oh well.
    s = s.substring(start, end + 100);

    // Remove new lines and extra spaces so the text fits nicely on one line
    s = s.replace(/\s+/g, ' ').trim();

    if (includesStart && overflow) {
      s = s.substring(0, length - 1) + '…';
    }
    if (includesEnd && overflow) {
      s = '…' + s.substring(1, length);
    }
    if (isMiddle) {
      s = '…' + s.substring(1, length - 1) + '…';
    }

    return s;
  }
}

const ClipboardIndicatorObj = GObject.registerClass(ClipboardIndicator);

export default class PasteBoardExtension extends Extension {
  enable() {
    this.indicatorName = `${this.metadata.name} Indicator`;

    Clipboard = St.Clipboard.get_default();
    let indicator;
    Store.init(this.uuid, {
      currentStateBuilder: () => indicator._currentStateBuilder(),
      onError: (error, backup, recovered) => {
        const indicator = this.clipboardIndicator;
        if (!indicator || indicator._destroyed) return;
        indicator._showNotification(
          recovered
            ? _('Clipboard history was recovered')
            : _('Could not save or load clipboard history'),
          backup
            ? format(
                _(
                  'The readable history was kept. The original file was preserved at: %s',
                ),
                backup,
              )
            : _(
                'Check the storage location and available disk space. Some clipboard history may not have been saved or loaded.',
              ),
        );
      },
    });

    indicator = this.clipboardIndicator = new ClipboardIndicatorObj(this);
    Main.panel.addToStatusArea(this.indicatorName, this.clipboardIndicator, 1);
  }

  disable() {
    this.clipboardIndicator.destroy();
    this.clipboardIndicator = undefined;

    Store.destroy();
    virtualKeyboard = null;
    Clipboard = null;
  }
}
