import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { realTempDir } from './helpers';

/*
 * Disk images, which a command could put over a folder that is closed to it. What is mounted in a folder has to go
 * before the folder can be removed, also when a test fails (unmountAll).
 */

/** Each start has an end: a program that waits for a disk can wait for good. */
const LIMIT = { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' } as const;

const hdiutil = (...args: string[]) => execFileSync('/usr/bin/hdiutil', args, { ...LIMIT, stdio: 'pipe' });

/**
 * A disk image with what is in the folder `files`. The test's end detaches it. `makehybrid` writes a file and no more,
 * while `create` attaches a disk to format it, and hung there on a busy Mac.
 */
export function diskImage(name: string, files = realTempDir('empty')): string {
  const image = join(realTempDir('image'), 'disk.dmg');
  hdiutil('makehybrid', '-quiet', '-hfs', '-hfs-volume-name', name, '-o', image, files);
  onTestFinished(() => {
    const about = hdiutil('info').split('image-path');
    const disk = about.find((text) => text.includes(image))?.match(/^\/dev\/disk\d+/m)?.[0];
    if (disk) hdiutil('detach', '-force', disk);
  });
  return image;
}

/**
 * A raw FAT image file (no device, unlike makehybrid), to attach as a device and mount with FSKit. `newfs_msdos`
 * formats a plain file, where `hdiutil create` attaches a disk and hung on a busy Mac.
 */
export function fatImageFile(name: string): string {
  const image = join(realTempDir('fat'), 'disk.img');
  writeFileSync(image, Buffer.alloc(40 * 1024 * 1024));
  execFileSync(
    '/sbin/newfs_msdos',
    ['-F', '16', '-S', '512', '-s', '81920', '-h', '16', '-u', '63', '-c', '4', '-o', '0', '-v', name, image],
    LIMIT,
  );
  return image;
}

/** Attaches an image as a device without mounting it, for a probe that mounts it itself. Detached at the test's end. */
export function attachDevice(image: string): string {
  const out = hdiutil('attach', '-nomount', '-imagekey', 'diskimage-class=CRawDiskImage', image);
  const dev = /^\/dev\/disk\d+/m.exec(out)?.[0];
  if (!dev) throw new Error(`no device from hdiutil attach: ${out}`);
  onTestFinished(() => void spawnSync('/usr/bin/hdiutil', ['detach', '-force', dev], LIMIT));
  return dev;
}

/** Attaches a diskImage without mounting it, and gives the device of the volume in it. */
export function attachVolume(image: string): string {
  const out = hdiutil('attach', '-nomount', image);
  const volume = /^(\/dev\/disk\d+s\d+)\s+Apple_HFS/m.exec(out)?.[1];
  if (!volume) throw new Error(`no volume from hdiutil attach: ${out}`);
  return volume;
}

/** Mounts the image on a folder, as its owner can. */
export const mountOn = (folder: string, image: string) =>
  void hdiutil('attach', '-nobrowse', '-quiet', '-mountpoint', folder, image);

/** The folders at this real path, or in it, that something is mounted on. */
export const mountsIn = (folder: string): string[] =>
  execFileSync('/sbin/mount', LIMIT)
    .split('\n')
    .flatMap((line) => / on (.*) \([^)]*\)$/.exec(line)?.[1] ?? [])
    .filter((at) => at === folder || at.startsWith(`${folder}/`));

/** Takes away all that is mounted there. */
export function unmountAll(folder: string): void {
  for (const at of mountsIn(folder).reverse()) spawnSync('/sbin/umount', ['-f', at], LIMIT);
}
