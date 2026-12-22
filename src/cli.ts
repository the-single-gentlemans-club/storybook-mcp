#!/usr/bin/env node
/**
 * Storybook MCP CLI
 *
 * Run the MCP server with configuration from:
 * 1. storybook-mcp.config.json in current directory
 * 2. package.json "storybook-mcp" field
 * 3. Command line arguments
 *
 * Writes only when invoked with an explicit generation or setup option.
 */

import fs from 'node:fs'
import path from 'node:path'
import { runServer } from './index.js'
import type { StorybookMCPConfig } from './types.js'
import { DEFAULT_CONFIG } from './types.js'
import {
  initializeComponents,
  startFileWatcher
} from './utils/initializer.js'
import { runSetup } from './utils/setup.js'
import { runPreflight } from './utils/preflight.js'
import { createProjectFile } from './utils/project-files.js'

/**
 * Load environment variables from .env and .env.local files in the project directory.
 * Values from .env.local override .env, but neither overrides existing process.env values.
 */
function loadEnvFiles(cwd: string): void {
  const envFiles = ['.env', '.env.local'] // .env.local wins over .env
  const fromFiles: Record<string, string> = {}

  for (const file of envFiles) {
    const filePath = path.join(cwd, file)
    if (!fs.existsSync(filePath)) continue
    try {
      const content = fs.readFileSync(filePath, 'utf-8')
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim()
        // Skip blanks and comments
        if (!trimmed || trimmed.startsWith('#')) continue
        const eqIdx = trimmed.indexOf('=')
        if (eqIdx === -1) continue
        const key = trimmed.slice(0, eqIdx).trim()
        let value = trimmed.slice(eqIdx + 1).trim()
        // Strip surrounding quotes
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1)
        }
        fromFiles[key] = value // later file (.env.local) overrides earlier (.env)
      }
    } catch {
      // Ignore unreadable files
    }
  }

  // Apply collected values — never override existing process.env (system / MCP config env takes priority)
  let loaded = 0
  for (const [key, value] of Object.entries(fromFiles)) {
    if (!(key in process.env)) {
      process.env[key] = value
      loaded++
    }
  }

  if (loaded > 0) {
    console.error(
      `[storybook-mcp] Loaded ${loaded} env var(s) from .env/.env.local`
    )
  }
}

/**
 * Serialize config to storybook-mcp.config.json.
 * Only writes user-facing fields — never rootDir (always CWD at runtime).
 */
function writeConfigFile(config: StorybookMCPConfig): boolean {
  // Build the persisted object — only the fields a user would want to edit
  const persisted: Record<string, unknown> = {
    framework: config.framework,
    libraries: config.libraries,
    storyFilePattern: config.storyFilePattern,
    componentPatterns: config.componentPatterns,
    excludePatterns: config.excludePatterns
  }

  // Only persist isNextjs when true so non-Next.js configs stay clean
  if (config.isNextjs) persisted.isNextjs = true

  // Carry over optional fields only when explicitly set
  if (config.storybookVersion)
    persisted.storybookVersion = config.storybookVersion
  if (config.templatesDir) persisted.templatesDir = config.templatesDir

  try {
    return createProjectFile(
      config.rootDir,
      'storybook-mcp.config.json',
      JSON.stringify(persisted, null, 2) + '\n'
    )
  } catch (err) {
    console.error(
      `[storybook-mcp] Warning: could not write config file: ${err}`
    )
    return false
  }
}

// Parse CLI arguments
function parseArgs(): {
  noPreflight: boolean
  dryRun: boolean
  initOnly: boolean
  noStories: boolean
  noTests: boolean
  noDocs: boolean
  noUpdate: boolean
  help: boolean
  setup: boolean
  force: boolean
  watch: boolean
  cleanupOnly: boolean
  libName?: string
} {
  const args = process.argv.slice(2)

  // Parse --lib=<name> argument
  let libName: string | undefined
  const libArg = args.find(arg => arg.startsWith('--lib='))
  if (libArg) {
    libName = libArg.split('=')[1]
  }

  return {
    noPreflight: args.includes('--no-preflight'),
    dryRun: args.includes('--dry-run'),
    initOnly: args.includes('--init-only'),
    noStories: args.includes('--no-stories'),
    noTests: args.includes('--no-tests'),
    noDocs: args.includes('--no-docs'),
    noUpdate: args.includes('--no-update'),
    help: args.includes('--help') || args.includes('-h'),
    setup: args.includes('--setup'),
    force: args.includes('--force'),
    watch: args.includes('--watch'),
    cleanupOnly: args.includes('--cleanup-only'),
    libName
  }
}

function showHelp(): void {
  console.log(`
forgekit-storybook-mcp - Auto-generate Storybook stories, tests, and docs

USAGE:
  npx forgekit-storybook-mcp [options]

SETUP (run first for new projects):
  --setup         Create .storybook/ config and add npm scripts
                  Auto-detects: Nx monorepo vs standard, UI framework
  --setup --dry-run   Preview what would be created
  --setup --force     Overwrite existing .storybook files
  --setup --lib=name  Specify Nx library name (for monorepos)

OPTIONS:
  --init-only     Generate files and exit (no MCP server)
  --dry-run       Show what would be created without writing files
  --no-preflight  Skip Storybook/npm dependency checks (automation / smoke tests)
  --no-stories    Don't generate story files
  --no-tests      Don't generate test files  
  --no-docs       Don't generate MDX docs
  --no-update     Create missing files only during sync or watch
  --watch         Opt in to generating files when component sources change
  -h, --help      Show this help message

CONFIGURATION:
  Create storybook-mcp.config.json or add "storybook-mcp" to package.json:
  
  {
    "framework": "chakra|shadcn|tamagui|gluestack|vanilla",
    "libraries": [
      { "name": "ui", "path": "libs/ui/src" }
    ]
  }

  Environment variables from .env / .env.local in the project root are loaded
  automatically (.env.local wins over .env; neither overrides existing process.env).

MORE INFO:
  https://npmjs.com/package/forgekit-storybook-mcp
`)
}

async function main() {
  const cwd = process.cwd()
  const args = parseArgs()

  // Load .env / .env.local from project root before config
  loadEnvFiles(cwd)

  if (args.help) {
    showHelp()
    process.exit(0)
  }

  if (args.cleanupOnly) {
    console.error('[storybook-mcp] --cleanup-only was removed. Remove any prestorybook script that invokes it and resolve duplicate story IDs by hand.')
    process.exit(1)
  }

  // Handle --setup command
  if (args.setup) {
    await runSetup(cwd, {
      dryRun: args.dryRun,
      force: args.force,
      libName: args.libName
    })

    // After setup, generate storybook-mcp.config.json with detected values
    if (!args.dryRun) {
      const detectedConfig = await autoDetectConfig(cwd)
      if (writeConfigFile(detectedConfig)) {
        console.error(
          `[storybook-mcp] Created storybook-mcp.config.json — review and commit this file`
        )
      }
    }

    process.exit(0)
  }

  // Check if .storybook exists - check root AND Nx lib-level locations
  const storybookDir = path.join(cwd, '.storybook')
  let hasStorybookConfig = fs.existsSync(storybookDir)

  // For Nx monorepos, also check lib-level .storybook directories
  if (!hasStorybookConfig && fs.existsSync(path.join(cwd, 'nx.json'))) {
    for (const base of ['libs', 'packages']) {
      const baseDir = path.join(cwd, base)
      if (!fs.existsSync(baseDir)) continue
      const entries = fs.readdirSync(baseDir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isDirectory()) {
          // Check direct: libs/<name>/.storybook
          if (fs.existsSync(path.join(baseDir, entry.name, '.storybook'))) {
            hasStorybookConfig = true
            break
          }
          // Check nested: libs/<name>/<sub>/.storybook
          const subEntries = fs.readdirSync(path.join(baseDir, entry.name), {
            withFileTypes: true
          })
          for (const sub of subEntries) {
            if (
              sub.isDirectory() &&
              fs.existsSync(
                path.join(baseDir, entry.name, sub.name, '.storybook')
              )
            ) {
              hasStorybookConfig = true
              break
            }
          }
        }
        if (hasStorybookConfig) break
      }
      if (hasStorybookConfig) break
    }
  }

  if (!hasStorybookConfig) {
    console.error(`
⚠️  No .storybook configuration found.

Run setup first to create Storybook config and scripts:

  npx forgekit-storybook-mcp --setup

This will:
  • Create .storybook/main.ts and preview.tsx
  • Add storybook scripts to package.json
  • Detect your framework (Chakra, shadcn, etc.)

For Nx monorepos, configure Storybook 11 for the target library first.

Use --setup --dry-run to preview without writing files.
`)
    process.exit(1)
  }

  let config: StorybookMCPConfig

  // Try to load config from file
  const configPath = path.join(cwd, 'storybook-mcp.config.json')
  const packagePath = path.join(cwd, 'package.json')

  if (fs.existsSync(configPath)) {
    // Load from config file
    const configFile = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
    config = {
      ...DEFAULT_CONFIG,
      ...configFile,
      rootDir: cwd
    } as StorybookMCPConfig
    console.error(`[storybook-mcp] Loaded config from ${configPath}`)
  } else if (fs.existsSync(packagePath)) {
    // Try to load from package.json
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf-8'))
    if (pkg['storybook-mcp']) {
      config = {
        ...DEFAULT_CONFIG,
        ...pkg['storybook-mcp'],
        rootDir: cwd
      } as StorybookMCPConfig
      console.error(`[storybook-mcp] Loaded config from package.json`)
    } else {
      config = await autoDetectConfig(cwd)
    }
  } else {
    config = await autoDetectConfig(cwd)
  }

  // Validate config
  if (!config.libraries || config.libraries.length === 0) {
    console.error(
      '[storybook-mcp] Warning: No libraries configured. Using auto-detection.'
    )
    config = await autoDetectConfig(cwd)
  }

  console.error(`[storybook-mcp] Framework: ${config.framework}`)
  console.error(
    `[storybook-mcp] Libraries: ${config.libraries.map(l => l.name).join(', ')}`
  )

  // Run preflight checks (optional — skipped for smoke/automation fixtures)
  if (!args.noPreflight) {
    const preflight = await runPreflight(cwd)
    if (!preflight.passed) {
      console.error('\n⚠️  Preflight checks found issues:\n')
      for (const check of preflight.checks.filter(c => c.status !== 'pass')) {
        const icon = check.status === 'fail' ? '❌' : '⚠️'
        console.error(`  ${icon} ${check.message}`)
        if (check.fix) console.error(`     → ${check.fix}`)
      }
      if (preflight.installCommands.length > 0) {
        console.error('\n  Fix with:\n')
        for (const cmd of preflight.installCommands) {
          console.error(`    ${cmd}`)
        }
      }
      console.error('')
    }
  }

  if (args.initOnly || args.dryRun) {
    console.error(`[storybook-mcp] Running component sync...`)

    const initResult = await initializeComponents(config, {
      generateStories: !args.noStories,
      generateTests: !args.noTests,
      generateDocs: !args.noDocs,
      library: args.libName,
      updateExisting: !args.noUpdate,
      dryRun: args.dryRun
    })

    if (args.dryRun) {
      console.error(`[storybook-mcp] Dry run complete. Would have:`)
      console.error(
        `  Created: ${initResult.created.stories} stories, ${initResult.created.tests} tests, ${initResult.created.docs} docs`
      )
      console.error(
        `  Updated: ${initResult.updated.stories} stories, ${initResult.updated.tests} tests, ${initResult.updated.docs} docs`
      )
    }

    return
  }

  const stopWatcher = args.watch
    ? startFileWatcher(config, {
        generateStories: !args.noStories,
        generateTests: !args.noTests,
        generateDocs: !args.noDocs,
        updateExisting: !args.noUpdate
      })
    : undefined

  console.error(`[storybook-mcp] Starting MCP server...`)
  try {
    await runServer(config, stopWatcher)
  } catch (error) {
    stopWatcher?.()
    throw error
  }
}

/**
 * Auto-detect configuration based on project structure
 */
async function autoDetectConfig(rootDir: string): Promise<StorybookMCPConfig> {
  const libraries: StorybookMCPConfig['libraries'] = []
  let framework: StorybookMCPConfig['framework'] = 'vanilla'

  const isNx = fs.existsSync(path.join(rootDir, 'nx.json'))

  if (isNx) {
    // Nx monorepo: discover all libs with src/ directories (up to 2 levels deep)
    for (const base of ['libs', 'packages']) {
      const baseDir = path.join(rootDir, base)
      if (!fs.existsSync(baseDir)) continue

      const walkLibs = (dir: string, depth: number) => {
        if (depth > 2) return
        const entries = fs.readdirSync(dir, { withFileTypes: true })
        for (const entry of entries) {
          if (
            !entry.isDirectory() ||
            entry.name.startsWith('.') ||
            entry.name === 'node_modules'
          )
            continue
          const entryPath = path.join(dir, entry.name)
          const srcPath = path.join(entryPath, 'src')
          const hasProjectJson = fs.existsSync(
            path.join(entryPath, 'project.json')
          )

          if (fs.existsSync(srcPath) && hasProjectJson) {
            const relPath = path.relative(rootDir, entryPath)
            const libRelPath = path.relative(rootDir, entryPath)
            // Build a readable name from the path: libs/shared/ui → shared-ui
            const nameParts = path
              .relative(path.join(rootDir, base), entryPath)
              .split(path.sep)
            const libName = nameParts.join('-')
            const prefix = nameParts
              .map(p => p.charAt(0).toUpperCase() + p.slice(1))
              .join(' / ')

            libraries.push({
              name: libName,
              path: relPath,
              storyTitlePrefix: prefix
            })
          } else if (!hasProjectJson) {
            // Could be a grouping folder (e.g., libs/shared/) — recurse
            walkLibs(entryPath, depth + 1)
          }
        }
      }

      walkLibs(baseDir, 0)
    }
  } else {
    // Standard project: check common paths
    // Note: componentPatterns include **/src/**/*.tsx, so lib paths should be
    // the project/package root (not src/ subdirs) to avoid double-pathing
    const possiblePaths = [
      {
        check: 'src/components',
        path: '.',
        name: 'components',
        prefix: 'Components'
      },
      { check: 'src/lib', path: '.', name: 'lib', prefix: 'Lib' },
      {
        check: 'packages/ui/src',
        path: 'packages/ui',
        name: 'ui',
        prefix: 'UI'
      },
      {
        check: 'apps/web/src/components',
        path: 'apps/web',
        name: 'web',
        prefix: 'Web / Components'
      }
    ]

    for (const { check, path: libPath, name, prefix } of possiblePaths) {
      const fullPath = path.join(rootDir, check)
      if (fs.existsSync(fullPath)) {
        libraries.push({
          name,
          path: libPath,
          storyTitlePrefix: prefix
        })
      }
    }
  }

  // If no libraries found, use src as fallback
  if (libraries.length === 0) {
    const srcPath = path.join(rootDir, 'src')
    if (fs.existsSync(srcPath)) {
      libraries.push({
        name: 'src',
        path: 'src',
        storyTitlePrefix: 'Components'
      })
    }
  }

  // Detect framework from dependencies + project signals.
  // Centralised in setup.ts so cli/setup share one source of truth.
  const { detectFramework, detectNextjs } = await import('./utils/setup.js')
  const detected = detectFramework(rootDir)
  const isNextjs = detectNextjs(rootDir)

  // Map setup.ts FrameworkType to StorybookMCPConfig framework union.
  // (setup.ts FrameworkType doesn't include 'react-native' / 'custom'.)
  if (detected !== 'vanilla') {
    framework = detected
  } else if (isNextjs) {
    // Vanilla Next.js (no UI lib) — represent as 'nextjs' framework.
    framework = 'nextjs'
  }

  console.error(
    `[storybook-mcp] Auto-detected ${libraries.length} libraries, framework: ${framework}${isNextjs ? ' (+ Next.js)' : ''}`
  )

  return {
    ...DEFAULT_CONFIG,
    rootDir,
    libraries,
    framework,
    isNextjs
  } as StorybookMCPConfig
}

// Run
main().catch(error => {
  console.error('[storybook-mcp] Fatal error:', error)
  process.exit(1)
})
