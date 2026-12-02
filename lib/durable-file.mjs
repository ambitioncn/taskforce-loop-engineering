import { open, rename } from 'node:fs/promises';
import path from 'node:path';

// Crash-safe file replacement. Renaming a temporary file over the target is
// atomic, but without an fsync of the temporary file first a power loss can
// leave the renamed file empty on filesystems that delay data writes (XFS,
// btrfs, ext4 without data=ordered). The directory is fsynced afterwards so
// the rename itself survives; that step is best effort, as some platforms
// and filesystems do not support fsync on a directory.

// Write `data` to a new file and flush it to disk before returning.
export async function writeFileSynced(file, data, { flag = 'w', mode = 0o666 } = {}) {
  const handle = await open(file, flag, mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function syncDirectory(directory) {
  let handle;
  try {
    handle = await open(directory, 'r');
    await handle.sync();
  } catch {
    // Best effort: unsupported on some platforms and filesystems.
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Rename an already-synced temporary file into place and persist the rename.
export async function renameSynced(temporary, file) {
  await rename(temporary, file);
  await syncDirectory(path.dirname(file));
}
