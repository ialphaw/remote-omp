export type AskFieldKind = 'radio' | 'checkbox' | 'select' | 'text' | 'textarea' | 'number'

export interface AskOption {
  value: string
  label: string
  checked: boolean
}

export interface AskField {
  name: string
  kind: AskFieldKind
  label: string
  options: AskOption[]
  value: string
  required: boolean
}

export interface AskForm {
  intro: string[]
  fields: AskField[]
}

export type AskValues = Record<string, string | string[]>

const clean = (s: string) => s.replace(/\s+/g, ' ').trim()
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: '\u00a0',
  quot: '"',
}

function cleanText(text: string): string {
  return clean(text.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] !== '#') return NAMED_ENTITIES[name.toLowerCase()] ?? entity
    const hex = name[1]?.toLowerCase() === 'x'
    const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10)
    if (!Number.isInteger(point) || point < 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return entity
    return String.fromCodePoint(point)
  }))
}

interface LabelState {
  text: string
  /** Text length when a non-option control appeared; label = text before it. */
  cutAt: number | null
  option: AskOption | null
  field: AskField | null
}

export async function parseAskForm(html: string): Promise<AskForm> {
  const form: AskForm = { intro: [], fields: [] }
  const byName = new Map<string, AskField>()
  let inFieldset = false
  let legend: string | null = null
  let label: LabelState | null = null
  let para: { text: string } | null = null
  let select: AskField | null = null
  let option: AskOption | null = null

  const field = (name: string, kind: AskFieldKind): AskField => {
    let f = byName.get(name)
    if (!f) {
      const fromLegend = inFieldset && legend ? cleanText(legend) : ''
      f = { name, kind, label: fromLegend || name, options: [], value: '', required: false }
      byName.set(name, f)
      form.fields.push(f)
    }
    return f
  }

  const claimLabel = (f: AskField) => {
    if (!label) return
    label.field = f
    label.cutAt = label.text.length
  }

  const rewriter = new HTMLRewriter()
    .on('fieldset', {
      element(el) {
        inFieldset = true
        legend = null
        el.onEndTag(() => {
          inFieldset = false
          legend = null
        })
      },
    })
    .on('legend', {
      element() {
        legend = ''
      },
      text(t) {
        legend = (legend ?? '') + t.text
      },
    })
    .on('p', {
      element(el) {
        if (inFieldset) return
        para = { text: '' }
        el.onEndTag(() => {
          const s = para ? cleanText(para.text) : ''
          if (s) form.intro.push(s)
          para = null
        })
      },
      text(t) {
        if (para) para.text += t.text
      },
    })
    .on('label', {
      element(el) {
        label = { text: '', cutAt: null, option: null, field: null }
        el.onEndTag(() => {
          const l = label
          label = null
          if (!l) return
          if (l.option) l.option.label = cleanText(l.text) || l.option.value
          else if (l.field) {
            const before = cleanText(l.text.slice(0, l.cutAt ?? l.text.length))
            if (before && !(l.field.kind === 'radio' || l.field.kind === 'checkbox')) l.field.label = before
          }
        })
      },
      text(t) {
        if (label) label.text += t.text
      },
    })
    .on('input', {
      element(el) {
        const name = el.getAttribute('name')
        if (!name) return
        const type = (el.getAttribute('type') ?? 'text').toLowerCase()
        const required = el.hasAttribute('required')
        if (type === 'radio' || type === 'checkbox') {
          const f = field(name, type)
          f.required ||= required
          const value = el.getAttribute('value') ?? 'on'
          const opt: AskOption = { value, label: value, checked: el.hasAttribute('checked') }
          f.options.push(opt)
          if (label) label.option = opt
          return
        }
        const f = field(name, type === 'number' ? 'number' : 'text')
        f.required ||= required
        f.value = el.getAttribute('value') ?? ''
        claimLabel(f)
      },
    })
    .on('textarea', {
      element(el) {
        const name = el.getAttribute('name')
        if (!name) return
        const f = field(name, 'textarea')
        f.required ||= el.hasAttribute('required')
        claimLabel(f)
      },
    })
    .on('select', {
      element(el) {
        const name = el.getAttribute('name')
        if (!name) return
        const f = field(name, 'select')
        f.required ||= el.hasAttribute('required')
        claimLabel(f)
        select = f
        el.onEndTag(() => {
          select = null
        })
      },
    })
    .on('option', {
      element(el) {
        if (!select) return
        const o: AskOption = { value: el.getAttribute('value') ?? '', label: '', checked: el.hasAttribute('selected') }
        select.options.push(o)
        option = o
        el.onEndTag(() => {
          if (option) {
            option.label = cleanText(option.label) || option.value
            if (!option.value) option.value = option.label
          }
          option = null
        })
      },
      text(t) {
        if (option) option.label += t.text
      },
    })

  await rewriter.transform(new Response(html)).text()
  return form
}

export function singleChoice(form: AskForm): AskField | null {
  if (form.fields.length !== 1) return null
  const f = form.fields[0]!
  const choice = f.kind === 'radio' || f.kind === 'select'
  return choice && f.options.length > 0 && f.options.length <= 8 ? f : null
}

export function formatAskAnswer(values: AskValues): string {
  return `User answers: ${JSON.stringify(values)}`
}

export function formatFreeTextAnswer(text: string): string {
  return `User answers (free text): ${text}`
}

export function describeForm(form: AskForm): string {
  const lines = [...form.intro]
  for (const f of form.fields) {
    const opts = f.options.length ? `: ${f.options.map(o => o.label).join(' / ')}` : ''
    lines.push(`• ${f.label}${opts}`)
  }
  return lines.join('\n')
}
