#!/usr/bin/env node
/**
 * Exercise the built CLI through real MCP stdio and verify file write boundaries.
 *
 * Prerequisites: `npm run build` (dist/cli.js must exist).
 */
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.join(__dirname, '..')
const cliJs = path.join(rootDir, 'dist', 'cli.js')
const templateDir = path.join(rootDir, 'scripts', 'fixtures', 'smoke-project')

if (!fs.existsSync(cliJs)) {
  console.error(`[smoke] Missing ${cliJs} — run: npm run build`)
  process.exit(1)
}

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'storybook-mcp-smoke-'))
fs.cpSync(templateDir, fixtureDir, { recursive: true })

function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map(relative => {
    const file = path.join(dir, relative)
    return [relative, fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null]
  })
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [cliJs],
  cwd: fixtureDir,
  stderr: 'inherit'
})

const client = new Client(
  { name: 'storybook-mcp-smoke', version: '0.0.0' },
  { capabilities: {} }
)

try {
  const before = snapshot(fixtureDir)
  for (const mode of ['--init-only', '--setup']) {
    const preview = spawnSync(process.execPath, [cliJs, '--dry-run', mode], {
      cwd: fixtureDir,
      encoding: 'utf8',
      timeout: 10000
    })
    assert.equal(preview.status, 0, preview.stderr)
    assert.deepEqual(snapshot(fixtureDir), before, `${mode} dry-run mutated the project`)
  }

  const cleanup = spawnSync(process.execPath, [cliJs, '--cleanup-only'], {
    cwd: fixtureDir,
    encoding: 'utf8',
    timeout: 10000
  })
  assert.equal(cleanup.status, 1, cleanup.stderr)
  assert.match(cleanup.stderr, /--cleanup-only was removed/)
  assert.deepEqual(snapshot(fixtureDir), before, 'removed cleanup command mutated the project')

  await client.connect(transport)

  const { tools } = await client.listTools()
  if (!tools?.length) {
    throw new Error('listTools returned no tools')
  }

  const names = new Set(tools.map(t => t.name))
  for (const req of ['list_components', 'check_health', 'generate_story']) {
    if (!names.has(req)) {
      throw new Error(`Missing tool: ${req}`)
    }
  }

  const health = await client.callTool({
    name: 'check_health',
    arguments: {}
  })
  const healthText = health.content?.find(c => c.type === 'text')?.text
  if (!healthText) {
    throw new Error('check_health: no text content')
  }
  JSON.parse(healthText)

  const listed = await client.callTool({
    name: 'list_components',
    arguments: {}
  })
  const listText = listed.content?.find(c => c.type === 'text')?.text
  if (!listText) {
    throw new Error('list_components: no text content')
  }
  const listParsed = JSON.parse(listText)
  if (typeof listParsed.total !== 'number') {
    throw new Error('list_components: expected numeric total')
  }

  console.error(
    `[smoke] ok — ${tools.length} tools; check_health + list_components JSON round-trip`
  )
  assert.deepEqual(snapshot(fixtureDir), before, 'startup or read-only tools mutated the project')
  await client.close()

  await verifyWatch(fixtureDir)
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err)
  console.error(`[smoke] FAILED: ${msg}`)
  process.exitCode = 1
} finally {
  try {
    await client.close()
  } catch {
    // ignore shutdown errors
  }
  fs.rmSync(fixtureDir, { recursive: true, force: true })
}

async function verifyWatch(dir) {
  const src = path.join(dir, 'src')
  fs.mkdirSync(src, { recursive: true })
  fs.writeFileSync(path.join(dir, 'storybook-mcp.config.json'), JSON.stringify({
    framework: 'vanilla',
    libraries: [{ name: 'smoke', path: 'src', storyTitlePrefix: 'Smoke' }],
    componentPatterns: ['**/*.tsx']
  }))
  const child = spawn(process.execPath, [cliJs, '--watch', '--no-tests', '--no-docs', '--no-preflight'], {
    cwd: dir,
    stdio: ['pipe', 'pipe', 'inherit']
  })
  const closed = once(child, 'close')
  let received = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { received += chunk })
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'watch-smoke', version: '1' } }
  }) + '\n')

  function source(size) {
    return `interface WidgetProps {\n  size: '${size}' | 'large'\n}\n` +
      'export function Widget(props: WidgetProps) { return <button>{props.size}</button> }\n'
  }
  try {
    await waitFor(() => received.includes('"serverInfo"'), 'MCP initialize response')
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
    const component = path.join(src, 'Widget.tsx')
    const story = path.join(src, 'Widget.stories.tsx')
    fs.writeFileSync(component, source('small'))
    await waitFor(() => fs.existsSync(story) && fs.readFileSync(story, 'utf8').includes('"small"'), 'story for new component')
    fs.writeFileSync(component, source('medium'))
    await waitFor(() => fs.readFileSync(story, 'utf8').includes('"medium"'), 'updated story after edit')

    child.stdin.end()
    const signal = AbortSignal.timeout(3000)
    const [code] = await Promise.race([
      closed,
      once(signal, 'abort').then(() => { throw new Error('watch server stayed alive after stdin closed') })
    ])
    assert.equal(code, 0)
    console.error('[smoke] ok — opt-in watcher generated and updated a story after MCP initialization and exited on EOF')
  } finally {
    if (child.exitCode === null) child.kill()
    await closed
  }
}

async function waitFor(predicate, description) {
  const end = Date.now() + 5000
  while (Date.now() < end) {
    if (predicate()) return
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${description}`)
}
