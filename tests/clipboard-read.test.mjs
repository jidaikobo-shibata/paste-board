import GLib from 'gi://GLib';
import { readClipboardText } from '../clipboardRead.js';
let checks = 0;
const equal = (a, b) => {
  if (a !== b) throw Error(`${a} != ${b}`);
  checks++;
};
function selection(bytes, mime = 'text/plain;charset=utf-8') {
  return {
    get_mimetypes: () => [mime],
    transfer_finish: () => true,
    transfer_async(type, selected, size, output, cancellable, callback) {
      equal(selected, mime);
      equal(size, 9);
      GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        if (!cancellable.is_cancelled())
          output.write_all(bytes.subarray(0, size), null);
        callback(this, {});
        return GLib.SOURCE_REMOVE;
      });
    },
  };
}
async function reject(read, code, message) {
  let failed = false;
  try {
    await read.promise;
  } catch (error) {
    if (arguments.length > 1) equal(error.code, code);
    if (message) equal(error.message, message);
    failed = true;
  }
  equal(failed, true);
}
async function main() {
  const options = { limit: 8, timeoutMs: 100 };
  const hint = 'x-kde-passwordManagerHint';
  const calls = [];
  let marker = 'secret';
  const marked = {
    get_mimetypes: () => ['text/plain', hint],
    transfer_finish: () => true,
    transfer_async(_type, mime, _size, out, _cancel, cb) {
      calls.push(mime);
      if (marker === null) throw Error('unreadable hint');
      out.write_all(
        new TextEncoder().encode(mime === hint ? marker : 'dummy'),
        null,
      );
      cb(this, {});
    },
  };
  await reject(readClipboardText(marked, 1, options), 'secret-clipboard');
  equal(calls.join(','), hint);
  equal(
    await readClipboardText(marked, 1, { ...options, onSecret: () => true })
      .promise,
    'dummy',
  );
  marker = '';
  await reject(readClipboardText(marked, 1, options), 'secret-clipboard');
  marker = null;
  calls.length = 0;
  await reject(
    readClipboardText(marked, 1, { ...options, allowTextOnlyFallback: true }),
    undefined,
  );
  equal(calls.join(','), hint);
  marker = 'public';
  equal(await readClipboardText(marked, 1, options).promise, 'dummy');
  equal(
    await readClipboardText(
      selection(new TextEncoder().encode('日本')),
      1,
      options,
    ).promise,
    '日本',
  );
  equal(
    await readClipboardText(
      selection(new Uint8Array([233]), 'STRING'),
      1,
      options,
    ).promise,
    'é',
  );
  await reject(
    readClipboardText(selection(new Uint8Array(9).fill(65)), 1, options),
  );
  await reject(readClipboardText(selection(new Uint8Array([255])), 1, options));
  await reject(
    readClipboardText(selection(new Uint8Array([65, 0, 66])), 1, options),
  );
  equal(
    await readClipboardText({ get_mimetypes: () => ['image/png'] }, 1, options)
      .promise,
    null,
  );
  const protectedRead = { ...options, requireRestorableText: true };
  equal(
    await readClipboardText({ get_mimetypes: () => [] }, 1, protectedRead)
      .promise,
    null,
  );
  await reject(
    readClipboardText({ get_mimetypes: () => ['image/png'] }, 1, protectedRead),
  );
  for (const mime of [
    'text/plain; charset=UTF-8',
    'TEXT/PLAIN; charset = "utf-8"',
  ]) {
    const source = selection(new TextEncoder().encode('日本'), mime);
    source.get_mimetypes = () => ['STRING', 'text/plain', mime];
    equal(await readClipboardText(source, 1, protectedRead).promise, '日本');
  }
  for (const extra of ['text/html', 'image/png', 'application/x-writer']) {
    const source = selection(new TextEncoder().encode('body'));
    const plain = source.get_mimetypes()[0];
    source.get_mimetypes = () => [plain, extra];
    equal(await readClipboardText(source, 1, options).promise, 'body');
    await reject(
      readClipboardText(source, 1, protectedRead),
      'text-only-fallback-disabled',
    );
    equal(
      await readClipboardText(source, 1, {
        ...protectedRead,
        allowTextOnlyFallback: true,
      }).promise,
      'body',
    );
  }
  await reject(
    readClipboardText({ get_mimetypes: () => ['image/png'] }, 1, {
      ...protectedRead,
      allowTextOnlyFallback: true,
    }),
  );
  for (const allowTextOnlyFallback of [false, true]) {
    const image = { get_mimetypes: () => ['image/png'] };
    equal(
      await readClipboardText(image, 1, { ...options, allowTextOnlyFallback })
        .promise,
      null,
    );
    await reject(
      readClipboardText(image, 1, { ...protectedRead, allowTextOnlyFallback }),
    );
    for (const first of [new Uint8Array(), new Uint8Array([255]), null]) {
      const tried = [];
      const multi = {
        get_mimetypes: () => ['text/plain', 'UTF8_STRING'],
        transfer_finish: () => true,
        transfer_async(type, mime, size, output, cancellable, callback) {
          tried.push(mime);
          const bytes =
            mime === 'UTF8_STRING'
              ? first
              : new TextEncoder().encode('original');
          if (!bytes) throw Error('Unavailable target');
          output.write_all(bytes, null);
          callback(this, {});
        },
      };
      equal(
        await readClipboardText(multi, 1, {
          ...protectedRead,
          allowTextOnlyFallback,
        }).promise,
        'original',
      );
      equal(tried.join(','), 'UTF8_STRING,text/plain');
    }
  }
  for (const fileType of [
    'text/uri-list',
    'Text/Uri-List; charset=UTF-8',
    'x-special/gnome-copied-files',
    'application/vnd.portal.filetransfer',
    'application/vnd.portal.files',
    'application/x-kde-cutselection',
  ]) {
    for (const allowTextOnlyFallback of [false, true]) {
      const source = selection(
        new TextEncoder().encode('/tmp/a'),
        'text/plain',
      );
      source.get_mimetypes = () => ['text/plain', fileType];
      await reject(
        readClipboardText(source, 1, {
          ...protectedRead,
          allowTextOnlyFallback,
        }),
        undefined,
        'Paste skipped to preserve files on the clipboard.',
      );
      equal(
        await readClipboardText(source, 1, {
          ...options,
          allowTextOnlyFallback,
        }).promise,
        '/tmp/a',
      );
    }
  }
  const empty = selection(new Uint8Array());
  empty.get_mimetypes = () => ['text/plain;charset=utf-8', 'text/html'];
  for (const allowTextOnlyFallback of [false, true])
    await reject(
      readClipboardText(empty, 1, {
        ...protectedRead,
        allowTextOnlyFallback,
      }),
      allowTextOnlyFallback ? 'previous-text-unavailable' : undefined,
      'Paste skipped because the previous clipboard contents could not be saved as text.',
    );
  const stalled = { get_mimetypes: () => ['text/plain'], transfer_async() {} };
  await reject(readClipboardText(stalled, 1, { limit: 8, timeoutMs: 10 }));
  await reject(
    readClipboardText(stalled, 1, {
      ...protectedRead,
      allowTextOnlyFallback: true,
      timeoutMs: 10,
    }),
    'previous-text-unavailable',
  );
  const cancelled = readClipboardText(stalled, 1, {
    ...protectedRead,
    allowTextOnlyFallback: true,
  });
  cancelled.cancel();
  await reject(cancelled, undefined);
  print(`Bounded clipboard reads: ${checks} checks passed`);
}
const loop = GLib.MainLoop.new(null, false);
let failure;
main()
  .catch((e) => {
    failure = e;
  })
  .finally(() => loop.quit());
loop.run();
if (failure) throw failure;
