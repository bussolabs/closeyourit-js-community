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
//
// CYJS-105 moves the remaining high advisories of the examples to their first
// fixed release: vite 8.3.7 (svelte, vue, sveltekit, nuxt) or 7.3.8 (nuxt3,
// sveltekit2, angular21); cross-spawn 7.1.1 (nuxt, nuxt3, node-database);
// domutils 4.1.0 (nuxt, nuxt3, angular21), with its own dom-serializer 3,
// domhandler 6, domelementtype 3 and entities 8 nested under it; tar 8.0.2
// (nuxt3); parse5 8.1.1 and zod 4.6.6 (angular21); body-parser 2.4.0
// (node-frameworks, with qs 6.17.1). Nuxt DevTools 3.4.3 drops simple-git.
//
// The Angular 21 example forces tar through `overrides` (CYJS-94): dependency
// scanning flagged 8.0.2 for two high advisories. ReadEntry.arrayBuffer() can
// return the whole zlib output buffer or shared Buffer pool behind a small
// entry, disclosing other process memory (fixed in 8.1.4); a second flaw is
// fixed only in 8.1.5. The example moves to 8.1.5 and the tests below check a
// minimum release for each advisory, not an exact one (CYJS-108).
//
// The Nuxt example gets node-forge through listhen (the development server's
// self-signed certificates), which asks for ^1.4.0: 1.4.1 accepts certificates
// altered through a misplaced "=" in base64 data without invalidating their
// signature, so the lockfile moves to 1.4.6 (CYJS-107). Dependency scanning
// then flagged 1.4.6 for two more high advisories, among them a denial of
// service through many signature checks in certificate chain verification:
// both are fixed in 1.5.0, still inside ^1.4.0, so the lockfile moves to 1.5.0
// without an override (CYJS-109).
//
// The Nuxt example gets ws only through @nuxt/devtools (^8.22.0). Dependency
// scanning flagged 8.23.2 for two advisories, among them a denial of service
// through event loop blocking while parsing WebSocket frames: both are fixed
// in 8.23.4, which is forced with an override (CYJS-110).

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

// True when a plain x.y.z version is the minimum release or a later one.
function atLeast(version: string, minimum: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false
  const have = version.split('.').map(Number)
  const want = minimum.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const a = have[i] ?? 0
    const b = want[i] ?? 0
    if (a !== b) return a > b
  }
  return true
}

describe('node-database example dependency pins', () => {
  it('overrides effect with the fixed release', () => {
    expect(manifest.overrides?.effect).toBe('3.22.1')
  })

  it('locks a single copy of effect, at the fixed release', () => {
    expect(lockedVersions('effect')).toEqual(['3.22.1'])
  })

  it('overrides cross-spawn with the fixed release', () => {
    expect(manifest.overrides?.['cross-spawn']).toBe('7.1.1')
  })

  it('locks a single copy of cross-spawn, at the fixed release', () => {
    expect(lockedVersions('cross-spawn')).toEqual(['7.1.1'])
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

  it('locks a single copy of tar, at 8.1.4 or later (memory disclosure)', () => {
    const versions = lockedVersions('tar', angularLock)
    expect(versions).toHaveLength(1)
    expect(atLeast(versions[0] ?? '', '8.1.4'), versions[0]).toBe(true)
  })

  it('locks a single copy of tar, at 8.1.5 or later (second advisory)', () => {
    const versions = lockedVersions('tar', angularLock)
    expect(versions).toHaveLength(1)
    expect(atLeast(versions[0] ?? '', '8.1.5'), versions[0]).toBe(true)
  })

  it('overrides tar with the locked release', () => {
    expect(angularManifest.overrides?.tar).toEqual(
      lockedVersions('tar', angularLock)[0],
    )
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
  it('keeps every Nuxt ws copy, nested ones included, at 8.23.4 or later', () => {
    const versions = lockedVersions('ws', nuxtLock)
    expect(versions.length).toBeGreaterThan(0)
    for (const version of versions) {
      expect(version).toMatch(/^8\.\d+\.\d+$/)
      expect(atLeast(version, '8.23.4'), version).toBe(true)
    }
  })

  it('overrides ws with the fixed release and locks only that copy', () => {
    expect(nuxtManifest.overrides?.ws).toBe('8.23.4')
    expect(lockedVersions('ws', nuxtLock)).toEqual(['8.23.4'])
  })

  it('overrides tar with the fixed release', () => {
    expect(nuxtManifest.overrides?.tar).toBe('8.0.2')
  })

  it('locks a single copy of tar, at the fixed release', () => {
    expect(lockedVersions('tar', nuxtLock)).toEqual(['8.0.2'])
  })

  it('keeps every Nuxt node-forge copy at 1.5.0 or later', () => {
    const versions = lockedVersions('node-forge', nuxtLock)
    expect(versions.length).toBeGreaterThan(0)
    for (const version of versions) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/)
      const [major = 0, minor = 0] = version.split('.').map(Number)
      const atLeastFixed = major > 1 || (major === 1 && minor >= 5)
      expect(atLeastFixed, version).toBe(true)
    }
  })
})

type ExampleManifest = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  overrides?: Record<string, unknown>
}
type ExampleLock = {
  packages: Record<
    string,
    {
      version?: string
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
  >
}

function readExample(name: string, file: string): unknown {
  const url = new URL(`../examples/${name}/${file}`, import.meta.url)
  return JSON.parse(readFileSync(url, 'utf8'))
}

function example(name: string): { manifest: ExampleManifest; lock: ExampleLock } {
  const manifest = readExample(name, 'package.json') as ExampleManifest
  const lock = readExample(name, 'package-lock.json') as ExampleLock
  return { manifest, lock }
}

// Expected single locked copy of each fixed package, per example (CYJS-105).
const fixedReleases: Record<string, Record<string, string>> = {
  svelte: { vite: '8.3.7' },
  vue: { vite: '8.3.7' },
  sveltekit: {
    vite: '8.3.7',
    '@sveltejs/kit': '3.4.1',
    '@sveltejs/adapter-node': '6.0.6',
  },
  sveltekit2: {
    vite: '7.3.8',
    '@sveltejs/kit': '2.70.4',
    '@sveltejs/adapter-node': '5.5.8',
  },
  nuxt: {
    vite: '8.3.7',
    'cross-spawn': '7.1.1',
    domutils: '4.1.0',
    tar: '8.0.2',
  },
  nuxt3: {
    vite: '7.3.8',
    'cross-spawn': '7.1.1',
    domutils: '4.1.0',
    tar: '8.0.2',
  },
  angular21: {
    vite: '7.3.8',
    'cross-spawn': '7.1.1',
    domutils: '4.1.0',
    // css-select 6, used by beasties 0.4.1, breaks the build on domutils 4.
    beasties: '0.5.4',
    parse5: '8.1.1',
    zod: '4.6.6',
  },
  'node-database': { 'cross-spawn': '7.1.1' },
  'node-frameworks': { 'body-parser': '2.4.0' },
}

describe('example dependencies on fixed releases (CYJS-105)', () => {
  for (const [name, packages] of Object.entries(fixedReleases)) {
    const { manifest, lock: exampleLock } = example(name)
    for (const [pkg, version] of Object.entries(packages)) {
      it(`${name} locks a single copy of ${pkg}, at ${version}`, () => {
        expect(lockedVersions(pkg, exampleLock)).toEqual([version])
      })

      it(`${name} pins ${pkg} to ${version} in its manifest`, () => {
        const direct = manifest.dependencies?.[pkg]
        const forced = manifest.overrides?.[pkg]
        const scoped = manifest.overrides?.[`${pkg}@^7.0.0`]
        expect(direct ?? forced ?? scoped).toBe(version)
      })
    }

    it(`${name} keeps the root lockfile entry in sync with its manifest`, () => {
      const root = exampleLock.packages['']
      expect(root, 'root lockfile entry').toBeDefined()
      // Both sections absent would compare undefined to undefined and pass
      // vacuously: every example declares at least one of them.
      const declared = {
        ...manifest.dependencies,
        ...manifest.devDependencies,
      }
      expect(Object.keys(declared).length).toBeGreaterThan(0)
      expect(root?.dependencies ?? {}).toEqual(manifest.dependencies ?? {})
      expect(root?.devDependencies ?? {}).toEqual(manifest.devDependencies ?? {})
    })
  }

  it.each(['nuxt', 'nuxt3'])('%s excludes simple-git from DevTools', (name) => {
    const { lock } = example(name)
    expect(lockedVersions('@nuxt/devtools', lock)).toHaveLength(1)
    expect(lockedVersions('simple-git', lock)).toEqual([])
    expect(lockedVersions('@simple-git/argv-parser', lock)).toEqual([])
  })
})
