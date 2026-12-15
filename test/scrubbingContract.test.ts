// @vitest-environment node
// CYJS-78 — the scrubbing examples shared by the backend and every SDK
// (`contracts/scrubbing/v1`). Each field name and each text is its own test, so a
// rule that drifts from the backend fails on the example it breaks, by name.
//
// Provenance: the original snapshot is a byte-identical copy of `contracts/scrubbing` of
// `closeyourit-dart` (CYDA-35), where the contract was born. Its expected values
// are the output of the backend PII authority (`closeyourit-rails`,
// `app/services/ingest/pii_scrubbing.rb`) at the commit written in `LOCK.json`.
// `SHA256SUMS` fingerprints every file of `v1` and `LOCK.json` fingerprints
// `SHA256SUMS`: a file edited here, or a copy that is not identical, fails below.
// When the backend changes `SENSITIVE_KEY` or `scrub_message`, the contract is
// regenerated at the source with the new commit in `LOCK.json`, and the folder is
// copied here again: the new examples then fail until this SDK follows.

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { FILTERED, isSensitiveKey, scrub, scrubMessage } from '../src/scrubber'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', 'contracts', 'scrubbing')
const CONTRACT = join(ROOT, 'v1')

interface Lock {
  commit: string
  contract: string
  source: string
  sha256sums: string
  recognizable_secrets: {
    repository: string
    commit: string
    manifest: string
    manifest_sha256: string
  }
}

interface Manifest {
  rule: string
  placeholder: string
  keys: string
  messages: string
}

interface KeyCase {
  id: string
  key: string
  sensitive: boolean
}

interface MessageCase {
  id: string
  input: string
  expected: string
}

function json<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

// `[digest, path]` of every line of `SHA256SUMS`, the path relative to `v1`.
function checksums(): Array<[string, string]> {
  const sums = readFileSync(join(CONTRACT, 'SHA256SUMS'), 'utf8')
  const entries: Array<[string, string]> = []
  for (const line of sums.trim().split('\n')) {
    const [digest, path] = line.split('  ./')
    entries.push([digest ?? '', path ?? ''])
  }
  return entries
}

function filesUnder(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...filesUnder(path))
    else files.push(path)
  }
  return files
}

// The recognizable credential corpus has a separate integrity manifest.
const source = json<Lock>(join(ROOT, 'LOCK.json')).recognizable_secrets
const extension = json<{
  source_repository: string
  revision: number
  contract: string
  path: string
  version: number
  sha256: string
  case_count: number
}>(join(CONTRACT, source.manifest))
const casesFile = 'secret_scrubbing_cases.json'
const corpus = json<{
  version: number
  cases: Array<{ name: string; input: string[]; expected: string }>
}>(join(CONTRACT, casesFile))

describe('recognizable secrets contract v1', () => {
  // Integrity and row count are mandatory even when running a single named case.
  beforeAll(() => {
    expect(source.repository).toBe('https://github.com/bussolabs/closeyourit-rails')
    expect(source.commit).toMatch(/^[a-f0-9]{40}$/)
    expect(extension.source_repository).toBe('bussolabs/closeyourit-rails')
    expect(extension.path).toBe(`spec/fixtures/ingest/${casesFile}`)
    expect(extension.contract).toBe('recognizable-secrets')
    expect(extension.version).toBe(1)
    expect(extension.revision).toBe(2)
    expect(corpus.version).toBe(extension.version)
    for (const [file, digest] of [
      [source.manifest, source.manifest_sha256],
      [casesFile, extension.sha256],
    ] as const) {
      expect(
        createHash('sha256')
          .update(readFileSync(join(CONTRACT, file)))
          .digest('hex'),
      ).toBe(digest)
    }
    expect(extension.case_count).toBeGreaterThan(0)
    expect(corpus.cases).toHaveLength(extension.case_count)
    expect(new Set(corpus.cases.map((row) => row.name)).size).toBe(extension.case_count)
  })

  for (const { name, input, expected } of corpus.cases) {
    it(name, () => {
      const result = scrubMessage(input.join(''))
      expect(result).toBe(expected)
      expect(scrubMessage(result)).toBe(expected)
    })
  }
})

const manifest = json<Manifest>(join(CONTRACT, 'manifest.json'))
const keys = json<KeyCase[]>(join(CONTRACT, manifest.keys))
const messages = json<MessageCase[]>(join(CONTRACT, manifest.messages))

// Protections beyond the backend, declared: on these examples the SDK hides MORE
// than `expected`, never less. The value of a sensitive key does not stop at `&`
// (a password can be made of symbols), so the benign `plan=pro` after the token is
// hidden too. When one of them starts matching `expected`, it is removed from here.
const STRICTER_THAN_BACKEND: Record<string, string> = {
  'inline-query-parameter': `GET /pay?token=${FILTERED}`,
}

describe('scrubbing contract v1', () => {
  it('matches the locked snapshot and every checksum', () => {
    const lock = json<Lock>(join(ROOT, 'LOCK.json'))
    expect(lock.contract).toBe('scrubbing/v1')
    expect(lock.commit).toBe(source.commit)
    expect(lock.source).toBe('app/services/ingest/pii_scrubbing.rb')
    const sums = readFileSync(join(CONTRACT, 'SHA256SUMS'))
    expect(createHash('sha256').update(sums).digest('hex')).toBe(lock.sha256sums)

    for (const [expected, path] of checksums()) {
      const digest = createHash('sha256')
        .update(readFileSync(join(CONTRACT, path)))
        .digest('hex')
      expect(digest, path).toBe(expected)
    }
  })

  it('protects every file of the contract with a checksum', () => {
    const listed = new Set([
      ...checksums().map(([, path]) => path),
      source.manifest,
      casesFile,
    ])
    const present = new Set<string>()
    for (const file of filesUnder(CONTRACT)) {
      const path = relative(CONTRACT, file).split(sep).join('/')
      if (path !== 'SHA256SUMS') present.add(path)
    }
    expect(present).toEqual(listed)
  })

  it('declares the errors-and-logs rule and our placeholder', () => {
    expect(manifest.rule).toBe('errors-and-logs')
    expect(manifest.placeholder).toBe(FILTERED)
  })

  it('lists names to hide and to keep, and texts, with unique ids', () => {
    expect(keys.some((item) => item.sensitive)).toBe(true)
    expect(keys.some((item) => !item.sensitive)).toBe(true)
    expect(keys).toHaveLength(106)
    expect(messages).toHaveLength(36)
    const ids = [...keys, ...messages].map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('declares stricter results only for examples that exist', () => {
    const ids = new Set(messages.map((item) => item.id))
    for (const id of Object.keys(STRICTER_THAN_BACKEND)) {
      expect(ids.has(id), id).toBe(true)
    }
  })
})

describe('scrubbing contract v1 — field names', () => {
  for (const { id, key, sensitive } of keys) {
    it(`${id}: "${key}" is ${sensitive ? 'hidden' : 'kept'}`, () => {
      const value = sensitive ? FILTERED : 'value'
      expect(isSensitiveKey(key)).toBe(sensitive)
      expect(scrub({ [key]: 'value' })).toEqual({ [key]: value })
      expect(scrubMessage(JSON.stringify({ [key]: 'value' }))).toBe(
        JSON.stringify({ [key]: value }),
      )
      expect(scrubMessage(`${key}=value`)).toBe(`${key}=${value}`)
    })
  }
})

describe('scrubbing contract v1 — texts', () => {
  for (const { id, input, expected } of messages) {
    const stricter = STRICTER_THAN_BACKEND[id]
    if (stricter === undefined) {
      it(id, () => {
        expect(scrubMessage(input)).toBe(expected)
        expect(scrubMessage(expected)).toBe(expected)
      })
    } else {
      it(`${id} (hides more than the backend)`, () => {
        const scrubbed = scrubMessage(input)
        expect(scrubbed).toBe(stricter)
        expect(scrubbed).not.toBe(expected)
        expect(scrubbed).not.toContain('SECRET')
      })
    }
  }
})
