// @vitest-environment node
// Dependency pins of the database example (CYJS-92). The Prisma CLI asks for
// effect 3.20.0, exposed to a ReDoS in Schema.TemplateLiteral
// (GHSA-7589-6fvf-x4pw, fixed in 3.22.1): the example forces the fixed
// version through `overrides`. The same goes for cross-spawn 7.0.6, pulled by
// foreground-child and exposed to argument injection on Windows (fixed in
// 7.1.0, CYJS-96). These tests keep a lockfile regeneration from silently
// bringing a vulnerable copy back.
//
// mysql2 3.24.5, asked for directly and by the Prisma CLI (which wants
// 3.15.3), is exposed to SQL injection under the server's NO_BACKSLASH_ESCAPES
// SQL mode: the example pins and overrides 3.25.0 (CYJS-103).
//
// The Angular 21 example gets cross-spawn through @modelcontextprotocol/sdk
// (a development tool of @angular/cli): 7.1.0 allows command injection on
// Windows when the command is not a plain program name or path, fixed in
// 7.1.1 and forced through `overrides` (CYJS-97).
//
// The Angular 22 example gets vite through @angular/build, which asks for an
// exact release: 8.3.3 lets a network-exposed development server be driven to
// remote code execution, so 8.3.7 is forced through `overrides` (CYJS-101).
// It also gets domutils through beasties: 4.0.2 is flagged by dependency
// scanning for excessive CPU use in removeSubsets() on deeply nested or wide
// documents, so 4.1.0 is forced through `overrides` (CYJS-104).
//
// The Nuxt example gets tar 7.5.22 through @mapbox/node-pre-gyp (via
// @vercel/nft): async extraction can be driven out of memory by an uncapped
// symlink linkpath (GHSA-343g-5v7x-x325), fixed in 8.0.0 and upgraded to 8.0.2 through
// `overrides` (CYJS-98, CYJS-99).

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(
  readFileSync(
    new URL('../examples/node-database/package.json', import.meta.url),
    'utf8',
  ),
) as { overrides?: Record<string, string> }
const lock = JSON.parse(
  readFileSync(
    new URL('../examples/node-database/package-lock.json', import.meta.url),
    'utf8',
  ),
) as { packages: Record<string, { version?: string }> }

const angularManifest = JSON.parse(
  readFileSync(new URL('../examples/angular21/package.json', import.meta.url), 'utf8'),
) as { overrides?: Record<string, unknown> }
const angularLock = JSON.parse(
  readFileSync(
    new URL('../examples/angular21/package-lock.json', import.meta.url),
    'utf8',
  ),
) as { packages: Record<string, { version?: string }> }

const angular22Manifest = JSON.parse(
  readFileSync(new URL('../examples/angular/package.json', import.meta.url), 'utf8'),
) as { overrides?: Record<string, unknown> }
const angular22Lock = JSON.parse(
  readFileSync(
    new URL('../examples/angular/package-lock.json', import.meta.url),
    'utf8',
  ),
) as { packages: Record<string, { version?: string }> }

const nuxtManifest = JSON.parse(
  readFileSync(new URL('../examples/nuxt/package.json', import.meta.url), 'utf8'),
) as { overrides?: Record<string, unknown> }
const nuxtLock = JSON.parse(
  readFileSync(new URL('../examples/nuxt/package-lock.json', import.meta.url), 'utf8'),
) as { packages: Record<string, { version?: string }> }

// Every installed copy of a package in the lockfile, nested ones included.
function lockedVersions(name: string, from = lock): string[] {
  return Object.entries(from.packages)
    .filter(([path]) => path.endsWith(`node_modules/${name}`))
    .map(([, entry]) => entry.version ?? '')
}

describe('node-database example dependency pins', () => {
  it('overrides effect with the fixed release', () => {
    expect(manifest.overrides?.effect).toBe('3.22.1')
  })

  it('locks a single copy of effect, at the fixed release', () => {
    expect(lockedVersions('effect')).toEqual(['3.22.1'])
  })

  it('overrides cross-spawn with the fixed release', () => {
    expect(manifest.overrides?.['cross-spawn']).toBe('7.1.0')
  })

  it('locks a single copy of cross-spawn, at the fixed release', () => {
    expect(lockedVersions('cross-spawn')).toEqual(['7.1.0'])
  })

  it('overrides mysql2 with the fixed release', () => {
    expect(manifest.overrides?.mysql2).toBe('3.25.0')
  })

  it('locks a single copy of mysql2, at the fixed release', () => {
    expect(lockedVersions('mysql2')).toEqual(['3.25.0'])
  })

  it('locks every overridden package at its override', () => {
    for (const [name, version] of Object.entries(manifest.overrides ?? {}))
      expect(lockedVersions(name), name).toEqual([version])
  })
})

describe('angular21 example dependency pins', () => {
  it('overrides cross-spawn with the fixed release', () => {
    expect(angularManifest.overrides?.['cross-spawn']).toBe('7.1.1')
  })

  it('locks a single copy of cross-spawn, at the fixed release', () => {
    expect(lockedVersions('cross-spawn', angularLock)).toEqual(['7.1.1'])
  })
})

describe('angular 22 example dependency pins', () => {
  it('overrides vite with the fixed release', () => {
    expect(angular22Manifest.overrides?.vite).toBe('8.3.7')
  })

  it('locks a single copy of vite, at the fixed release', () => {
    expect(lockedVersions('vite', angular22Lock)).toEqual(['8.3.7'])
  })

  it('overrides domutils with the fixed release', () => {
    expect(angular22Manifest.overrides?.domutils).toBe('4.1.0')
  })

  it('locks a single copy of domutils, at the fixed release', () => {
    expect(lockedVersions('domutils', angular22Lock)).toEqual(['4.1.0'])
  })
})

describe('nuxt example dependency pins', () => {
  it('keeps every Nuxt ws dependency on the patched 8.x line', () => {
    const versions = lockedVersions('ws', nuxtLock)
    expect(versions.length).toBeGreaterThan(0)
    for (const version of versions) {
      expect(version).toMatch(/^8\.\d+\.\d+$/)
      expect(Number(version.split('.')[1])).toBeGreaterThanOrEqual(23)
    }
  })

  it('overrides tar with the fixed release', () => {
    expect(nuxtManifest.overrides?.tar).toBe('8.0.2')
  })

  it('locks a single copy of tar, at the fixed release', () => {
    expect(lockedVersions('tar', nuxtLock)).toEqual(['8.0.2'])
  })
})
