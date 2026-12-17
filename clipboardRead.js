import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { SECRET_HINT } from './secretClipboard.js';
import { _ } from './i18n.js';
import { MAX_TEXT_BYTES } from './inputLimits.js';

// These targets represent the same plain text in a supported encoding.
const utf8Plain = (type) =>
  /^text\/plain\s*;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*$/i.test(type);
export const isPlainTextTarget = (type) =>
  utf8Plain(type) ||
  ['text/plain', 'UTF8_STRING', 'TEXT', 'STRING'].includes(type);

const fileTransferTypes = new Set([
  'text/uri-list',
  'x-special/gnome-copied-files',
  'application/vnd.portal.filetransfer',
  'application/vnd.portal.files',
  'application/x-kde-cutselection',
]);

// Mutter enforces the transfer bound before a clipboard owner can fill memory.
export function readClipboardText(
  selection,
  type,
  {
    limit = MAX_TEXT_BYTES,
    timeoutMs = 3000,
    requireRestorableText = false,
    allowTextOnlyFallback = false,
    onSecret = null,
  } = {},
) {
  const cancellable = new Gio.Cancellable();
  let cancel;
  let secret = false;
  const promise = new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (error, text = null) => {
      if (settled) return;
      settled = true;
      if (timer) GLib.Source.remove(timer);
      timer = null;
      cancellable.cancel();
      if (error) reject(error);
      else resolve(text);
    };
    let readFailure = _('Could not read clipboard text.');
    let hasTextTarget = false;
    let checkingHint = false;
    const unreadable = (error = new Error(readFailure)) => {
      if (hasTextTarget && allowTextOnlyFallback && !checkingHint && !secret)
        error.code = 'previous-text-unavailable';
      finish(error);
    };
    // An explicitly cancelled or superseded request must never start a paste.
    cancel = () => finish(new Error(readFailure));
    try {
      const types = selection.get_mimetypes(type) || [];
      if (
        requireRestorableText &&
        types.some((mime) =>
          fileTransferTypes.has(mime.split(';', 1)[0].trim().toLowerCase()),
        )
      ) {
        finish(
          new Error(_('Paste skipped to preserve files on the clipboard.')),
        );
        return;
      }
      const mixed =
        requireRestorableText && types.some((type) => !isPlainTextTarget(type));
      if (mixed)
        readFailure = _(
          'Paste skipped because the previous clipboard contents could not be saved as text.',
        );
      const utf8Targets = types.filter(
        (type) =>
          /^text\/plain\s*;/i.test(type) &&
          /;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*(?:;|$)/i.test(type),
      );
      const aliases = ['UTF8_STRING', 'text/plain', 'STRING', 'TEXT'];
      const candidates = [
        ...new Set(utf8Targets),
        ...aliases.filter((mime) => types.includes(mime)),
      ];
      if (!candidates.length) {
        if (requireRestorableText && types.length)
          finish(
            new Error(
              _('Paste skipped to preserve non-text clipboard content.'),
            ),
          );
        else finish(null);
        return;
      }
      hasTextTarget = true;
      timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
        timer = null;
        unreadable();
        return GLib.SOURCE_REMOVE;
      });
      // All formats share the original deadline and cancellation token.
      let index = 0;
      const tryNext = () => {
        if (settled) return;
        const mime = candidates[index++];
        if (!mime) {
          unreadable();
          return;
        }
        const output = Gio.MemoryOutputStream.new_resizable();
        try {
          selection.transfer_async(
            type,
            mime,
            limit + 1,
            output,
            cancellable,
            (source, result) => {
              let text;
              try {
                source.transfer_finish(result);
                if (settled) return;
                output.close(null);
                const bytes = output.steal_as_bytes().get_data();
                if (bytes.length > limit) {
                  const error = new Error(
                    _('Copied text exceeds the size limit.'),
                  );
                  error.code = 'size-limit';
                  unreadable(error);
                  return;
                }
                if (bytes.includes(0))
                  throw new Error('Invalid clipboard text');
                const decoded =
                  mime === 'STRING'
                    ? GLib.convert(bytes, 'UTF-8', 'ISO-8859-1')[0]
                    : bytes;
                text = new TextDecoder('utf-8', { fatal: true }).decode(
                  decoded,
                );
              } catch {
                tryNext();
                return;
              }
              if (
                !text.length &&
                (index < candidates.length || mixed || allowTextOnlyFallback)
              ) {
                tryNext();
              } else if (mixed && !allowTextOnlyFallback) {
                const error = new Error(
                  _(
                    'Paste skipped to preserve the formatting of your previous copy.',
                  ),
                );
                error.code = 'text-only-fallback-disabled';
                finish(error);
              } else finish(null, text);
            },
          );
        } catch {
          Promise.resolve().then(tryNext);
        }
      };
      const hint = types.find(
        (mime) => mime.toLowerCase() === SECRET_HINT.toLowerCase(),
      );
      if (!hint) {
        tryNext();
        return;
      }
      // An unreadable hint must never downgrade a potentially secret offer.
      checkingHint = true;
      const marker = Gio.MemoryOutputStream.new_resizable();
      selection.transfer_async(
        type,
        hint,
        16,
        marker,
        cancellable,
        (source, result) => {
          try {
            source.transfer_finish(result);
            if (settled) return;
            marker.close(null);
            const value = new TextDecoder('utf-8', { fatal: true }).decode(
              marker.steal_as_bytes().get_data(),
            );
            checkingHint = false;
            // Some Wayland owners advertise the hint but return no bytes.
            if (!value || value.replace(/\0$/, '') === 'secret') {
              secret = true;
              if (!onSecret?.()) {
                const error = new Error(
                  _('Paste skipped to protect a confidential clipboard item.'),
                );
                error.code = 'secret-clipboard';
                finish(error);
                return;
              }
            }
            tryNext();
          } catch {
            finish(new Error(readFailure));
          }
        },
      );
    } catch {
      unreadable();
    }
  });
  return { promise, cancel: () => cancel() };
}
