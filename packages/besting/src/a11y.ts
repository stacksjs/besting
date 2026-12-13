/**
 * Zero-Dependency WCAG A / AA DOM Accessibility Auditor (`besting/a11y`)
 *
 * Audits HTML strings, `very-happy-dom` documents, and live Chrome CDP pages
 * with STX `[x-cloak]` awareness and readable failure formatting.
 */
import { createDocument } from 'very-happy-dom'

export type A11yRuleId =
  | 'img-alt'
  | 'label'
  | 'html-has-lang'
  | 'document-title'
  | 'landmark-main'
  | 'heading-order'
  | 'duplicate-id'
  | 'button-name'
  | 'link-name'

export type A11yLevel = 'A' | 'AA'
export type A11yImpact = 'minor' | 'moderate' | 'serious' | 'critical'

export interface A11yViolation {
  rule: A11yRuleId
  level: A11yLevel
  impact: A11yImpact
  message: string
  selector: string
  html: string
}

export interface A11yAuditOptions {
  ignoreRules?: readonly A11yRuleId[]
  level?: A11yLevel
  requireDocumentLandmarks?: boolean
}

export interface A11yAuditResult {
  passed: boolean
  violations: A11yViolation[]
  checkedRules: A11yRuleId[]
}

const RULE_LEVELS: Record<A11yRuleId, A11yLevel> = {
  'img-alt': 'A',
  'label': 'A',
  'html-has-lang': 'A',
  'document-title': 'A',
  'landmark-main': 'AA',
  'heading-order': 'AA',
  'duplicate-id': 'A',
  'button-name': 'A',
  'link-name': 'A',
}

export const ALL_A11Y_RULES: readonly A11yRuleId[] = [
  'img-alt',
  'label',
  'html-has-lang',
  'document-title',
  'landmark-main',
  'heading-order',
  'duplicate-id',
  'button-name',
  'link-name',
]

export function resolveA11yRules(options: A11yAuditOptions = {}): A11yRuleId[] {
  const maxLevel = options.level ?? 'AA'
  const ignored = new Set(options.ignoreRules ?? [])
  return ALL_A11Y_RULES.filter((rule) => {
    if (ignored.has(rule))
      return false
    if (maxLevel === 'A' && RULE_LEVELS[rule] === 'AA')
      return false
    return true
  })
}

/**
 * Self-contained evaluator usable both in-process against `very-happy-dom` and
 * serialized into live Chrome via `Runtime.evaluate`.
 */
export function evaluateAccessibilityOnDocument(
  doc: any,
  activeRules: A11yRuleId[],
  isFullDocument: boolean,
): A11yAuditResult {
  const enabled = new Set<A11yRuleId>(activeRules)
  const violations: A11yViolation[] = []

  const toSnippet = (el: any): string => {
    if (!el)
      return ''
    const raw = String(el.outerHTML || `<${String(el.tagName || 'el').toLowerCase()}>`).replace(/\s+/g, ' ').trim()
    return raw.length > 140 ? `${raw.slice(0, 137)}...` : raw
  }

  const toSelector = (el: any): string => {
    const tag = String(el.tagName || 'el').toLowerCase()
    const id = el.getAttribute?.('id')?.trim()
    if (id)
      return `${tag}#${id}`
    const name = el.getAttribute?.('name')?.trim()
    if (name)
      return `${tag}[name="${name}"]`
    return tag
  }

  const isHidden = (el: any): boolean => {
    let cur = el
    while (cur && cur.getAttribute) {
      if (cur.hasAttribute?.('hidden') || cur.hasAttribute?.('x-cloak') || cur.hasAttribute?.('v-cloak'))
        return true
      if (cur.getAttribute('aria-hidden') === 'true')
        return true
      const style = String(cur.getAttribute('style') || '').toLowerCase()
      if (style.includes('display:none') || style.includes('display: none') || style.includes('visibility:hidden'))
        return true
      cur = cur.parentNode
    }
    return false
  }

  const accessibleName = (el: any): string => {
    const aria = el.getAttribute?.('aria-label')?.trim()
    if (aria)
      return aria
    const labelledBy = el.getAttribute?.('aria-labelledby')?.trim()
    if (labelledBy && doc.getElementById) {
      const ref = doc.getElementById(labelledBy)
      if (ref?.textContent?.trim())
        return ref.textContent.trim()
    }
    const title = el.getAttribute?.('title')?.trim()
    if (title)
      return title
    const text = String(el.textContent || '').trim()
    if (text)
      return text
    const img = el.querySelector?.('img[alt]')
    if (img?.getAttribute?.('alt')?.trim())
      return img.getAttribute('alt').trim()
    return ''
  }

  if (isFullDocument && enabled.has('html-has-lang')) {
    const html = doc.documentElement || doc.querySelector?.('html')
    const lang = html?.getAttribute?.('lang')?.trim()
    if (html && !lang) {
      violations.push({
        rule: 'html-has-lang',
        level: 'A',
        impact: 'serious',
        message: '<html> element must have a non-empty lang attribute.',
        selector: 'html',
        html: toSnippet(html),
      })
    }
  }

  if (isFullDocument && enabled.has('document-title')) {
    const titleEl = doc.querySelector?.('title')
    const title = String(titleEl?.textContent || doc.title || '').trim()
    if (!title) {
      violations.push({
        rule: 'document-title',
        level: 'A',
        impact: 'serious',
        message: 'Document must have a non-empty <title> element.',
        selector: 'head > title',
        html: '<title></title>',
      })
    }
  }

  if (isFullDocument && enabled.has('landmark-main')) {
    const main = doc.querySelector?.('main, [role="main"]')
    if (!main) {
      violations.push({
        rule: 'landmark-main',
        level: 'AA',
        impact: 'moderate',
        message: 'Document should include a <main> or [role="main"] landmark.',
        selector: 'body',
        html: '<body>...</body>',
      })
    }
  }

  if (enabled.has('img-alt')) {
    const imgs = doc.querySelectorAll?.('img') ?? []
    for (const img of imgs) {
      if (isHidden(img))
        continue
      const role = img.getAttribute?.('role')
      if (role === 'presentation' || role === 'none')
        continue
      if (!img.hasAttribute?.('alt')) {
        violations.push({
          rule: 'img-alt',
          level: 'A',
          impact: 'critical',
          message: '<img> element must have an alt attribute (use alt="" for decorative images).',
          selector: toSelector(img),
          html: toSnippet(img),
        })
      }
    }
  }

  if (enabled.has('button-name')) {
    const buttons = doc.querySelectorAll?.('button') ?? []
    for (const btn of buttons) {
      if (isHidden(btn))
        continue
      if (!accessibleName(btn)) {
        violations.push({
          rule: 'button-name',
          level: 'A',
          impact: 'critical',
          message: '<button> must have discernible text or aria-label.',
          selector: toSelector(btn),
          html: toSnippet(btn),
        })
      }
    }
  }

  if (enabled.has('link-name')) {
    const links = doc.querySelectorAll?.('a[href]') ?? []
    for (const a of links) {
      if (isHidden(a))
        continue
      if (!accessibleName(a)) {
        violations.push({
          rule: 'link-name',
          level: 'A',
          impact: 'serious',
          message: '<a href> must have discernible link text or aria-label.',
          selector: toSelector(a),
          html: toSnippet(a),
        })
      }
    }
  }

  if (enabled.has('label')) {
    const controls = doc.querySelectorAll?.('input, select, textarea') ?? []
    for (const ctrl of controls) {
      if (isHidden(ctrl))
        continue
      const type = String(ctrl.getAttribute?.('type') || '').toLowerCase()
      if (['hidden', 'submit', 'reset', 'button', 'image'].includes(type))
        continue
      const hasAria = Boolean(ctrl.getAttribute?.('aria-label')?.trim() || ctrl.getAttribute?.('aria-labelledby')?.trim())
      const id = ctrl.getAttribute?.('id')?.trim()
      const hasForLabel = Boolean(id && doc.querySelector?.(`label[for="${id}"]`))
      const hasWrappingLabel = Boolean(ctrl.closest?.('label'))
      if (!hasAria && !hasForLabel && !hasWrappingLabel) {
        violations.push({
          rule: 'label',
          level: 'A',
          impact: 'critical',
          message: 'Form control must have an associated <label>, aria-label, or aria-labelledby.',
          selector: toSelector(ctrl),
          html: toSnippet(ctrl),
        })
      }
    }
  }

  if (enabled.has('duplicate-id')) {
    const seen = new Set<string>()
    const withIds = doc.querySelectorAll?.('[id]') ?? []
    for (const el of withIds) {
      const id = el.getAttribute?.('id')?.trim()
      if (!id)
        continue
      if (seen.has(id)) {
        violations.push({
          rule: 'duplicate-id',
          level: 'A',
          impact: 'moderate',
          message: `Duplicate id="${id}" found in document.`,
          selector: `#${id}`,
          html: toSnippet(el),
        })
      }
      seen.add(id)
    }
  }

  if (enabled.has('heading-order')) {
    const headings = doc.querySelectorAll?.('h1, h2, h3, h4, h5, h6') ?? []
    let prevLevel = 0
    for (const h of headings) {
      if (isHidden(h))
        continue
      const level = Number.parseInt(String(h.tagName).slice(1), 10)
      if (prevLevel > 0 && level > prevLevel + 1) {
        violations.push({
          rule: 'heading-order',
          level: 'AA',
          impact: 'moderate',
          message: `Heading level skipped from <h${prevLevel}> to <h${level}>.`,
          selector: toSelector(h),
          html: toSnippet(h),
        })
      }
      prevLevel = level
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    checkedRules: activeRules,
  }
}

export function formatA11yViolations(result: A11yAuditResult): string {
  if (result.passed)
    return 'No accessibility violations found.'
  return [
    `Found ${result.violations.length} accessibility violation(s):`,
    ...result.violations.map(v => `  - [${v.rule} | WCAG ${v.level} | ${v.impact}] ${v.selector}: ${v.message}`),
  ].join('\n')
}

export function auditHtmlAccessibility(html: string, options: A11yAuditOptions = {}): A11yAuditResult {
  const isFullDoc = options.requireDocumentLandmarks ?? /<html\b/i.test(html)
  const doc = createDocument()
  doc.write(html)
  const rules = resolveA11yRules(options)
  return evaluateAccessibilityOnDocument(doc, rules, isFullDoc)
}

export function assertHtmlAccessible(html: string, options: A11yAuditOptions = {}): A11yAuditResult {
  const result = auditHtmlAccessibility(html, options)
  if (!result.passed)
    throw new Error(formatA11yViolations(result))
  return result
}

export function buildBrowserA11yScript(options: A11yAuditOptions = {}): string {
  const rules = resolveA11yRules(options)
  const isFull = options.requireDocumentLandmarks ?? true
  return `(${evaluateAccessibilityOnDocument.toString()})(document, ${JSON.stringify(rules)}, ${JSON.stringify(isFull)})`
}
