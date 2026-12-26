import { afterEach, beforeEach, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  generateDocsTool,
  generateStoryTool,
  syncAll,
  syncComponentTool,
  updateStoryTool
} from '../tools.js'
import { DEFAULT_CONFIG, type StorybookMCPConfig } from '../types.js'

const componentPath = 'src/Button.tsx'
const storyPath = 'src/Button.stories.tsx'
const component = `export const Button = () => <button>Save</button>\n`
const custom = `import { helper } from './helper'
const label = helper()
export default { title: 'Product/Save' }
export const Custom: Story = { args: { label } }
`
let fixture: string
let config: StorybookMCPConfig

function write(file: string, content: string) {
  const target = path.join(config.rootDir, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

function read(file: string) {
  return fs.readFileSync(path.join(config.rootDir, file), 'utf-8')
}

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'storybook-write-safety-'))
  config = {
    ...DEFAULT_CONFIG,
    rootDir: path.join(fixture, 'project'),
    framework: 'vanilla',
    componentPatterns: ['**/*.tsx'],
    libraries: [{ name: 'ui', path: 'src', storyTitlePrefix: 'UI' }]
  }
  write(componentPath, component)
})

it('allows an explicit update after a create-only sync sees changed source', async () => {
  const initial = `interface ButtonProps { label: 'Save' }\nexport const Button = ({ label }: ButtonProps) => <button>{label}</button>\n`
  write(componentPath, initial)
  await syncComponentTool(config, { componentPath })
  const before = read(storyPath)
  write(componentPath, initial.replace("'Save'", "'Submit'"))
  await syncComponentTool(config, { componentPath })
  expect(read(storyPath)).toBe(before)

  const result = await syncComponentTool(config, { componentPath, updateExisting: true })
  expect(result.result.story.action).toBe('updated')
  expect(read(storyPath)).toContain('Submit')
})

it('does not emit a Canvas for an absent Default in an authored story', async () => {
  write(storyPath, custom)
  const result = await generateDocsTool(config, { componentPath })
  expect(result.written).toBe(true)
  expect(read('src/Button.mdx')).toContain('<Meta of={ButtonStories} />')
  expect(read('src/Button.mdx')).not.toContain('ButtonStories.Default')
})

it('does not attach docs to a story discovered only by its basename', async () => {
  write('stories/Button.stories.tsx', custom)
  const result = await generateDocsTool(config, { componentPath })
  expect(result.docs.content).not.toContain('Button.stories')
})

afterEach(() => {
  fs.rmSync(fixture, { recursive: true, force: true })
})

it('does not delete same-basename authored files during bulk sync', async () => {
  write(storyPath, custom)
  write('stories/Button.stories.tsx', `export default { title: 'Marketing/Signup' }\n`)
  await syncAll(config, { updateExisting: true })
  expect(read(storyPath)).toBe(custom)
  expect(read('stories/Button.stories.tsx')).toBe(`export default { title: 'Marketing/Signup' }\n`)
})

it('refuses to merge changes into an edited generated story, including custom dependencies', async () => {
  await generateStoryTool(config, { componentPath })
  write(storyPath, read(storyPath) + '\n' + custom.replace("export default { title: 'Product/Save' }\n", ''))
  const edited = read(storyPath)

  const result = await updateStoryTool(config, { componentPath })
  expect(result.written).toBe(false)
  expect(read(storyPath)).toBe(edited)
  expect(result.story.content).not.toContain('export const Custom')
})

it('preserves edited stories, tests, and docs in an explicit component sync', async () => {
  write(storyPath, custom)
  write('src/Button.test.tsx', 'authored test')
  write('src/Button.mdx', 'authored docs')

  await syncComponentTool(config, { componentPath, updateExisting: true })
  expect(read(storyPath)).toBe(custom)
  expect(read('src/Button.test.tsx')).toBe('authored test')
  expect(read('src/Button.mdx')).toBe('authored docs')
})

it('does not treat a previous component scan as proof of story ownership', async () => {
  await syncComponentTool(config, { componentPath, generateStories: false })
  write(storyPath, custom)
  await syncComponentTool(config, { componentPath, updateExisting: true })
  expect(read(storyPath)).toBe(custom)
})

it('updates an unchanged generated file when asked and previews without writing metadata', async () => {
  await generateStoryTool(config, { componentPath, includeInteractive: false })
  const storyBefore = read(storyPath)
  const historyBefore = read('.forgekit/story-history.json')
  const preview = await updateStoryTool(config, { componentPath, dryRun: true })
  expect(preview.written).toBe(false)
  expect(preview.story.content).toContain('export const Interactive')
  expect(read(storyPath)).toBe(storyBefore)
  expect(read('.forgekit/story-history.json')).toBe(historyBefore)

  expect((await updateStoryTool(config, { componentPath })).written).toBe(true)
  expect(read(storyPath)).toBe(preview.story.content)
})

it('does not treat a non-boolean overwrite argument as consent', async () => {
  await generateStoryTool(config, { componentPath, includeInteractive: false })
  const before = read(storyPath)
  const args = { componentPath, overwrite: 'false' as unknown as boolean }

  const result = await generateStoryTool(config, args)
  expect(result.written).toBe(false)
  expect(read(storyPath)).toBe(before)
})

it('validates proposed imports relative to the story destination', async () => {
  const nestedComponent = 'src/forms/Button.tsx'
  write(nestedComponent, component)
  write('stories/Button.stories.tsx', custom)
  const result = await updateStoryTool(config, { componentPath: nestedComponent, dryRun: true })

  expect(result.path).toBe('stories/Button.stories.tsx')
  expect(result.validation.warnings).not.toContain(
    "Import '../src/forms/Button' could not be resolved relative to story directory"
  )
})

it('rejects components outside the project and symlinked output destinations', async () => {
  fs.writeFileSync(path.join(fixture, 'Outside.tsx'), component)
  await expect(generateStoryTool(config, { componentPath: '../Outside.tsx' }))
    .rejects.toThrow(/outside the project/)
  expect(fs.existsSync(path.join(fixture, 'Outside.stories.tsx'))).toBe(false)

  fs.symlinkSync(path.join(fixture, 'Outside.tsx'), path.join(config.rootDir, storyPath))
  await expect(updateStoryTool(config, { componentPath })).rejects.toThrow(/symbolic link/)
  expect(fs.readFileSync(path.join(fixture, 'Outside.tsx'), 'utf-8')).toBe(component)
})

it('refuses a documentation file as an input instead of overwriting that file', async () => {
  const docs = 'src/Button.mdx'
  write(docs, '# Authored documentation')
  const args = { componentPath: docs, overwrite: true }
  await expect(generateDocsTool(config, args)).rejects.toThrow(/component source/)
  expect(read(docs)).toBe('# Authored documentation')
})
