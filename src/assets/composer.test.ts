import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

// Constructed: not a PNG file. The header is the signature composer.js checks, and size is the stub's size property.
const PNG = [137, 80, 78, 71, 13, 10, 26, 10]
const LIMIT = 5 * 1024 * 1024

function loadComposer() {
  const created: unknown[] = []
  const imagePreview = {
    hidden: true,
    src: '',
    removeAttribute(name: string) {
      if (name === 'src') this.src = ''
    }
  }
  const imageMessage = { textContent: '' }
  let change: (() => Promise<void>) | undefined
  const imageField: {
    files: Array<{ size: number; slice: (start: number, end: number) => { arrayBuffer: () => Promise<ArrayBuffer> } }> | null
    addEventListener: (type: string, handler: () => Promise<void>) => void
  } = {
    files: null,
    addEventListener(type, handler) {
      if (type === 'change') change = handler
    }
  }
  const document = {
    querySelector(selector: string) {
      if (selector === '#text') return { value: '', addEventListener() {} }
      if (selector === '#image') return imageField
      if (selector === '#image-preview') return imagePreview
      if (selector === '#image-message') return imageMessage
      if (selector === '#review-checks') return { replaceChildren() {}, append() {} }
      if (selector === '#preview-text') return { textContent: '' }
      if (selector === '#character-count') return { textContent: '' }
      if (selector === '#cost-hint') return { textContent: '' }
      if (selector === '#submit-button') return { disabled: false, removeAttribute() {}, setAttribute() {} }
      if (selector === '#check-unavailable') return { hidden: true }
      if (selector === '#icon-blocked' || selector === '#icon-clear') return {}
      return null
    }
  }
  const URL = {
    createObjectURL(file: unknown) {
      created.push(file)
      return 'blob:preview'
    },
    revokeObjectURL() {}
  }
  const context = createContext({
    document,
    URL,
    fetch: () => { throw new Error('review fetch is not part of the image check') },
    window: { clearTimeout() {}, setTimeout() { return 0 } }
  })
  const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'composer.js'), 'utf8')
  runInContext(source, context)
  return { imageField, imagePreview, imageMessage, created, change }
}

async function selectImage(bytes: number[], size: number) {
  const page = loadComposer()
  page.imageField.files = [{
    size,
    slice(_start: number, end: number) {
      const header = Uint8Array.from(bytes.slice(0, end))
      return { arrayBuffer: async () => header.buffer }
    }
  }]
  if (!page.change) throw new Error('change listener missing')
  await page.change()
  return page
}

describe('composer image preview', () => {
  it('shows a preview for a png under 5 MB and leaves the message empty', async () => {
    const page = await selectImage(PNG, 8)
    expect(page.imagePreview.hidden).toBe(false)
    expect(page.imageMessage.textContent).toBe('')
    expect(page.created).toHaveLength(1)
  })

  it('shows the too-large message and keeps the preview hidden without an object url', async () => {
    const page = await selectImage(PNG, LIMIT + 1)
    expect(page.imageMessage.textContent).toBe('This image is larger than 5 MB.')
    expect(page.imagePreview.hidden).toBe(true)
    expect(page.created).toEqual([])
  })

  it('shows the non-image message and keeps the preview hidden', async () => {
    const page = await selectImage([1, 2, 3, 4, 5, 6, 7, 8], 8)
    expect(page.imageMessage.textContent).toBe('Choose a PNG or JPEG image.')
    expect(page.imagePreview.hidden).toBe(true)
    expect(page.created).toEqual([])
  })
})
