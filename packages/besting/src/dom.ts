/**
 * Virtual DOM Utilities (`besting/dom`)
 *
 * Re-exports `very-happy-dom` alongside browser-parity shims required by
 * reactive frameworks like STX (`Node.*` constants + `NamedNodeMap` attributes).
 */
export * from 'very-happy-dom'

/**
 * Install standard DOM `Node.*` nodeType constants (`ELEMENT_NODE`, `TEXT_NODE`, etc.)
 * on `globalThis.Node`. Idempotent.
 */
export function installNodeConstants(): void {
  const g = globalThis as Record<string, any>
  const N: Record<string, number> = g.Node || (g.Node = {})
  if (N.ELEMENT_NODE == null)
    N.ELEMENT_NODE = 1
  if (N.ATTRIBUTE_NODE == null)
    N.ATTRIBUTE_NODE = 2
  if (N.TEXT_NODE == null)
    N.TEXT_NODE = 3
  if (N.CDATA_SECTION_NODE == null)
    N.CDATA_SECTION_NODE = 4
  if (N.COMMENT_NODE == null)
    N.COMMENT_NODE = 8
  if (N.DOCUMENT_NODE == null)
    N.DOCUMENT_NODE = 9
  if (N.DOCUMENT_TYPE_NODE == null)
    N.DOCUMENT_TYPE_NODE = 10
  if (N.DOCUMENT_FRAGMENT_NODE == null)
    N.DOCUMENT_FRAGMENT_NODE = 11
}

/**
 * Shim `el.attributes` on `very-happy-dom` elements so `Array.from(el.attributes)`
 * yields `{ name, value }` objects (matching browser `NamedNodeMap`) while keeping
 * backing `Map` operations intact. Safe to call repeatedly after `innerHTML` updates.
 */
export function shimAttributes(root: any): void {
  if (!root)
    return
  const list: any[] = [root, ...(typeof root.querySelectorAll === 'function' ? Array.from(root.querySelectorAll('*')) : [])]
  for (const el of list) {
    if (!el || el.nodeType !== 1 || el.__bestingAttrShimmed)
      continue
    const map = el.attributes
    if (!(map instanceof Map))
      continue
    if (el.tagName === 'INPUT' && !('indeterminate' in el))
      el.indeterminate = false
    el.__bestingAttrMap = map
    Object.defineProperty(el, 'attributes', {
      configurable: true,
      get() {
        const m: Map<string, string> = el.__bestingAttrMap
        const arr: any = []
        let i = 0
        for (const [name, value] of m) {
          arr[i++] = {
            name,
            value,
            *[Symbol.iterator]() {
              yield name
              yield value
            },
          }
        }
        arr.length = i
        arr.get = (k: string) => m.get(k)
        arr.set = (k: string, v: string) => m.set(k, v)
        arr.delete = (k: string) => m.delete(k)
        arr.has = (k: string) => m.has(k)
        arr.keys = () => m.keys()
        arr.values = () => m.values()
        arr.entries = () => m.entries()
        arr.forEach = (cb: any) => m.forEach(cb)
        Object.defineProperty(arr, 'size', { get: () => m.size })
        arr.item = (n: number) => arr[n] || null
        arr.getNamedItem = (k: string) => (m.has(k) ? { name: k, value: m.get(k) } : null)
        return arr
      },
    })
    el.__bestingAttrShimmed = true
  }
}

/**
 * One-call setup installing `Node.*` constants, `requestAnimationFrame`, and
 * optional element attribute shimming for STX / browser-parity DOM testing.
 */
export function installStxDomShims(root?: any): void {
  installNodeConstants()
  const g = globalThis as Record<string, any>
  if (typeof g.requestAnimationFrame === 'undefined')
    g.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0)
  if (typeof g.cancelAnimationFrame === 'undefined')
    g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
  if (root)
    shimAttributes(root)
}
