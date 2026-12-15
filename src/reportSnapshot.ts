export interface ReportBox {
  tag: string
  x: number
  y: number
  width: number
  height: number
  background: string
  radius: number
  placeholder: boolean
}

export interface ReportDetails {
  page: '[redacted]'
  path: number[]
  crop: { x: number; y: number; width: number; height: number }
  boxes: ReportBox[]
}

// Finite vocabulary: custom element names and arbitrary attributes never enter
// the representation. Opaque browsing contexts, SVG and shadow trees fail closed.
const TAGS = new Set(
  'html body main section article aside nav header footer div span p a button form label input textarea select option img canvas video audio ul ol li table tbody thead tfoot tr td th h1 h2 h3 h4 h5 h6 strong em b i small br hr figure figcaption pre code details summary'.split(
    ' ',
  ),
)
const REPLACED = new Set('input textarea select img canvas video audio'.split(' '))

function safeNumber(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > 100_000) throw new Error('geometry')
  return Math.round(value)
}

function background(value: string): string {
  // Only numeric sRGB, never URLs, variables, names, generated content or CSS text.
  const match =
    /^rgba?\((\d{1,3}), (\d{1,3}), (\d{1,3})(?:, (0|1|0?\.\d{1,4}))?\)$/.exec(value)
  if (!match || match.slice(1, 4).some((n) => Number(n) > 255)) return '#e5e7eb'
  return value
}

export function collectReportDetails(target: Element): ReportDetails {
  const doc = target.ownerDocument
  const view = doc.defaultView
  if (!view || !target.isConnected || target.getRootNode() !== doc)
    throw new Error('detached')
  const path: number[] = []
  let node: Element | null = target
  while (node && node !== doc.documentElement) {
    const parent: Element | null = node.parentElement
    if (!parent || path.length >= 32 || parent.children.length > 10_000)
      throw new Error('path')
    path.unshift(Array.prototype.indexOf.call(parent.children, node))
    node = parent
  }
  const bounds = target.getBoundingClientRect()
  const x = Math.max(0, Math.floor(bounds.left))
  const y = Math.max(0, Math.floor(bounds.top))
  const width = Math.ceil(Math.min(view.innerWidth, bounds.right)) - x
  const height = Math.ceil(Math.min(view.innerHeight, bounds.bottom)) - y
  if (width < 1 || height < 1 || width > 1024 || height > 1024) throw new Error('crop')
  const details: ReportDetails = {
    page: '[redacted]',
    path,
    crop: { x: safeNumber(x), y: safeNumber(y), width, height },
    boxes: [],
  }
  const walk = (element: Element, depth: number): void => {
    const tag = element.localName
    if (
      !TAGS.has(tag) ||
      element.namespaceURI !== 'http://www.w3.org/1999/xhtml' ||
      element.shadowRoot ||
      depth > 16 ||
      details.boxes.length >= 100
    )
      throw new Error('unsupported')
    const rect = element.getBoundingClientRect()
    const style = view.getComputedStyle(element)
    const placeholder = REPLACED.has(tag)
    details.boxes.push({
      tag,
      x: safeNumber(rect.left - x),
      y: safeNumber(rect.top - y),
      width: safeNumber(rect.width),
      height: safeNumber(rect.height),
      background: placeholder ? '#d1d5db' : background(style.backgroundColor),
      radius: Math.min(32, Math.max(0, Number.parseFloat(style.borderRadius) || 0)),
      placeholder,
    })
    if (!placeholder) {
      for (const child of element.children) walk(child, depth + 1)
    }
  }
  walk(target, 0)
  if (!target.isConnected) throw new Error('detached')
  return details
}

// The renderer receives only the allowlisted representation, never an original
// DOM node, resource URL, image, canvas pixels, text, value or accessible name.
export function renderReportPreview(details: ReportDetails, doc: Document): string {
  const canvas = doc.createElement('canvas')
  canvas.width = details.crop.width
  canvas.height = details.crop.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('renderer')
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  for (const box of details.boxes) {
    context.fillStyle = box.background
    context.fillRect(box.x, box.y, box.width, box.height)
    context.strokeStyle = '#6b7280'
    context.strokeRect(box.x + 0.5, box.y + 0.5, box.width - 1, box.height - 1)
    // A fixed mark replaces content regardless of its presence or length.
    context.fillStyle = '#9ca3af'
    context.fillRect(
      box.x + 4,
      box.y + 4,
      Math.max(0, Math.min(32, box.width - 8)),
      Math.max(0, Math.min(6, box.height - 8)),
    )
  }
  const image = canvas.toDataURL('image/png')
  if (!image.startsWith('data:image/png;base64,') || image.length > 2_000_000)
    throw new Error('image')
  return image
}
