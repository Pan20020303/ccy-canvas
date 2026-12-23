// ZIP32 STORE for pre-compressed media. Reuse the downloaded Blob objects:
// only metadata and a bounded CRC window need to be materialized in JS.
// Batch limits (500 files, 512 MiB) keep offsets well below ZIP64 limits.
export interface ZipEntry { name: string; blob: Blob }

// Reflected ZIP CRC-32, slicing by 8. Table k includes the effect of
// k trailing zero bytes, so a block needs only one dependency on the prior CRC.
const crcTable = new Uint32Array(8 * 256); // 8 KiB shared across all entries
for (let index = 0; index < 256; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  crcTable[index] = value;
}
for (let index = 256; index < crcTable.length; index++) {
  const value = crcTable[index - 256];
  crcTable[index] = crcTable[value & 255] ^ (value >>> 8);
}

function updateCrc(crc: number, view: DataView): number {
  let i = 0;
  const length = view.byteLength;
  for (; i + 8 <= length; i += 8) {
    const a = crc ^ view.getUint32(i, true);
    const b = view.getUint32(i + 4, true);
    crc =
      crcTable[7 * 256 + (a & 255)] ^ crcTable[6 * 256 + ((a >>> 8) & 255)] ^
      crcTable[5 * 256 + ((a >>> 16) & 255)] ^ crcTable[4 * 256 + (a >>> 24)] ^
      crcTable[3 * 256 + (b & 255)] ^ crcTable[2 * 256 + ((b >>> 8) & 255)] ^
      crcTable[256 + ((b >>> 16) & 255)] ^ crcTable[b >>> 24];
  }
  for (; i < length; i++) crc = crcTable[(crc ^ view.getUint8(i)) & 255] ^ (crc >>> 8);
  return crc;
}

const windowBytes = 256 * 1024;
const encoder = new TextEncoder();

function header(size: number, signature: number) {
  const fields = new DataView(new ArrayBuffer(size));
  fields.setUint32(0, signature, true);
  return fields;
}

export async function packMediaZip(
  files: ZipEntry[], signal: AbortSignal, progress: (percent: number) => void,
): Promise<Blob> {
  signal.throwIfAborted();
  const total = files.reduce((sum, entry) => sum + entry.blob.size, 0);
  if (total >= 0xffffffff || files.length >= 0xffff) throw new RangeError('文件超出 ZIP32 限制');
  const body: BlobPart[] = [], directory: BlobPart[] = [];
  const now = new Date();
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >>> 1);
  let offset = 0, directorySize = 0, processed = 0, lastPaint = Date.now();
  progress(0);
  for (const file of files) {
    const name = encoder.encode(file.name);
    if (name.length > 0xffff) throw new RangeError('文件名过长');
    const { blob } = file;
    let crc = 0xffffffff;
    for (let start = 0; start < blob.size; start += windowBytes) {
      signal.throwIfAborted();
      const view = new DataView(await blob.slice(start, start + windowBytes).arrayBuffer());
      signal.throwIfAborted();
      crc = updateCrc(crc, view);
      processed += view.byteLength;
      if (Date.now() - lastPaint >= 16 || start === 0) {
        progress(processed * 100 / total);
        signal.throwIfAborted();
        if (Date.now() - lastPaint >= 16 && processed < total) {
          await new Promise(resolve => setTimeout(resolve, 0));
          lastPaint = Date.now();
        }
      }
    }
    const local = header(30, 0x04034b50);
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // UTF-8, store without deflate
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc ^ 0xffffffff, true);
    local.setUint32(18, blob.size, true);
    local.setUint32(22, blob.size, true);
    local.setUint16(26, name.length, true);
    const central = header(46, 0x02014b50);
    central.setUint16(4, 20, true);
    new Uint8Array(central.buffer, 6, 26).set(new Uint8Array(local.buffer, 4));
    central.setUint32(42, offset, true);
    body.push(local.buffer, name, blob);
    directory.push(central.buffer, name);
    offset += 30 + name.length + blob.size;
    directorySize += 46 + name.length;
    if (offset + directorySize >= 0xffffffff) throw new RangeError('文件超出 ZIP32 限制');
  }
  const end = header(22, 0x06054b50);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  progress(100);
  signal.throwIfAborted();
  return new Blob([...body, ...directory, end.buffer], { type: 'application/zip' });
}
