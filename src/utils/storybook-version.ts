import { DEFAULT_STORYBOOK_VERSION, STORYBOOK_VERSION } from './constants.js'

export function isSupportedStorybook(version: string): boolean {
  if (!/^\d+\.\d+\.\d+(?:\+[\w.-]+)?$/.test(version)) return false
  const [major, minor, patch] = version.split('+')[0].split('.').map(Number)
  const [, minMinor, minPatch] = DEFAULT_STORYBOOK_VERSION.split('.').map(Number)
  return major === STORYBOOK_VERSION &&
    (minor > minMinor || (minor === minMinor && patch >= minPatch))
}
