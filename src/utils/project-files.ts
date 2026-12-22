import fs from 'node:fs'
import path from 'node:path'
import { ErrorCode, FileSystemError } from './errors.js'

export function resolveProjectPath(rootDir: string, filePath: string): string {
  const root = fs.realpathSync(rootDir)
  const target = path.resolve(root, filePath)
  const relative = path.relative(root, target)
  if (
    path.isAbsolute(filePath) ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new FileSystemError('Path is outside the project', ErrorCode.INVALID_PATH, filePath)
  }

  let current = root
  for (const segment of relative ? relative.split(path.sep) : []) {
    current = path.join(current, segment)
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new FileSystemError('Path contains a symbolic link', ErrorCode.INVALID_PATH, filePath)
    }
  }
  return target
}

export function replaceProjectFile(rootDir: string, filePath: string, content: string): void {
  const target = resolveProjectPath(rootDir, filePath)
  const stat = fs.lstatSync(target, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new FileSystemError('Cannot replace a special file or hard link', ErrorCode.INVALID_PATH, filePath)
  }
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const tmpDir = fs.mkdtempSync(path.join(dir, '.storybook-mcp-'))
  const temp = path.join(tmpDir, 'output')
  try {
    fs.writeFileSync(temp, content, { mode: stat ? stat.mode & 0o777 : 0o644 })
    fs.renameSync(temp, target)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

export function createProjectFile(rootDir: string, filePath: string, content: string): boolean {
  const target = resolveProjectPath(rootDir, filePath)
  if (fs.existsSync(target)) return false
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    fs.writeFileSync(target, content, { flag: 'wx' })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
}
