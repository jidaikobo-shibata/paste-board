# Paste Board for GNOME

**Paste plain text** from your clipboard history, reusable text sets, or command output.
Organize sets in tabs and search across them.

![Paste Board with its top-bar icon, search field, and reusable form fields.](screenshot.png)

## Installation

Supports GNOME Shell 50 on Wayland.

Download or clone this repository and run `make install` from its directory.
Building from source requires GNU Make, gettext, and GLib's
`glib-compile-schemas`. Command features use GJS and the system utilities `setsid` and `kill`.

Pasting masked items uses the system GTK 3 GJS bindings.

Keep the downloaded directory in place. Log out and back in, then enable
**Paste Board for GNOME** in the Extensions app.

## Using Paste Board

Open the panel from the top bar. Use **Up/Down** and **Enter**, or click an item, to paste.
**Left/Right** switches tabs outside the search field. **Esc** closes the panel.

- **Search:** Start typing to search all tabs. Space-separated words match in any order; all must match. **Ctrl+F** toggles search focus.
- **Paths:** Type `~/` or `/ho` and press **Tab** to complete a path. Choose a file or folder with **Up/Down** and press **Enter** to use its absolute path. **Esc** returns to search.
- **Repeated pastes:** Pin the panel to keep it open. You can send **Tab** or **Enter** after each paste.
- **Shortcuts:** In preferences, you can assign a shortcut to open the panel and modifiers + **1–9** to paste numbered items. Both are off by default.

When the panel is unpinned, pasting a history item with **Enter** or a click makes it
the current clipboard and moves it to the top. Pasting from a set, by number, or
with the panel pinned normally preserves your previous copy. By default, Paste Board
skips these pastes if it cannot preserve the previous formatting. You can allow a
text-only fallback in preferences.

## Paste sets

Create a tab with the new-tab button. Add history items with **+** or drag them
onto the tab. You can edit their names and text, drag to reorder them, or
right-click the tab to rename or delete the set.

## Commands

**Commands run with your permissions.** Use only commands you trust. Choose
**Direct execution** for a program and its arguments, or **Bash (one-liner)** for
pipes and variable expansion. Commands must run without interactive input.

### Command items

Edit a set item and choose **Command** to paste its output. For example,
`date '+%Y-%m-%d'` pastes today's date. Use **Run and preview** to try it,
or enable automatic previews when opening the tab.

![The Quick text tab shows the output of date and release-tag commands.](screenshots/command-items.png)

### Generated tabs

Choose **Generate from command** when creating a tab. Opening the tab runs the
command by default. Each non-empty output line becomes a separate paste candidate.
Refresh to run it again, or enable **Run command during cross-tab search**.
The pause icon suspends automatic execution.

For an **SSH connections** tab, use this Bash command:

```bash
sed -nE 's/^[[:space:]]*[Hh][Oo][Ss][Tt][[:space:]]+/ssh /p' ~/.ssh/config
```

![The SSH connections tab lists four generated SSH commands.](screenshots/generated-tab.png)

## Export and import

Export paste sets and settings as JSON from preferences. Clipboard history is
excluded. Import adds sets to your existing ones and optionally restores
preferences and shortcuts. Automatic execution is disabled for imported commands.

## Privacy

Copies marked confidential by the source app appear as “Confidential item” for
two minutes by default. You can change the duration in preferences. These items stay in memory and are excluded
from search and diagnostics. Turn off temporary retention in preferences to skip them entirely.

Private mode pauses history collection and command execution. Preferences can
clear history on logout while keeping paste sets. Recovery backups may remain;
clearing history does not securely erase data from disk.

## Origins and license

Derived from [Gnome Clipboard History](https://github.com/SUPERCILEX/gnome-clipboard-history)
by SUPERCILEX, itself derived from
[Clipboard Indicator](https://github.com/Tudmotu/gnome-shell-extension-clipboard-indicator).

Many thanks to the original authors and contributors for their work, which made
Paste Board possible.

Released under the [MIT License](LICENSE). Original copyright notices and
translator credits are preserved.
