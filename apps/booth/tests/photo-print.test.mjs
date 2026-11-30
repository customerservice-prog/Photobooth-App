import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {preparePhotoPrint, openPhotoPrint, PHOTO_PRINT_GUIDANCE} from '../app/lib/photo-print.mjs';

async function jpegArtifact(width = 1200, height = 1800, options = {}) {
  const bytes = await sharp({create: {width, height, channels: 3, background: '#b51a78'}}).jpeg(options).toBuffer();
  const file = new File([bytes], 'wedding-photo-strip.jpg', {type: 'image/jpeg'});
  return {file, blob: file, width, height, dataUrl: 'existing-preview', key: 'existing-key'};
}

const portrait = await preparePhotoPrint(await jpegArtifact());

function parsePdf(buffer) {
  const text = buffer.toString('latin1');
  assert.match(text, /^%PDF-1\.7\n/);
  const start = /startxref\n(\d+)\n%%EOF\n$/.exec(text);
  assert.ok(start, 'PDF has a complete trailer');
  const xref = Number(start[1]);
  assert.equal(text.slice(xref, xref + 9), 'xref\n0 6\n');
  const entries = text.slice(xref + 9).split('\n').slice(0, 6);
  assert.equal(entries[0], '0000000000 65535 f ');
  const objects = [];
  for (let number = 1; number <= 5; number++) {
    assert.match(entries[number], /^\d{10} 00000 n $/);
    const offset = Number(entries[number].slice(0, 10));
    assert.equal(text.slice(offset, offset + 7), `${number} 0 obj`, `xref ${number} addresses exact binary offset`);
    const end = number === 5 ? xref : Number(entries[number + 1].slice(0, 10));
    objects[number] = {text: text.slice(offset, end), offset};
  }
  return {text, objects};
}

for (const [width, height, points] of [[1200, 1800, [288, 432]], [1800, 1200, [432, 288]]]) {
  test(`${width}×${height} source becomes one exact 4×6 page with byte-identical JPEG`, async () => {
    const source = await jpegArtifact(width, height, {progressive: height === 1200});
    const artifact = await preparePhotoPrint(source);
    assert.equal(artifact.file, source.file);
    assert.equal(artifact.blob, source.blob);
    assert.equal(artifact.key, source.key);
    assert.equal(artifact.dataUrl, source.dataUrl);
    assert.equal(artifact.printPdf.file.type, 'application/pdf');
    assert.equal(artifact.printPdf.file.name, 'wedding-photo-strip-print.pdf');
    assert.deepEqual([artifact.printPdf.widthPoints, artifact.printPdf.heightPoints], points);
    const pdf = Buffer.from(await artifact.printPdf.blob.arrayBuffer());
    assert.deepEqual(Buffer.from(await artifact.printPdf.file.arrayBuffer()), pdf);
    const {objects, text} = parsePdf(pdf);
    assert.match(objects[1].text, /\/PrintScaling \/None/);
    assert.match(objects[2].text, /\/Kids \[3 0 R\] \/Count 1/);
    assert.ok(objects[3].text.includes(`/MediaBox [0 0 ${points[0]} ${points[1]}]`));
    assert.match(objects[3].text, /\/Photo 4 0 R/);
    assert.match(objects[3].text, /\/Contents 5 0 R/);
    assert.ok(objects[4].text.includes(`/Width ${width} /Height ${height}`));
    assert.match(objects[4].text, /\/DeviceRGB \/BitsPerComponent 8 \/Filter \/DCTDecode/);
    const imageStart = objects[4].offset + objects[4].text.indexOf('stream\n') + 7;
    const length = Number(/\/Length (\d+)/.exec(objects[4].text)[1]);
    assert.equal(length, source.file.size);
    assert.deepEqual(pdf.subarray(imageStart, imageStart + length), Buffer.from(await source.file.arrayBuffer()));
    const content = `q\n${points[0]} 0 0 ${points[1]} 0 0 cm\n/Photo Do\nQ\n`;
    assert.ok(objects[5].text.includes(`stream\n${content}endstream`), 'image maps precisely to all four page edges');
    assert.ok(objects[5].text.includes(`/Length ${Buffer.byteLength(content)}`));
    assert.doesNotMatch(objects[5].text, /\b(BT|ET|Tj|TJ)\b/);
    assert.equal((text.match(/\/Type \/Page\b/g) || []).length, 1);
  });
}

test('rejects non-JPEG, corrupt/truncated JPEG, and a non-4×6 image', async () => {
  await assert.rejects(preparePhotoPrint({file: new File(['png'], 'x.png', {type: 'image/png'})}), {code: 'PHOTO_PRINT_INVALID_JPEG'});
  await assert.rejects(preparePhotoPrint({file: new File(['fake JPEG'], 'x.jpg', {type: 'image/jpeg'})}), {code: 'PHOTO_PRINT_INVALID_JPEG'});
  const bytes = new Uint8Array(await portrait.file.arrayBuffer());
  await assert.rejects(preparePhotoPrint({file: new File([bytes.slice(0, -2)], 'truncated.jpg', {type: 'image/jpeg'})}), {code: 'PHOTO_PRINT_INVALID_JPEG'});
  await assert.rejects(preparePhotoPrint(await jpegArtifact(1200, 1200)), {code: 'PHOTO_PRINT_INVALID_JPEG'});
  await assert.rejects(preparePhotoPrint({...portrait, width: 999}), {code: 'PHOTO_PRINT_INVALID_JPEG'});
  await assert.rejects(preparePhotoPrint(null), {code: 'PHOTO_PRINT_NOT_READY'});
});

function desktopHarness(viewer = {closed: false, opener: 'old'}) {
  const opened = [], revoked = [], timers = new Map(), listeners = new Map();
  let timerId = 0;
  return {
    opened, revoked, timers, listeners, viewer,
    deps: {
      nav: {platform: 'Win32', userAgent: 'Windows', maxTouchPoints: 0},
      win: {
        open: (...args) => { opened.push(args); return viewer; },
        setTimeout: callback => { const id = ++timerId; timers.set(id, callback); return id; },
        clearTimeout: id => timers.delete(id),
        addEventListener: (name, callback) => listeners.set(name, callback),
        removeEventListener: name => listeners.delete(name),
      },
      urlApi: {createObjectURL: blob => { assert.equal(blob, portrait.printPdf.blob); return 'blob:ready-pdf'; }, revokeObjectURL: url => revoked.push(url)},
    },
    tick() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(callback => callback()); },
  };
}

for (const nav of [
  {platform: 'iPad', userAgent: 'iPad', maxTouchPoints: 5},
  {platform: 'iPhone', userAgent: 'Mozilla iPhone', maxTouchPoints: 5},
  {platform: 'MacIntel', userAgent: 'Mozilla Macintosh Safari', maxTouchPoints: 5},
]) {
  test(`native photo share retains tap activation on ${nav.platform}/${nav.maxTouchPoints}`, async () => {
    let called = false, finish;
    const completion = new Promise(resolve => { finish = resolve; });
    const receipt = openPhotoPrint(portrait, {nav: {...nav, canShare: data => data.files[0] === portrait.file, share: data => {
      called = true; assert.deepEqual(data, {files: [portrait.file]}); return completion;
    }}, win: {open: () => assert.fail('must not open a PDF after starting native sharing')}});
    assert.equal(called, true, 'share ran synchronously before openPhotoPrint returned');
    assert.equal(receipt.method, 'photo-share');
    assert.equal(receipt.completion, completion);
    finish(); await receipt.completion;
  });
}

test('desktop opens PDF synchronously even if its share sheet supports files', async () => {
  const harness = desktopHarness();
  harness.deps.nav = {platform: 'MacIntel', userAgent: 'Macintosh', maxTouchPoints: 0, canShare: () => true, share: () => assert.fail('desktop should use PDF')};
  const receipt = openPhotoPrint(portrait, harness.deps);
  assert.equal(receipt.method, 'pdf');
  assert.deepEqual(harness.opened, [['blob:ready-pdf', '_blank']]);
  assert.equal(harness.viewer.opener, null);
  await receipt.completion;
  assert.deepEqual(harness.revoked, [], 'handoff completion must not revoke the file while it is printing');
  assert.equal(receipt.close(), false, 'cleanup never closes an active viewer');
  assert.deepEqual(harness.revoked, []);
  harness.viewer.closed = true; harness.tick();
  assert.deepEqual(harness.revoked, ['blob:ready-pdf']);
  assert.equal(harness.timers.size, 0);
  assert.equal(harness.listeners.size, 0);
  assert.equal(receipt.close(), true);
  assert.equal(harness.revoked.length, 1);
});

test('missing, declined, or throwing native file capability falls back to prepared PDF', async () => {
  for (const canShare of [undefined, () => false, () => { throw new TypeError('unsupported'); }]) {
    const harness = desktopHarness();
    harness.deps.nav = {userAgent: 'iPad', platform: 'iPad', canShare, share: () => assert.fail('unsupported file share must not start')};
    const receipt = openPhotoPrint(portrait, harness.deps);
    assert.equal(receipt.method, 'pdf');
    await receipt.completion;
    harness.viewer.closed = true; receipt.close();
  }
});

test('blocked popup revokes unused URL and reports a retryable error', () => {
  const harness = desktopHarness(null);
  assert.throws(() => openPhotoPrint(portrait, harness.deps), {code: 'PHOTO_PRINT_POPUP_BLOCKED'});
  assert.deepEqual(harness.revoked, ['blob:ready-pdf']);
  assert.equal(harness.timers.size, 0);
});

test('native cancellation surfaces AbortError without a second print handoff', async () => {
  const cancelled = new DOMException('Cancelled', 'AbortError');
  const receipt = openPhotoPrint(portrait, {nav: {platform: 'iPad', canShare: () => true, userAgent: 'iPad', share: () => Promise.reject(cancelled)}, win: {open: () => assert.fail('cancel must not open a PDF')}});
  await assert.rejects(receipt.completion, error => error === cancelled);
});

test('print cannot start before its file is prepared', () => {
  assert.throws(() => openPhotoPrint(null, {}), {code: 'PHOTO_PRINT_NOT_READY'});
  assert.throws(() => openPhotoPrint({file: portrait.file}, {}), {code: 'PHOTO_PRINT_NOT_READY'});
});

test('bfcache lifecycle pauses watcher without revoking an open print and resumes it', () => {
  const harness = desktopHarness();
  openPhotoPrint(portrait, harness.deps);
  harness.listeners.get('pagehide')({persisted: true});
  assert.equal(harness.timers.size, 0);
  assert.deepEqual(harness.revoked, []);
  harness.listeners.get('pageshow')({persisted: true});
  assert.equal(harness.timers.size, 1);
  harness.viewer.closed = true; harness.tick();
  assert.equal(harness.revoked.length, 1);
});

test('guidance tells guests how to complete each file handoff without claiming success', () => {
  assert.match(PHOTO_PRINT_GUIDANCE.photoShare, /Choose Print/);
  assert.match(PHOTO_PRINT_GUIDANCE.photoShare, /save the photo/);
  assert.match(PHOTO_PRINT_GUIDANCE.pdf, /Ctrl\/Cmd\+P/);
  assert.match(PHOTO_PRINT_GUIDANCE.pdf, /borderless/);
  assert.doesNotMatch(PHOTO_PRINT_GUIDANCE.pdf, /successfully printed/i);
});
