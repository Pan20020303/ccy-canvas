import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import { packMediaZip } from './media-zip';

const windowBytes = 256 * 1024;

describe('media ZIP CRC-32', () => {
  it('writes the ZIP reference checksum in the local and central headers', async () => {
    const entry = { name: 'sample', blob: new Blob(['123456789']) };
    const zip = await packMediaZip([entry], new AbortController().signal, () => {});
    const view = new DataView(await zip.arrayBuffer());
    const directory = view.getUint32(view.byteLength - 6, true);
    expect(view.getUint32(14, true)).toBe(0xcbf43926);
    expect(view.getUint32(directory + 16, true)).toBe(0xcbf43926);
  });

  it('verifies empty files, all eight tail lengths and multi-window CRCs independently', async () => {
    const lengths = [0, 1, 7, 8, 9, windowBytes - 1, windowBytes, 2 * windowBytes + 3];
    for (let tail = 0; tail < 8; tail++) lengths.push(windowBytes + 16 + tail);
    const data = Uint8Array.from({ length: 2 * windowBytes + 3 }, (_, i) => (i * 97) ^ (i >>> 14));
    const entries = lengths.map(n => ({ name: `素材-${n}.mp4`, blob: new Blob([data.subarray(0, n)]) }));
    const zip = await packMediaZip(entries, new AbortController().signal, () => {});
    const unpacked = await JSZip.loadAsync(await zip.arrayBuffer(), { checkCRC32: true });
    expect(Object.keys(unpacked.files)).toEqual(entries.map(entry => entry.name));
    for (const { name, blob } of entries) {
      const bytes = await unpacked.file(name)!.async('uint8array');
      expect(bytes.length).toBe(blob.size);
      expect(bytes.every((value, index) => value === data[index])).toBe(true);
    }
  });

  it('yields after a frame and honors cancellation before reading another window', async () => {
    const abort = new AbortController();
    const blob = new Blob([new Uint8Array(2 * windowBytes + 1)]);
    const slice = vi.spyOn(blob, 'slice');
    const now = vi.spyOn(Date, 'now').mockReturnValue(20).mockReturnValueOnce(0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const zip = packMediaZip([{ name: 'video', blob }], abort.signal, percent => {
        if (percent > 0 && !timer) timer = setTimeout(() => abort.abort(), 0);
      });
      await expect(zip).rejects.toMatchObject({ name: 'AbortError' });
      expect(slice).toHaveBeenCalledExactlyOnceWith(0, windowBytes);
    } finally {
      clearTimeout(timer);
      now.mockRestore();
      slice.mockRestore();
    }
  });
});
