import { describe, expect, test } from 'bun:test'
import { describeForm, formatAskAnswer, formatFreeTextAnswer, parseAskForm, singleChoice } from '../../src/protocol/askForm'

const RADIO = `<form>
  <p>Sessions live in memory.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file</label>
    <label><input type="radio" name="store" value="redis"> Redis</label>
  </fieldset>
</form>`

const MIXED = `<form>
  <fieldset><legend>Pick</legend>
    <label><input type="checkbox" name="parts" value="a"> Part A</label>
    <label><input type="checkbox" name="parts" value="b" checked> Part B</label>
  </fieldset>
  <label>Lifetime (days) <input type="number" name="ttl" value="30" required></label>
  <label>Notes <textarea name="notes"></textarea></label>
  <label>Env <select name="env"><option value="dev">Development</option><option selected>prod</option></select></label>
</form>`

describe('parseAskForm', () => {
  test('parses a radio group with legend, labels, checked state and intro', async () => {
    const form = await parseAskForm(RADIO)
    expect(form.intro).toEqual(['Sessions live in memory.'])
    expect(form.fields).toEqual([
      {
        name: 'store', kind: 'radio', label: 'Session store', value: '', required: false,
        options: [
          { value: 'sqlite', label: 'SQLite: one file', checked: true },
          { value: 'redis', label: 'Redis', checked: false },
        ],
      },
    ])
  })

  test('parses checkbox, number, textarea and select fields', async () => {
    const form = await parseAskForm(MIXED)
    expect(form.fields.map(f => [f.name, f.kind, f.label])).toEqual([
      ['parts', 'checkbox', 'Pick'],
      ['ttl', 'number', 'Lifetime (days)'],
      ['notes', 'textarea', 'Notes'],
      ['env', 'select', 'Env'],
    ])
    expect(form.fields[1]).toMatchObject({ value: '30', required: true })
    expect(form.fields[3]!.options).toEqual([
      { value: 'dev', label: 'Development', checked: false },
      { value: 'prod', label: 'prod', checked: true },
    ])
  })
  test('decodes named and numeric HTML entities in visible text', async () => {
    const form = await parseAskForm('<form><p>A &amp; B and It&#39;s ready</p><fieldset><legend>Store &amp; cache</legend><label><input type="radio" name="s" value="redis"> Tom &amp; Jerry</label><label><input type="radio" name="s" value="other"> R&#x26;D</label></fieldset></form>')
    expect(form.intro).toEqual(["A & B and It's ready"])
    expect(form.fields[0]).toMatchObject({
      label: 'Store & cache',
      options: [{ label: 'Tom & Jerry' }, { label: 'R&D' }],
    })
  })
})

describe('helpers', () => {
  test('singleChoice returns the only radio/select field', async () => {
    expect(singleChoice(await parseAskForm(RADIO))?.name).toBe('store')
    expect(singleChoice(await parseAskForm(MIXED))).toBeNull()
  })

  test('answer formats match the ask tool result style', () => {
    expect(formatAskAnswer({ store: 'redis' })).toBe('User answers: {"store":"redis"}')
    expect(formatFreeTextAnswer('use redis')).toBe('User answers (free text): use redis')
  })

  test('describeForm lists intro and fields with options', async () => {
    expect(describeForm(await parseAskForm(RADIO))).toBe('Sessions live in memory.\n• Session store: SQLite: one file / Redis')
  })
})
