/**
 * Story Version History
 * Records each generate/update event to .forgekit/story-history.json.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { FORGEKIT_DIR, STORY_HISTORY_FILENAME } from './constants.js'
import { replaceProjectFile, resolveProjectPath } from './project-files.js'

const MAX_VERSIONS_PER_STORY = 10

export interface StoryHistoryEntry {
  storyPath: string
  componentPath: string
  version: number
  generatedAt: string
  /** SHA-256 of the written story content */
  storyHash: string
  action: 'created' | 'updated' | 'merged'
}

interface StoryHistory {
  schemaVersion: '1'
  /** Keyed by storyPath; array ordered oldest → newest */
  entries: Record<string, StoryHistoryEntry[]>
}

const HISTORY_PATH = path.join(FORGEKIT_DIR, STORY_HISTORY_FILENAME)

export function loadStoryHistory(rootDir: string): StoryHistory {
  try {
    const filePath = resolveProjectPath(rootDir, HISTORY_PATH)
    const stat = fs.lstatSync(filePath, { throwIfNoEntry: false })
    if (stat?.isFile() && stat.nlink === 1) {
      const history = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as StoryHistory
      if (
        history.schemaVersion === '1' &&
        history.entries &&
        typeof history.entries === 'object' &&
        !Array.isArray(history.entries)
      ) return history
    }
  } catch {
    // Ignore — return clean state
  }
  return { schemaVersion: '1', entries: {} }
}

function saveStoryHistory(rootDir: string, history: StoryHistory): void {
  try {
    replaceProjectFile(rootDir, HISTORY_PATH, JSON.stringify(history, null, 2))
  } catch {
    // Non-fatal: swallow history write errors
  }
}

export function hashContent(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

/**
 * Record a story generation or update event.
 * Automatically increments version and prunes to MAX_VERSIONS_PER_STORY entries.
 */
export function recordStoryVersion(
  rootDir: string,
  entry: Omit<StoryHistoryEntry, 'version'>
): void {
  const history = loadStoryHistory(rootDir)
  const saved = history.entries[entry.storyPath]
  const existing = Array.isArray(saved) ? saved : []

  const last = existing.at(-1)?.version
  const version = Number.isSafeInteger(last) ? (last ?? 0) + 1 : 1

  existing.push({ ...entry, version })

  // Prune oldest if over limit
  if (existing.length > MAX_VERSIONS_PER_STORY) {
    existing.splice(0, existing.length - MAX_VERSIONS_PER_STORY)
  }

  history.entries[entry.storyPath] = existing
  saveStoryHistory(rootDir, history)
}

/**
 * Get version history for a specific story file.
 * Returns empty array if no history exists.
 */
export function getStoryVersions(
  rootDir: string,
  storyPath: string
): StoryHistoryEntry[] {
  const history = loadStoryHistory(rootDir)
  const entries = history.entries[storyPath]
  return Array.isArray(entries) ? entries : []
}
