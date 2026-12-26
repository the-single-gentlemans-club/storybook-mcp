/**
 * Preflight Health Check for Storybook 11
 *
 * Checks for missing packages, outdated config patterns, and version mismatches
 * before the MCP server starts.
 */

import fs from 'node:fs'
import path from 'node:path'
import fg from 'fast-glob'
import { DEFAULT_STORYBOOK_VERSION } from './constants.js'
import { isSupportedStorybook } from './storybook-version.js'

export interface PreflightResult {
  passed: boolean
  checks: PreflightCheck[]
  installCommands: string[]
  summary: string
}

export interface PreflightCheck {
  name: string
  status: 'pass' | 'warn' | 'fail'
  message: string
  fix?: string
}

/**
 * Run all preflight checks against the given project root.
 */
export async function runPreflight(rootDir: string): Promise<PreflightResult> {
  const checks: PreflightCheck[] = []
  const installCommands: string[] = []

  // 1. Check required packages
  checkRequiredPackages(rootDir, checks, installCommands)

  // 2. Check storybook version
  checkStorybookVersion(rootDir, checks)

  // 3. Check .storybook/main.ts for outdated patterns
  checkMainConfig(rootDir, checks)

  // 4. Check .storybook/preview.ts for outdated patterns
  checkPreviewConfig(rootDir, checks)

  // 5. Check for duplicate story IDs across the project
  await checkDuplicateStoryIds(rootDir, checks)

  const fails = checks.filter(c => c.status === 'fail')
  const warns = checks.filter(c => c.status === 'warn')
  const passed = fails.length === 0 && warns.length === 0

  const parts: string[] = []
  if (fails.length > 0) parts.push(`${fails.length} error(s)`)
  if (warns.length > 0) parts.push(`${warns.length} warning(s)`)
  const summary = passed
    ? `All ${checks.length} preflight checks passed`
    : `Preflight: ${parts.join(', ')} out of ${checks.length} checks`

  return { passed, checks, installCommands, summary }
}

// ---------------------------------------------------------------------------
// Individual check helpers
// ---------------------------------------------------------------------------

function packageExists(rootDir: string, pkg: string): boolean {
  try {
    const pkgJson = path.join(
      rootDir,
      'node_modules',
      ...pkg.split('/'),
      'package.json'
    )
    return fs.existsSync(pkgJson)
  } catch {
    return false
  }
}

function readPackageVersion(rootDir: string, pkg: string): string | null {
  try {
    const pkgJson = path.join(
      rootDir,
      'node_modules',
      ...pkg.split('/'),
      'package.json'
    )
    const data = JSON.parse(fs.readFileSync(pkgJson, 'utf-8'))
    return data.version ?? null
  } catch {
    return null
  }
}

function readFileIfExists(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8')
  } catch {
    return null
  }
}

function checkRequiredPackages(
  rootDir: string,
  checks: PreflightCheck[],
  installCommands: string[]
) {
  const required = [
    'storybook',
    '@storybook/react',
    '@storybook/addon-docs',
    'react',
    'react-dom'
  ]
  const missing: string[] = []

  const supportedPackage = (pkg: string) =>
    pkg === 'storybook' || pkg.startsWith('@storybook/')
      ? `${pkg}@^${DEFAULT_STORYBOOK_VERSION}`
      : pkg

  for (const pkg of required) {
    const exists = packageExists(rootDir, pkg)
    checks.push({
      name: `package:${pkg}`,
      status: exists ? 'pass' : 'fail',
      message: exists ? `${pkg} is installed` : `${pkg} is not installed`,
      fix: exists ? undefined : `npm install -D ${supportedPackage(pkg)}`
    })
    if (!exists) missing.push(pkg)
  }

  const frameworks = ['@storybook/react-vite', '@storybook/react-webpack5', '@storybook/nextjs']
  const framework = frameworks.find(pkg => packageExists(rootDir, pkg))
  if (framework) {
    checks.push({
      name: 'package:framework',
      status: 'pass',
      message: `Framework package installed: ${framework}`
    })
  } else {
    checks.push({
      name: 'package:framework',
      status: 'fail',
      message:
        `No supported Storybook framework package found (${frameworks.join(', ')})`,
      fix: `npm install -D ${supportedPackage('@storybook/react-vite')}`
    })
    missing.push('@storybook/react-vite')
  }

  if (missing.length > 0) {
    installCommands.push(`npm install -D ${missing.map(supportedPackage).join(' ')}`)
  }
}

function checkStorybookVersion(rootDir: string, checks: PreflightCheck[]) {
  const sbVersion = readPackageVersion(rootDir, 'storybook')
  if (!sbVersion) return // already caught by package check

  if (!isSupportedStorybook(sbVersion)) {
    checks.push({
      name: 'version:storybook',
      status: 'fail',
      message: `Storybook ${sbVersion} detected — ${DEFAULT_STORYBOOK_VERSION} through 11.x is required`,
      fix: 'npx storybook@11 upgrade'
    })
  } else {
    checks.push({
      name: 'version:storybook',
      status: 'pass',
      message: `Storybook ${sbVersion} installed`
    })
  }

  // Check version match between storybook and @storybook/react
  const reactVersion = readPackageVersion(rootDir, '@storybook/react')
  if (reactVersion && sbVersion) {
    const sbMajorMinor = sbVersion.split('.').slice(0, 2).join('.')
    const reactMajorMinor = reactVersion.split('.').slice(0, 2).join('.')
    if (sbMajorMinor !== reactMajorMinor) {
      checks.push({
        name: 'version:mismatch',
        status: 'warn',
        message: `Version mismatch: storybook@${sbVersion} vs @storybook/react@${reactVersion}`,
        fix: 'Ensure storybook and @storybook/react are the same version'
      })
    } else {
      checks.push({
        name: 'version:mismatch',
        status: 'pass',
        message: 'storybook and @storybook/react versions match'
      })
    }
  }
}

function checkMainConfig(rootDir: string, checks: PreflightCheck[]) {
  const mainTs = readFileIfExists(path.join(rootDir, '.storybook', 'main.ts'))
  const mainJs = readFileIfExists(path.join(rootDir, '.storybook', 'main.js'))
  const content = mainTs ?? mainJs

  if (!content) {
    checks.push({
      name: 'config:main',
      status: 'warn',
      message: 'No .storybook/main.ts or main.js found',
      fix: 'Run npx forgekit-storybook-mcp --setup to create config'
    })
    return
  }

  // Check for required addons
  const requiredAddons = ['@storybook/addon-docs']
  for (const addon of requiredAddons) {
    if (!content.includes(addon)) {
      checks.push({
        name: `config:main:addon:${addon}`,
        status: 'warn',
        message: `${addon} should be in the addons array`,
        fix: `Add '${addon}' to addons array in .storybook/main`
      })
    }
  }

  // Check for deprecated/bundled addons that should be removed
  const deprecatedAddons = [
    '@storybook/addon-essentials',
    '@storybook/addon-interactions',
    '@storybook/addon-links'
  ]
  for (const addon of deprecatedAddons) {
    if (content.includes(addon)) {
      checks.push({
        name: `config:main:addon:${addon}`,
        status: 'warn',
        message: `${addon} is bundled into storybook in v10 — can be removed from addons list`,
        fix: `Remove '${addon}' from addons array in .storybook/main`
      })
    }
  }

  // StorybookConfig can be imported from the framework package — that's fine in SB10

  // Check for framework.name
  if (!content.includes('framework')) {
    checks.push({
      name: 'config:main:framework',
      status: 'warn',
      message: 'No framework configuration found in .storybook/main',
      fix: "Add framework: { name: '@storybook/react-vite' } to main config"
    })
  }
}

/**
 * Detect story files that share a component name but live in different
 * directories — this produces duplicate story IDs in Storybook and causes
 * the "Unable to index files" fatal error.
 *
 * Strategy: group all story files by their basename (e.g. "Button"),
 * then flag any group that has more than one file.
 */
async function checkDuplicateStoryIds(
  rootDir: string,
  checks: PreflightCheck[]
): Promise<void> {
  try {
    const storyFiles = await fg(['**/*.stories.{ts,tsx,js,jsx}', '**/*.mdx'], {
      cwd: rootDir,
      ignore: [
        '**/node_modules/**',
        '**/dist/**',
        '**/.next/**',
        '**/build/**'
      ],
      absolute: false
    })

    // Group files by normalised basename (case-insensitive, no extension)
    const byBasename = new Map<string, string[]>()
    for (const file of storyFiles) {
      // Strip .stories.tsx / .stories.ts / .mdx etc.
      const base = path
        .basename(file)
        .replace(/\.stories\.[a-z]+$/i, '')
        .replace(/\.mdx$/i, '')
        .toLowerCase()
      const existing = byBasename.get(base) ?? []
      existing.push(file)
      byBasename.set(base, existing)
    }

    const duplicates: Array<{ name: string; files: string[] }> = []
    for (const [name, files] of byBasename) {
      if (files.length > 1) {
        duplicates.push({ name, files })
      }
    }

    if (duplicates.length === 0) {
      checks.push({
        name: 'stories:duplicates',
        status: 'pass',
        message: 'No duplicate story files detected'
      })
      return
    }

    for (const { name, files } of duplicates) {
      checks.push({
        name: `stories:duplicates:${name}`,
        status: 'warn',
        message: `Story files share the basename "${name}": ${files.join(', ')}`,
        fix: 'Check Storybook’s index for duplicate IDs before changing either file'
      })
    }
  } catch {
    // Non-fatal — skip if glob fails
  }
}

function checkPreviewConfig(rootDir: string, checks: PreflightCheck[]): void {
  const previewTs = readFileIfExists(
    path.join(rootDir, '.storybook', 'preview.ts')
  )
  const previewTsx = readFileIfExists(
    path.join(rootDir, '.storybook', 'preview.tsx')
  )
  const previewJs = readFileIfExists(
    path.join(rootDir, '.storybook', 'preview.js')
  )
  const content = previewTs ?? previewTsx ?? previewJs

  if (!content) return // preview is optional

  // Check for deprecated argTypesRegex
  if (content.includes('argTypesRegex')) {
    checks.push({
      name: 'config:preview:argTypesRegex',
      status: 'warn',
      message:
        'argTypesRegex is deprecated in SB10 — actions are now auto-detected',
      fix: 'Remove the argTypesRegex line from preview config'
    })
  }

  // Check for old @storybook/testing-library import
  if (content.includes('@storybook/testing-library')) {
    checks.push({
      name: 'config:preview:testing-library',
      status: 'warn',
      message:
        "@storybook/testing-library is deprecated — use 'storybook/test' in SB10",
      fix: "Replace imports from '@storybook/testing-library' with 'storybook/test'"
    })
  }

  // Check for old @storybook/jest import
  if (content.includes('@storybook/jest')) {
    checks.push({
      name: 'config:preview:jest',
      status: 'warn',
      message: "@storybook/jest is deprecated — use 'storybook/test' in SB10",
      fix: "Replace imports from '@storybook/jest' with 'storybook/test'"
    })
  }
}
