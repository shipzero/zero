import nodeFs from 'node:fs'
import path from 'node:path'

// Everything zero writes holds secrets (state with env vars and registry passwords, TLS keys, compose .env
// files), so files are owner-only and directories are not listable by other local users.
const PRIVATE_FILE_MODE = 0o600
const PRIVATE_DIR_MODE = 0o700

export function ensureDir(dirPath: string): void {
  nodeFs.mkdirSync(dirPath, { recursive: true })
}

export function ensureParentDir(filePath: string): void {
  ensureDir(path.dirname(filePath))
}

/** Creates a directory (if missing) and restricts it to the owner. */
export function ensurePrivateDir(dirPath: string): void {
  nodeFs.mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE })
  restrictPermissions(dirPath, PRIVATE_DIR_MODE)
}

export function writePrivateFile(filePath: string, data: string | Buffer): void {
  nodeFs.writeFileSync(filePath, data, { mode: PRIVATE_FILE_MODE })
  // `mode` only applies when the file is created; tighten files written by older versions too.
  restrictPermissions(filePath, PRIVATE_FILE_MODE)
}

export function writeFileAtomic(filePath: string, data: string | Buffer): void {
  const tmpPath = `${filePath}.tmp`
  writePrivateFile(tmpPath, data)
  nodeFs.renameSync(tmpPath, filePath)
}

/** Best-effort chmod: some volume drivers do not support it, which must not stop zero from starting. */
export function restrictPermissions(targetPath: string, mode: number = PRIVATE_FILE_MODE): void {
  try {
    nodeFs.chmodSync(targetPath, mode)
  } catch {
    /* not supported on this filesystem */
  }
}

/** Tightens files written by versions that used the default (world-readable) mode. */
export function restrictExistingFiles(dirPath: string, matches: (fileName: string) => boolean): void {
  let entries: string[]
  try {
    entries = nodeFs.readdirSync(dirPath)
  } catch {
    return
  }
  for (const entry of entries) {
    if (matches(entry)) restrictPermissions(path.join(dirPath, entry))
  }
}
