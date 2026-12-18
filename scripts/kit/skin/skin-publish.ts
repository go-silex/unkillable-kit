import { dlopen, FFIType, ptr } from 'bun:ffi'
import { closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

/** Publish a private bundle as a new generation without ever replacing an existing entry. */
export function publishSkinBundle(
  scratch: string,
  root: string,
  destination: string,
  beforePublish: () => void,
): void {
  if (
    !destination ||
    destination === '.' ||
    destination === '..' ||
    basename(destination) !== destination ||
    destination.includes('\0') ||
    destination.includes('/')
  ) {
    throw new Error('Skin generation destination must be one safe basename')
  }
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new Error('Atomic exclusive Skin publication is unsupported on this platform')
  }

  const rootPath = resolve(root)
  const scratchPath = resolve(scratch)
  const bundlePath = join(scratchPath, 'bundle')
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  const handles: number[] = []
  const openDirectory = (path: string) => {
    const fd = openSync(path, flags)
    handles.push(fd)
    const identity = fstatSync(fd, { bigint: true })
    const check = () => {
      const current = lstatSync(path, { bigint: true })
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error(`Skin publication directory moved or changed: ${path}`)
      }
    }
    check()
    return { fd, identity, check }
  }

  try {
    const target = openDirectory(rootPath)
    const staging = openDirectory(scratchPath)
    const bundle = openDirectory(bundlePath)
    if (
      target.identity.dev !== staging.identity.dev ||
      target.identity.dev !== bundle.identity.dev
    ) {
      throw new Error('Skin publication requires staging and destination on the same device')
    }

    const signature = {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
      returns: FFIType.i32,
    } as const
    const sourceName = Buffer.from('bundle\0')
    const targetName = Buffer.from(`${destination}\0`)
    const library =
      process.platform === 'linux'
        ? dlopen('libc.so.6', { renameat2: signature })
        : dlopen('/usr/lib/libSystem.B.dylib', { renameatx_np: signature })
    try {
      beforePublish()
      target.check()
      staging.check()
      bundle.check()
      const result =
        'renameat2' in library.symbols
          ? library.symbols.renameat2(staging.fd, ptr(sourceName), target.fd, ptr(targetName), 1)
          : library.symbols.renameatx_np(staging.fd, ptr(sourceName), target.fd, ptr(targetName), 4)
      if (result !== 0) {
        throw new Error(
          'Atomic exclusive Skin publication failed; destination may already exist or the filesystem may not support it',
        )
      }
    } finally {
      library.close()
    }
  } finally {
    for (const fd of handles.reverse()) closeSync(fd)
  }
}
