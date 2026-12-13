import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createDocument, parseHTML } from '../src'
import { browse } from '../src/virtual-page'

let domServer: ReturnType<typeof Bun.serve>
let domBaseUrl = ''

beforeAll(() => {
  domServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response('<!doctype html><html><head><title>Example Domain</title></head><body><h1>Example Domain</h1></body></html>', {
        headers: { 'Content-Type': 'text/html' },
      })
    },
  })
  domBaseUrl = `http://127.0.0.1:${domServer.port}`
})

afterAll(() => {
  domServer.stop(true)
})

describe('Virtual DOM', () => {
  test('should create a document', () => {
    const doc = createDocument()
    expect(doc).toBeDefined()
    expect(doc.documentElement).not.toBeNull()
    expect(doc.body).not.toBeNull()
    expect(doc.head).not.toBeNull()
  })

  test('should create elements', () => {
    const doc = createDocument()
    const div = doc.createElement('div')
    expect(div.nodeName).toBe('DIV')
    expect(div.nodeType).toBe(1)
  })

  test('should set and get attributes', () => {
    const doc = createDocument()
    const div = doc.createElement('div')

    div.setAttribute('id', 'test-id')
    div.setAttribute('class', 'test-class')

    expect(div.getAttribute('id')).toBe('test-id')
    expect(div.getAttribute('class')).toBe('test-class')
  })

  test('should handle textContent', () => {
    const doc = createDocument()
    const div = doc.createElement('div')

    div.textContent = 'Hello World'
    expect(div.textContent).toBe('Hello World')
  })

  test('should parse HTML', () => {
    const html = '<div id="test"><p>Hello</p></div>'
    const nodes = parseHTML(html)

    expect(nodes.length).toBeGreaterThan(0)
    expect(nodes[0].nodeName).toBe('DIV')
  })

  test('should handle innerHTML', () => {
    const doc = createDocument()
    const div = doc.createElement('div')

    div.innerHTML = '<p>Test paragraph</p><span>Test span</span>'
    expect(div.children.length).toBe(2)
    expect(div.children[0].nodeName).toBe('P')
    expect(div.children[1].nodeName).toBe('SPAN')
  })

  test('should appendChild', () => {
    const doc = createDocument()
    const parent = doc.createElement('div')
    const child = doc.createElement('span')

    parent.appendChild(child)
    expect(parent.children.length).toBe(1)
    expect(parent.children[0]).toBe(child)
    expect(child.parentNode).toBe(parent)
  })

  test('should removeChild', () => {
    const doc = createDocument()
    const parent = doc.createElement('div')
    const child = doc.createElement('span')

    parent.appendChild(child)
    parent.removeChild(child)

    expect(parent.children.length).toBe(0)
    expect(child.parentNode).toBeNull()
  })

  test('should querySelector by id', () => {
    const doc = createDocument()
    doc.body!.innerHTML = '<div id="test">Hello</div>'

    const el = doc.querySelector('#test')
    expect(el).not.toBeNull()
    expect(el?.getAttribute('id')).toBe('test')
  })

  test('should querySelector by class', () => {
    const doc = createDocument()
    doc.body!.innerHTML = '<div class="test-class">Hello</div>'

    const el = doc.querySelector('.test-class')
    expect(el).not.toBeNull()
    expect(el?.classList.contains('test-class')).toBe(true)
  })

  test('should querySelector by tag', () => {
    const doc = createDocument()
    doc.body!.innerHTML = '<p>Hello</p>'

    const el = doc.querySelector('p')
    expect(el).not.toBeNull()
    expect(el?.nodeName).toBe('P')
  })

  test('should querySelectorAll', () => {
    const doc = createDocument()
    doc.body!.innerHTML = `
      <div class="item">1</div>
      <div class="item">2</div>
      <div class="item">3</div>
    `

    const els = doc.querySelectorAll('.item')
    expect(els.length).toBe(3)
  })

  test('should handle classList', () => {
    const doc = createDocument()
    const div = doc.createElement('div')

    div.classList.add('class1')
    div.classList.add('class2')
    expect(div.classList.contains('class1')).toBe(true)
    expect(div.classList.contains('class2')).toBe(true)

    div.classList.remove('class1')
    expect(div.classList.contains('class1')).toBe(false)

    div.classList.toggle('class3')
    expect(div.classList.contains('class3')).toBe(true)

    div.classList.toggle('class3')
    expect(div.classList.contains('class3')).toBe(false)
  })

  test('should serialize to HTML', () => {
    const doc = createDocument()
    const div = doc.createElement('div')
    div.setAttribute('id', 'test')
    div.innerHTML = '<p>Hello World</p>'

    const html = div.outerHTML
    expect(html).toContain('id="test"')
    expect(html).toContain('<p>Hello World</p>')
  })
})

describe('Virtual Page', () => {
  test('should navigate to URL', async () => {
    await browse(async (page) => {
      await page.goto(`${domBaseUrl}/`)
      const url = await page.url()
      expect(url).toBe(`${domBaseUrl}/`)
    })
  })

  test('should get page title', async () => {
    await browse(async (page) => {
      await page.goto(`${domBaseUrl}/`)
      const title = await page.title()
      expect(title).toBe('Example Domain')
    })
  })

  test('should find elements', async () => {
    await browse(async (page) => {
      await page.goto(`${domBaseUrl}/`)
      const element = await page.querySelector('body')
      expect(element).not.toBeNull()
    })
  })

  test('should handle localStorage', async () => {
    await browse(async (page) => {
      await page.setLocalStorage('test', 'value')
      const value = await page.getLocalStorage('test')
      expect(value).toBe('value')

      await page.removeLocalStorage('test')
      const removed = await page.getLocalStorage('test')
      expect(removed).toBeNull()
    })
  })

  test('should handle sessionStorage', async () => {
    await browse(async (page) => {
      await page.setSessionStorage('test', 'value')
      const value = await page.getSessionStorage('test')
      expect(value).toBe('value')

      await page.clearSessionStorage()
      const cleared = await page.getSessionStorage('test')
      expect(cleared).toBeNull()
    })
  })

  test('should handle cookies', async () => {
    await browse(async (page) => {
      await page.setCookie('test', 'value123')

      const cookie = await page.getCookie('test')
      expect(cookie?.value).toBe('value123')

      await page.deleteCookie('test')
      const deleted = await page.getCookie('test')
      expect(deleted).toBeNull()
    })
  })

  test('should handle assertions', async () => {
    await browse(async (page) => {
      await page.goto(`${domBaseUrl}/`)
      await page.assertSee('Example')
      await page.assertDontSee('NonExistent')
    })
  })
})
