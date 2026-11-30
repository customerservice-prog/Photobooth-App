// Photo printing must hand off the finished image/file, never the surrounding
// webpage. Preparing the PDF is asynchronous; opening it is kept in the tap.
export const PHOTO_PRINT_GUIDANCE = Object.freeze({
  photoShare: 'Choose Print in the sharing options, then Canon SELPHY CP1500 and Postcard / 4×6. If Print is unavailable, save the photo and print it from Photos.',
  pdf: 'A 4×6 print file opened. Use its Print button or Ctrl/Cmd+P, select Canon SELPHY CP1500, Postcard / 4×6 borderless, and one page per sheet.',
});

function failure(message, code) {
  return Object.assign(new Error(message), {code});
}

function invalidJpeg() {
  return failure('The print photo must be a complete portrait or landscape 4×6 JPEG.', 'PHOTO_PRINT_INVALID_JPEG');
}

// Read the frame dimensions without decoding or recompressing the approved
// JPEG. Scan markers as well, so a truncated file is never handed to printing.
function jpegFrame(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw invalidJpeg();
  let cursor = 2, frame, hasScan = false, ended = false;
  while (cursor < bytes.length) {
    if (bytes[cursor++] !== 0xff) throw invalidJpeg();
    while (bytes[cursor] === 0xff) cursor++;
    const marker = bytes[cursor++];
    if (marker === 0xd9) { ended = true; break; }
    if (marker === undefined || marker === 0x00 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) throw invalidJpeg();
    if (marker === 0x01) continue;
    if (cursor + 2 > bytes.length) throw invalidJpeg();
    const length = bytes[cursor] * 256 + bytes[cursor + 1];
    if (length < 2 || cursor + length > bytes.length) throw invalidJpeg();
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      if (frame || ![0xc0, 0xc1, 0xc2].includes(marker) || length < 8) throw invalidJpeg();
      const precision = bytes[cursor + 2];
      const height = bytes[cursor + 3] * 256 + bytes[cursor + 4];
      const width = bytes[cursor + 5] * 256 + bytes[cursor + 6];
      const components = bytes[cursor + 7];
      if (precision !== 8 || ![1, 3].includes(components) || length !== 8 + 3 * components || !width || !height) throw invalidJpeg();
      frame = {width, height, components};
    }
    if (marker === 0xda) {
      if (!frame || length < 6 || length !== 6 + 2 * bytes[cursor + 2]) throw invalidJpeg();
      hasScan = true;
    }
    cursor += length;
    if (marker === 0xda) {
      // Entropy-coded image data contains escaped FF bytes and restart markers.
      // A different marker ends this scan (progressive JPEGs can have several).
      while (cursor < bytes.length) {
        if (bytes[cursor] !== 0xff) { cursor++; continue; }
        const next = bytes[cursor + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) { cursor += 2; continue; }
        if (next === 0xff) { cursor++; continue; }
        break;
      }
    }
  }
  if (!frame || !hasScan || !ended) throw invalidJpeg();
  if (frame.width * 3 !== frame.height * 2 && frame.width * 2 !== frame.height * 3) throw invalidJpeg();
  return frame;
}

function buildPdf(jpeg, frame) {
  const widthPoints = frame.width > frame.height ? 432 : 288;
  const heightPoints = frame.width > frame.height ? 288 : 432;
  const encoder = new TextEncoder(), parts = [], offsets = [0];
  let size = 0;
  const append = value => {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    parts.push(bytes); size += bytes.byteLength;
  };
  const object = (number, value) => {
    offsets[number] = size;
    append(`${number} 0 obj\n${value}\nendobj\n`);
  };
  append('%PDF-1.7\n');
  append(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  object(1, '<< /Type /Catalog /Pages 2 0 R /ViewerPreferences << /PrintScaling /None /PickTrayByPDFSize true >> >>');
  object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${widthPoints} ${heightPoints}] /Resources << /XObject << /Photo 4 0 R >> >> /Contents 5 0 R >>`);
  offsets[4] = size;
  append(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${frame.width} /Height ${frame.height} /ColorSpace /${frame.components === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.byteLength} >>\nstream\n`);
  append(jpeg);
  append('\nendstream\nendobj\n');
  const commands = `q\n${widthPoints} 0 0 ${heightPoints} 0 0 cm\n/Photo Do\nQ\n`;
  object(5, `<< /Length ${encoder.encode(commands).byteLength} >>\nstream\n${commands}endstream`);
  const xrefOffset = size;
  append('xref\n0 6\n0000000000 65535 f \n');
  for (let index = 1; index <= 5; index++) append(`${String(offsets[index]).padStart(10, '0')} 00000 n \n`);
  append(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return {blob: new Blob(parts, {type: 'application/pdf'}), widthPoints, heightPoints};
}

export async function preparePhotoPrint(artifact) {
  const file = artifact?.file;
  if (!file || typeof file.arrayBuffer !== 'function') throw failure('Your print photo is still being prepared.', 'PHOTO_PRINT_NOT_READY');
  if (!/^image\/jpe?g$/i.test(file.type)) throw invalidJpeg();
  const jpeg = new Uint8Array(await file.arrayBuffer()), frame = jpegFrame(jpeg);
  if ((artifact.width !== undefined && artifact.width !== frame.width) || (artifact.height !== undefined && artifact.height !== frame.height)) throw invalidJpeg();
  const pdf = buildPdf(jpeg, frame);
  const name = String(file.name || 'photo.jpg').replace(/\.[^.]+$/, '') + '-print.pdf';
  return {...artifact, width: frame.width, height: frame.height,
    printPdf: {...pdf, file: new File([pdf.blob], name, {type: 'application/pdf'})}};
}

function appleTouchDevice(nav) {
  return /iPad|iPhone|iPod/i.test(nav?.userAgent || '') ||
    ((nav?.platform === 'MacIntel' || /Macintosh/i.test(nav?.userAgent || '')) && Number(nav?.maxTouchPoints) > 1);
}

// Keep each viewer's URL alive while that viewer can still print. close() is
// cleanup-only: it never shuts a viewer, and only revokes after it has closed.
// Nothing is revoked on handoff completion or another window's afterprint.
function keepViewerUrl(viewer, objectUrl, win, urlApi) {
  let timer, released = false;
  const schedule = typeof win?.setTimeout === 'function' ? win.setTimeout.bind(win) : globalThis.setTimeout;
  const unschedule = typeof win?.clearTimeout === 'function' ? win.clearTimeout.bind(win) : globalThis.clearTimeout;
  const pause = () => { if (timer !== undefined) unschedule(timer); timer = undefined; };
  const release = () => {
    if (released) return true;
    let closed = false;
    try { closed = viewer.closed === true; } catch (_) { /* Cross-origin viewer: keep its file alive. */ }
    if (!closed) return false;
    released = true; pause();
    win?.removeEventListener?.('pagehide', hide);
    win?.removeEventListener?.('pageshow', resume);
    urlApi.revokeObjectURL(objectUrl);
    return true;
  };
  const resume = () => {
    if (released || timer !== undefined || release()) return;
    timer = schedule(() => { timer = undefined; resume(); }, 1000);
    timer?.unref?.();
  };
  const hide = () => {
    // The browser releases document-owned URLs on unload. For a bfcache page,
    // pageshow resumes watching; neither case closes the user's print viewer.
    pause();
  };
  win?.addEventListener?.('pagehide', hide);
  win?.addEventListener?.('pageshow', resume);
  resume();
  return release;
}

// This function intentionally is NOT async. Native file sharing and window.open
// must run synchronously in the original click's transient activation. iPad and
// iPhone use photo sharing; desktop share sheets do not reliably offer Print.
export function openPhotoPrint(artifact, {nav = globalThis.navigator, win = globalThis.window, urlApi = globalThis.URL} = {}) {
  if (!artifact?.file || !artifact?.printPdf?.blob) throw failure('Your print photo is still being prepared.', 'PHOTO_PRINT_NOT_READY');
  let canShare = false;
  if (appleTouchDevice(nav) && typeof nav?.share === 'function' && typeof nav?.canShare === 'function') {
    try { canShare = nav.canShare({files: [artifact.file]}); } catch (_) { /* Use the prepared PDF. */ }
  }
  if (canShare) {
    // Do not silently retry a rejected/cancelled share: that could start a
    // second print or override the user's decision to cancel the native sheet.
    const completion = Promise.resolve(nav.share({files: [artifact.file]}));
    return {method: 'photo-share', completion};
  }
  if (typeof win?.open !== 'function' || typeof urlApi?.createObjectURL !== 'function' || typeof urlApi?.revokeObjectURL !== 'function') {
    throw failure('This device could not open the print file. Save the photo and print it from Photos.', 'PHOTO_PRINT_UNAVAILABLE');
  }
  const objectUrl = urlApi.createObjectURL(artifact.printPdf.blob);
  let viewer;
  try {
    viewer = win.open(objectUrl, '_blank');
  } catch (error) {
    urlApi.revokeObjectURL(objectUrl);
    throw error;
  }
  if (!viewer) {
    urlApi.revokeObjectURL(objectUrl);
    throw failure('Allow pop-ups for this photobooth, then tap Print again to open the 4×6 print file.', 'PHOTO_PRINT_POPUP_BLOCKED');
  }
  try { viewer.opener = null; } catch (_) { /* Some PDF viewers are isolated. */ }
  return {method: 'pdf', completion: Promise.resolve(), close: keepViewerUrl(viewer, objectUrl, win, urlApi)};
}
