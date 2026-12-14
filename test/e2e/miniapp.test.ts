/**
 * The Mini App on a simulated iPhone: real Chrome (touch, mobile viewport), the real daemon HTTP handler, a virtual
 * keyboard and iOS's lost-tap rule (see phone.ts). Each test is a thing you do on the phone that once worked and must
 * keep working; when a feature breaks one, this fails before the phone does.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { startFixture, type Fixture } from './fixture'
import { hasChrome, Phone } from './phone'

let fx: Fixture
let phone: Phone
// Chrome start-up plus a few polls of the 2.5 s refresh.
setDefaultTimeout(15_000)

describe.skipIf(!hasChrome)('Mini App on a phone', () => {
  beforeAll(() => {
    fx = startFixture()
    fx.addSession('s1', 'Atlas Desk')
    fx.addSession('s2', 'Docs Site', 3)
  })
  afterAll(() => fx.stop())
  beforeEach(async () => {
    await phone?.close()
    fx.commands.length = 0
    fx.transcribed.length = 0
    phone = await Phone.open(fx.url)
  })
  afterAll(() => phone?.close())

  test('send with the keyboard open: the prompt goes, the keyboard stays open for the next one', async () => {
    await phone.openSession('Atlas Desk')
    await phone.openKeyboard()
    await phone.page.keyboard.type('restart the worker')
    // Only the send tap counts: the tap that focused the box may change the page, as on iOS.
    const droppedBefore = await phone.droppedClicks()
    await phone.tap('.composer .send')
    await phone.page.waitForTimeout(300)
    expect(await phone.droppedClicks()).toBe(droppedBefore)
    expect(fx.commands).toEqual([['s1', { kind: 'prompt', text: 'restart the worker' }]])
    await phone.page.waitForSelector('.msg.user .bubble:has-text("restart the worker")')
    expect(await phone.keyboardOpen()).toBe(true)
    expect(await phone.page.inputValue('.composer textarea')).toBe('')
  })

  test('send works when the finger drifts a little during the tap (iOS then cancels the pointer for a pan)', async () => {
    await phone.openSession('Atlas Desk')
    await phone.openKeyboard()
    // With the keyboard open iOS lets the whole page pan; a tall body gives the emulated phone the same.
    const pannable = await phone.page.addStyleTag({ content: 'body { min-height: 200vh !important }' })
    await phone.page.keyboard.type('check the logs')
    const box = (await phone.page.locator('.composer .send').boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    // A real thumb: lands, moves 20px up (past the touch slop, so a pan starts), lifts on the button.
    await phone.swipe(x, y, x, y - 20, 120)
    await phone.page.waitForTimeout(300)
    expect(fx.commands).toEqual([['s1', { kind: 'prompt', text: 'check the logs' }]])
    expect(await phone.keyboardOpen()).toBe(true)
    // A drag that ends well off the button is not a tap.
    await phone.page.keyboard.type('not this one')
    await phone.swipe(x, y, x - 120, y - 120, 200)
    await phone.page.waitForTimeout(300)
    expect(fx.commands.length).toBe(1)
    await phone.page.fill('.composer textarea', '')
    // If iOS starts the pan anyway (touch-action ignored), the pointer is cancelled: lifting on the button still sends.
    await phone.page.evaluate(() => { (document.querySelector('.composer .send') as HTMLElement).style.touchAction = 'auto' })
    await phone.page.keyboard.type('and the metrics')
    await phone.swipe(x, y, x, y - 20, 120)
    await phone.page.waitForTimeout(300)
    expect(fx.commands.at(-1)).toEqual(['s1', { kind: 'prompt', text: 'and the metrics' }])
    await pannable.evaluate(el => (el as HTMLStyleElement).remove())
  })

  test('send survives the other ways iOS loses a tap: a pointerleave before the lift, or only a click arriving', async () => {
    await phone.openSession('Atlas Desk')
    await phone.openKeyboard()
    await phone.page.keyboard.type('first')
    const box = (await phone.page.locator('.composer .send').boundingBox())!
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    const cdp = await phone.context.newCDPSession(phone.page)
    // The thumb slides just past the button's edge mid-tap: iOS reports pointerleave before pointerup.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await phone.page.evaluate(() => document.querySelector('.composer .send')!.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'touch' })))
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await cdp.detach()
    await phone.page.waitForTimeout(300)
    expect(fx.commands.at(-1)).toEqual(['s1', { kind: 'prompt', text: 'first' }])
    // No pointer or touch events at all, only the click iOS derives from the tap.
    await phone.page.keyboard.type('second')
    await phone.page.evaluate(() => document.querySelector('.composer .send')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    await phone.page.waitForTimeout(300)
    expect(fx.commands.at(-1)).toEqual(['s1', { kind: 'prompt', text: 'second' }])
    // One tap is one message: the click after a handled pointerup does not send again.
    await phone.page.keyboard.type('third')
    await phone.tap('.composer .send')
    await phone.page.waitForTimeout(300)
    expect(fx.commands.filter(([, c]) => c.kind === 'prompt' && c.text === 'third').length).toBe(1)
    expect(fx.commands.length).toBe(3)
  })

  test('typing shrinks the dock to the message box; ⌄ closes the keyboard and the controls return', async () => {
    await phone.openSession('Atlas Desk')
    expect(await phone.visible('nav.chips')).toBe(true)
    await phone.openKeyboard()
    expect(await phone.visible('nav.chips')).toBe(false)
    expect(await phone.visible('.kbd-hide')).toBe(true)
    await phone.tap('.kbd-hide')
    await phone.settle()
    expect(await phone.keyboardOpen()).toBe(false)
    expect(await phone.visible('nav.chips')).toBe(true)
  })

  test('the latest message stays just above the box as the keyboard opens and closes', async () => {
    await phone.openSession('Atlas Desk')
    expect(await phone.distanceFromEnd()).toBeLessThanOrEqual(1)
    await phone.openKeyboard()
    expect(await phone.distanceFromEnd()).toBeLessThanOrEqual(1)
    const typingGap = await phone.gapAboveComposer()
    expect(typingGap).toBeGreaterThan(0)
    expect(typingGap).toBeLessThan(60)
    await phone.tap('.kbd-hide')
    await phone.settle()
    expect(await phone.distanceFromEnd()).toBeLessThanOrEqual(1)
    expect(await phone.visible('.jump-end')).toBe(false)
  })

  test('scrolling up while typing keeps the keyboard; ↓ brings back the latest message', async () => {
    await phone.openSession('Atlas Desk')
    await phone.openKeyboard()
    await phone.page.evaluate(() => { document.querySelector('.session-scroller')!.scrollTop = 0 })
    await phone.page.waitForSelector('.jump-end', { state: 'visible' })
    expect(await phone.keyboardOpen()).toBe(true)
    await phone.tap('.jump-end')
    await phone.page.waitForFunction(() => {
      const s = document.querySelector('.session-scroller')!
      return s.scrollHeight - s.scrollTop - s.clientHeight <= 1
    })
    expect(await phone.keyboardOpen()).toBe(true)
    await phone.page.waitForSelector('.jump-end', { state: 'hidden' })
  })

  test('a reply arriving while you read further up does not move what you are reading', async () => {
    await phone.openSession('Atlas Desk')
    await phone.page.evaluate(() => { document.querySelector('.session-scroller')!.scrollTop = 200 })
    await phone.settle()
    const before = await phone.page.evaluate(() => document.querySelector('.session-scroller')!.scrollTop)
    fx.registry.applyEvent('s1', { kind: 'assistant_message', text: 'A new reply at the end.' })
    await phone.page.waitForSelector('.msg.agent:has-text("A new reply at the end.")', { timeout: 6000 })
    await phone.settle()
    expect(await phone.page.evaluate(() => document.querySelector('.session-scroller')!.scrollTop)).toBe(before)
    expect(await phone.visible('.jump-end')).toBe(true)
  })

  test('📎 attach a photo and a file while typing: thumbnails show, ✕ removes one, ↑ sends them with the text', async () => {
    await phone.openSession('Atlas Desk')
    await phone.openKeyboard()
    await phone.page.keyboard.type('what is on this screen?')
    // A big screenshot, as an iPhone makes them: it should reach the Mac shrunk to a JPEG.
    const png = Buffer.from((await phone.page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 3000
      c.height = 2000
      const g = c.getContext('2d')!
      for (let i = 0; i < 300; i++) { g.fillStyle = `hsl(${i}, 70%, 50%)`; g.fillRect((i * 37) % 3000, (i * 53) % 2000, 400, 300) }
      return c.toDataURL('image/png')
    })).split(',')[1]!, 'base64')
    const droppedBefore = await phone.droppedClicks()
    const chooser = phone.page.waitForEvent('filechooser')
    await phone.tap('.composer .attach')
    await (await chooser).setFiles([
      { name: 'screen.png', mimeType: 'image/png', buffer: png },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('deploy notes') },
      { name: 'extra.txt', mimeType: 'text/plain', buffer: Buffer.from('not this one') },
    ])
    expect(await phone.droppedClicks()).toBe(droppedBefore)
    await phone.page.waitForFunction(() => document.querySelectorAll('.attach-tray .attach-item').length === 3)
    expect(await phone.page.locator('.attach-tray img').count()).toBe(1)
    await phone.tap('[aria-label="Remove extra.txt"]')
    await phone.page.waitForFunction(() => document.querySelectorAll('.attach-tray .attach-item').length === 2)
    expect(await phone.keyboardOpen()).toBe(true)

    await phone.tap('.composer .send')
    await phone.page.waitForFunction(() => document.querySelector('.attach-tray')!.hasAttribute('hidden'))
    await phone.page.waitForSelector('.msg.user:not(.pending) .file-chip:has-text("notes.txt")')
    expect(await phone.page.locator('.msg.user.pending').count()).toBe(0)
    expect(await phone.keyboardOpen()).toBe(true)
    const [sessionId, cmd] = fx.commands.at(-1)!
    expect(sessionId).toBe('s1')
    if (cmd.kind !== 'prompt') throw new Error(`expected a prompt, got ${cmd.kind}`)
    expect(cmd.files?.map(f => [f.name, f.mimeType])).toEqual([['screen.jpg', 'image/jpeg'], ['notes.txt', 'text/plain']])
    expect(cmd.text).toBe(`what is on this screen?\n\n📎 Attached from the phone:\n${cmd.files!.map(f => `- ${f.path} (${f.mimeType})`).join('\n')}`)
    for (const f of cmd.files!) expect(f.path.startsWith(fx.uploadDir) && existsSync(f.path)).toBe(true)
    expect(readFileSync(cmd.files![1]!.path, 'utf8')).toBe('deploy notes')
    const jpeg = readFileSync(cmd.files![0]!.path)
    expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8')
    expect(jpeg.byteLength).toBeLessThan(png.byteLength)
  })

  test('with only a photo in the tray, 🎙 beside ↑ dictates the text that goes with it', async () => {
    await phone.openSession('Docs Site')
    const chooser = phone.page.waitForEvent('filechooser')
    await phone.tap('.composer .attach')
    await (await chooser).setFiles([{ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('n') }])
    await phone.page.waitForSelector('.attach-tray .attach-item')
    expect(await phone.page.getAttribute('.composer .send', 'aria-label')).toBe('Send')
    expect(await phone.visible('.composer .mic-extra')).toBe(true)
    await phone.tap('.composer .mic-extra')
    await phone.page.waitForSelector('.composer.recording')
    expect(await phone.visible('.composer .mic-extra')).toBe(false)
    await phone.page.waitForTimeout(400)
    await phone.tap('.composer .send')
    await phone.page.waitForFunction(() => document.querySelector('textarea')!.value === 'dictated from the phone')
    expect(await phone.visible('.composer .mic-extra')).toBe(false)
    await phone.tap('.composer .send')
    await phone.page.waitForSelector('.msg.user:not(.pending) .file-chip:has-text("notes.txt")')
    const cmd = fx.commands.at(-1)![1]
    expect(cmd.kind === 'prompt' && cmd.text.startsWith('dictated from the phone\n\n📎 Attached from the phone:')).toBe(true)
  })

  test('🎙 records, the Mac\'s text lands in the box, and ↑ sends it', async () => {
    await phone.openSession('Docs Site')
    expect(await phone.page.getAttribute('.composer .send', 'aria-label')).toBe('Talk instead of typing')
    await phone.tap('.composer .send')
    await phone.page.waitForSelector('.composer.recording')
    await phone.page.waitForTimeout(600)
    await phone.tap('.composer .send')
    await phone.page.waitForFunction(() => document.querySelector('textarea')!.value === 'dictated from the phone')
    expect(fx.transcribed).toHaveLength(1)
    expect(fx.transcribed[0]!.bytes).toBeGreaterThan(0)
    await phone.tap('.composer .send')
    await phone.page.waitForSelector('.msg.user .bubble:has-text("dictated from the phone")')
    expect(fx.commands).toEqual([['s2', { kind: 'prompt', text: 'dictated from the phone' }]])
  })

  test('tap the session name to rename it: the field has the current name, Save renames it everywhere', async () => {
    await phone.openSession('Docs Site')
    await phone.tap('.session-name')
    await phone.page.waitForSelector('.sheet-panel:has-text("Rename session")')
    expect(await phone.page.inputValue('.rename-input')).toBe('Docs Site')
    // Opens focused with the whole name selected: typing replaces it.
    expect(await phone.page.evaluate(() => { const i = document.querySelector('.rename-input') as HTMLInputElement; return [document.activeElement === i, i.selectionStart, i.selectionEnd] })).toEqual([true, 0, 'Docs Site'.length])
    await phone.page.keyboard.type('Typed over')
    expect(await phone.page.inputValue('.rename-input')).toBe('Typed over')
    expect(await phone.page.evaluate(() => getComputedStyle(document.querySelector('.rename-input')!).fontSize)).toBe('16px')
    await phone.page.fill('.rename-input', '  Docs Site · weekly  ')
    await phone.tap('.sheet-panel .action.selected')
    await phone.page.waitForSelector('.sheet', { state: 'detached' })
    expect(fx.commands.at(-1)).toEqual(['s2', { kind: 'rename', title: 'Docs Site · weekly' }])
    await phone.page.waitForFunction(() => document.querySelector('.session-top .title')!.textContent === 'Docs Site · weekly')
    await phone.tap('.back')
    await phone.page.waitForSelector('.sess-card:has-text("Docs Site · weekly")')
    // Other tests expect the original name.
    fx.registry.applyEvent('s2', { kind: 'state', model: 'anthropic/claude-opus', thinking: 'low', modes: 'none', title: 'Docs Site' })
  })

  test('New starts a fresh session in that terminal and the app follows it; /resume lists the saved sessions and switches to the one tapped', async () => {
    fx.addSession('sw1', 'Switch Desk', 4)
    fx.registry.applyEvent('sw1', { kind: 'turn_done', summary: '', fullText: '', costUsd: 0, durationMs: 0 })
    await phone.page.reload()
    await phone.openSession('Switch Desk')
    const title = () => phone.page.evaluate(() => document.querySelector('.session-top .title')!.textContent)
    // The chip row stays short enough to fit without scrolling; New and Resume live in the Controls sheet.
    expect(await phone.page.$eval('nav.chips', n => n.scrollWidth <= n.clientWidth)).toBe(true)
    await phone.tap('.chips [data-k="mode"]')
    await phone.tap('.sheet-panel .action:has-text("New session")')
    await phone.page.waitForFunction(() => document.querySelector('.session-top .title')!.textContent === 'New session')
    expect(fx.commands.at(-1)).toEqual(['sw1', { kind: 'new_session' }])
    // Asked first: it leaves this conversation (saved, in Resume).
    expect(await phone.page.evaluate(() => (window as unknown as { __confirms: string[] }).__confirms)).toEqual(['Start a new session in this terminal? This conversation stays saved (Resume).'])
    // Typed as in the TUI: the list of saved sessions, when each was last used, and which a terminal has open.
    await phone.openKeyboard()
    await phone.page.keyboard.type('/resume')
    await phone.tap('.composer .send')
    await phone.page.waitForSelector('.sheet-panel:has-text("Resume a session") .resume-item')
    expect(fx.commands.at(-1)).toEqual(['sw1-new', { kind: 'list_sessions' }])
    expect(await phone.page.inputValue('.composer textarea')).toBe('')
    const rows = await phone.page.$$eval('.resume-item', els => els.map(e => [e.querySelector('.resume-title')!.textContent, e.querySelector('.resume-when')!.textContent]))
    expect(rows[0]).toEqual(['Payments retry bug', '2h ago'])
    expect(rows[1]![0]).toBe('Atlas Desk')
    expect(rows[1]![1]).toEndWith(' · open on the Mac')
    await phone.tap('.resume-item:has-text("Payments retry bug")')
    await phone.page.waitForSelector('.msg:has-text("Back in Payments retry bug.")')
    expect(await title()).toBe('Payments retry bug')
    expect(fx.commands.at(-1)).toEqual(['sw1-new', { kind: 'resume_session', sessionId: 'saved-1' }])
    expect(await phone.page.locator('.sheet').count()).toBe(0)
    // Idle and open nowhere else: resuming asked nothing more.
    expect(await phone.page.evaluate(() => (window as unknown as { __confirms: string[] }).__confirms)).toHaveLength(1)
  })

  test('the message box: text on a full-width row on top, ⌄ + and ↑ on a row below, empty or with several lines', async () => {
    await phone.openSession('Atlas Desk')
    await phone.openKeyboard()
    const layout = async () => {
      const box = await phone.page.evaluate(() => {
        const r = (s: string) => document.querySelector(s)!.getBoundingClientRect()
        const t = r('.composer textarea'), hide = r('.composer .kbd-hide'), plus = r('.composer .attach'), send = r('.composer .send'), box = r('.composer')
        return { textLeft: t.left - box.left, textWidth: t.width, boxWidth: box.width, below: [hide, plus, send].every(b => b.top >= t.bottom - 1), sendRight: box.right - send.right }
      })
      expect(box.below).toBe(true)
      expect(box.textLeft).toBeLessThan(20)
      expect(box.textWidth).toBeGreaterThan(box.boxWidth - 40)
      expect(box.sendRight).toBeLessThan(16)
    }
    await layout()
    await phone.page.keyboard.type('1- no\n2- yes\n3- yes')
    await layout()
    await phone.tap('.composer .send')
    await phone.page.waitForFunction(() => document.querySelector('textarea')!.value === '')
    await layout()
  })

  test('a long dictation opens the box to show its lines, like typed text', async () => {
    const long = 'One of my friends just recommended something on Apify. I will look at it tomorrow, so please write down what it does, what it costs, and whether it fits the job search bot.'
    fx.speech.text = long
    try {
      await phone.openSession('Docs Site')
      await phone.tap('.composer .send')
      await phone.page.waitForSelector('.composer.recording')
      await phone.page.waitForTimeout(400)
      await phone.tap('.composer .send')
      await phone.page.waitForFunction(t => document.querySelector('textarea')!.value === t, long)
      const box = await phone.page.evaluate(() => {
        const t = document.querySelector('textarea')!
        return { height: t.getBoundingClientRect().height, needed: t.scrollHeight }
      })
      // Several lines tall, and either all of it shows or it is at the 120px cap and scrolls.
      expect(box.height).toBeGreaterThan(60)
      expect(box.needed - box.height <= 1 || box.height === 120).toBe(true)
    } finally {
      fx.speech.text = 'dictated from the phone'
    }
  })

  test('the session info sheet opens and closes', async () => {
    await phone.openSession('Atlas Desk')
    await phone.tap('button.info')
    await phone.page.waitForSelector('.sheet-panel:has-text("Session info")')
    await phone.settle()
    await phone.tap('.close-sheet')
    await phone.page.waitForSelector('.sheet', { state: 'detached' })
  })

  test('swipe right in a session goes back to the list; a short drag or an up-down scroll stays', async () => {
    await phone.openSession('Atlas Desk')
    // Scrolling the chat (mostly vertical) is not a back swipe.
    await phone.swipe(120, 300, 160, 600, 250)
    await phone.settle()
    expect(await phone.visible('.composer textarea')).toBe(true)
    // A short sideways drag springs back.
    await phone.swipe(60, 400, 110, 402, 300)
    await phone.settle()
    expect(await phone.visible('.composer textarea')).toBe(true)
    expect(await phone.page.evaluate(() => Array.from(document.getElementById('app')!.children).every(p => !(p as HTMLElement).style.transform))).toBe(true)
    // Past a third of the screen: back to the sessions.
    await phone.swipe(40, 400, 300, 410, 300)
    await phone.page.waitForSelector('.sess-card')
    expect(await phone.page.locator('.composer').count()).toBe(0)
  })

  test('swipe left on an offline session removes it from the list; live sessions do not move', async () => {
    fx.addSession('s9', 'Old Session', 2)
    fx.registry.disconnect('s9')
    await phone.page.reload()
    await phone.page.waitForSelector('.sess-card:has-text("Old Session")')
    const box = async (title: string) => (await phone.page.locator(`.sess-card:has-text("${title}")`).boundingBox())!
    const live = await box('Atlas Desk')
    await phone.swipe(live.x + live.width - 30, live.y + live.height / 2, live.x + 40, live.y + live.height / 2 + 4, 250)
    await phone.settle()
    expect(await phone.page.locator('.sess-card:has-text("Atlas Desk")').count()).toBe(1)
    const old = await box('Old Session')
    await phone.swipe(old.x + old.width - 30, old.y + old.height / 2, old.x + 40, old.y + old.height / 2 + 4, 250)
    await phone.page.waitForSelector('.sess-card:has-text("Old Session")', { state: 'detached' })
    expect(fx.registry.get('s9')).toBeUndefined()
    // It stays gone after the next refresh, and nothing opened.
    await phone.page.waitForTimeout(2800)
    expect(await phone.page.locator('.sess-card:has-text("Old Session")').count()).toBe(0)
    expect(await phone.page.locator('.composer').count()).toBe(0)
  })

  test('swipe down on an open sheet closes it; a small pull springs back', async () => {
    await phone.openSession('Atlas Desk')
    await phone.tap('button.info')
    await phone.page.waitForSelector('.sheet-panel:has-text("Session info")')
    await phone.settle()
    const top = await phone.page.evaluate(() => document.querySelector('.sheet-panel')!.getBoundingClientRect().top)
    await phone.swipe(195, top + 20, 195, top + 45, 300)
    await phone.settle()
    expect(await phone.page.locator('.sheet').count()).toBe(1)
    expect(await phone.page.evaluate(() => (document.querySelector('.sheet-panel') as HTMLElement).style.transform)).toBe('')
    await phone.swipe(195, top + 20, 195, top + 320, 250)
    await phone.page.waitForSelector('.sheet', { state: 'detached' })
    // The session is still open underneath.
    expect(await phone.visible('.composer textarea')).toBe(true)
  })

  test('a tool row opens to show its command and output', async () => {
    await phone.openSession('Atlas Desk')
    await phone.page.evaluate(() => { document.querySelector('.session-scroller')!.scrollTop = 0 })
    await phone.tap('.msg.tool summary')
    await phone.page.waitForSelector('.msg.tool:has-text("CrashLoopBackOff")')
  })

  test('a running subagent shows its name and what it is doing, in the strip and the Subagents sheet', async () => {
    fx.registry.applyEvent('s2', { kind: 'subagent', agent: {
      id: 'ProdS1FixCheck', name: 'task', parentId: 'Main', model: 'openai-codex/gpt-6-luna', status: 'running',
      activity: 'bash kubectl get pods', intent: 'Inspect production deployments, runs, and Prefect logs', startedAt: Date.now(), endedAt: null,
    } })
    await phone.openSession('Docs Site')
    expect(await phone.page.textContent('.agent-strip-now')).toBe('ProdS1FixCheck: Inspect production deployments, runs, and Prefect logs')
    await phone.tap('.agent-strip')
    await phone.page.waitForSelector('.sheet-panel .subagent')
    expect(await phone.page.textContent('.subagent .subagent-name b')).toBe('ProdS1FixCheck')
    expect(await phone.page.textContent('.subagent .subagent-intent')).toBe('Inspect production deployments, runs, and Prefect logs')
    expect(await phone.page.textContent('.subagent .subagent-activity')).toBe('$ bash kubectl get pods')
  })

  test('back to the list and into another session', async () => {
    await phone.openSession('Atlas Desk')
    await phone.tap('button.back')
    await phone.page.waitForSelector('.sess-card')
    await phone.openSession('Docs Site')
    expect(await phone.page.textContent('.session-name .title')).toBe('Docs Site')
  })

  test('the list shows the Mac like TG Pro: CPU and GPU temperature (hot in red), load, power, memory, battery', async () => {
    await phone.page.waitForSelector('.mac-strip .mac-item')
    // Each reading says what it is: an icon alone was read as something else (memory as disk).
    expect(await phone.page.locator('.mac-strip .mac-item').allTextContents()).toEqual(['96°CPU temp', '64°GPU temp', '22%CPU load', '6.7 WPower', '79%RAM used', '80%Plugged in'])
    expect(await phone.page.$$eval('.mac-strip .mac-icon', els => els.map(e => e.className.replace('mac-icon i-', '')))).toEqual(['cpu', 'gpu', 'load', 'power', 'memory', 'charging'])
    expect(await phone.page.getAttribute('.mac-strip .mac-item:first-child', 'aria-label')).toBe('CPU temperature 96°')
    expect(await phone.page.getAttribute('.mac-strip .mac-item:first-child', 'class')).toContain('t-red')
    expect(await phone.page.getAttribute('.mac-strip .mac-item:nth-child(2)', 'class')).toContain('t-quiet')
  })

  test('the usage row on the list opens the Usage screen: each account, its limits, pace and reset; refresh asks again', async () => {
    await phone.page.waitForSelector('.usage-strip .us-item')
    expect(await phone.page.locator('.usage-strip .us-item').allTextContents()).toEqual(['Claude82%', 'Codex20%'])
    // Claude's 5-hour limit is spent faster than time passes: the row says so in amber.
    expect(await phone.page.getAttribute('.usage-strip .us-item:first-child', 'class')).toContain('t-amber')
    await phone.tap('.usage-strip')
    await phone.page.waitForSelector('.u-card')
    const claude = phone.page.locator('.u-card').nth(0)
    expect(await claude.locator('.u-name').textContent()).toBe('Claude')
    expect(await claude.locator('.u-badge').textContent()).toBe('2 saved resets')
    expect(await claude.locator('.u-lname').allTextContents()).toEqual(['5-hour', 'Weekly'])
    expect(await claude.locator('.u-pct').allTextContents()).toEqual(['82%', '31%'])
    expect(await claude.locator('.u-reset').first().textContent()).toBe('resets in 1h')
    expect(await claude.locator('.u-pace').first().textContent()).toBe('At this pace it runs out in 53m, 7m before the reset')
    // The time line sits four fifths along the 5-hour bar (4 of 5 hours gone).
    expect(Number((await claude.locator('.u-now').first().getAttribute('style'))!.match(/[\d.]+/)![0])).toBeCloseTo(80, 0)
    expect(await claude.locator('.u-trend i').count()).toBeGreaterThan(0)
    const codex = phone.page.locator('.u-card').nth(1)
    expect(await codex.locator('.u-name').textContent()).toBe('CodexPlus')
    // On pace needs no words, only running out early does.
    expect(await codex.locator('.u-pace').count()).toBe(0)
    expect(await codex.locator('.u-mark').textContent()).toBe('Co')
    expect(await claude.locator('.u-mark').textContent()).toBe('Cl')
    const off = phone.page.locator('.u-card.s-off:has-text("work@example.com")')
    expect(await off.locator('.u-switch').getAttribute('aria-checked')).toBe('false')
    expect(await off.locator('.u-note').textContent()).toContain('manually disabled by user')
    expect(await off.locator('.u-pct').textContent()).toBe('64%')
    const calls = fx.usageCalls.length
    await phone.tap('.usage-refresh')
    for (let i = 0; i < 40 && !fx.usageCalls.slice(calls).includes(true); i++) await phone.page.waitForTimeout(50)
    expect(fx.usageCalls.slice(calls)).toContain(true)
    await phone.tap('button.back')
    await phone.page.waitForSelector('.sess-card')
  })

  test('the switch on a Usage card turns an account on, and off again after a confirm naming it', async () => {
    await phone.page.waitForSelector('.usage-strip')
    await phone.tap('.usage-strip')
    await phone.page.waitForSelector('.u-card.s-off:has-text("work@example.com")')
    // Turning on needs no confirm: it slides at once and the card comes back with the account's numbers.
    await phone.tap('.u-card.s-off:has-text("work@example.com") .u-switch')
    await phone.page.waitForSelector('.u-card.s-off:has-text("work@example.com")', { state: 'detached' })
    expect(fx.switches).toEqual([[17, true]])
    expect(await phone.page.evaluate(() => (window as unknown as { __confirms?: string[] }).__confirms)).toBeUndefined()
    const work = phone.page.locator('.u-card:has-text("work@example.com")')
    expect(await work.locator('.u-switch').getAttribute('aria-checked')).toBe('true')
    expect(await phone.page.textContent('#toast')).toBe('Claude · work turned on')
    // Turning off asks first; saying no changes nothing.
    await phone.page.evaluate(() => { (window as unknown as { __confirmAnswer: boolean }).__confirmAnswer = false })
    await phone.tap('.u-card:has-text("work@example.com") .u-switch')
    await phone.page.waitForTimeout(200)
    expect(fx.switches).toHaveLength(1)
    expect(await phone.page.evaluate(() => (window as unknown as { __confirms: string[] }).__confirms)).toEqual([
      'Turn off Claude · work (work@example.com)? OMP sessions stop using it until you turn it back on.',
    ])
    await phone.page.evaluate(() => { (window as unknown as { __confirmAnswer: boolean }).__confirmAnswer = true })
    await phone.tap('.u-card:has-text("work@example.com") .u-switch')
    await phone.page.waitForSelector('.u-card.s-off:has-text("work@example.com")')
    expect(fx.switches).toEqual([[17, true], [17, false]])
    // A switch the Mac refuses slides back and says why.
    await phone.tap('.u-card[data-provider="openai-codex"] .u-switch')
    await phone.page.waitForSelector('#toast:has-text("only the work account switches")')
    expect(await phone.page.locator('.u-card[data-provider="openai-codex"] .u-switch').getAttribute('aria-checked')).toBe('true')
    // Turned on, but its login is dead and OMP turns it straight back off: it slides back, says why, and stays off.
    await phone.tap('.u-card:has-text("old@example.com") .u-switch')
    await phone.page.waitForSelector('#toast:has-text("its sign-in expired, so OMP turned it off again; run omp login anthropic on the Mac")')
    // After the slide back, the card is rebuilt with the switch locked until you sign in again.
    await phone.page.waitForSelector('.u-card:has-text("old@example.com") .u-switch:disabled')
    const old = phone.page.locator('.u-card:has-text("old@example.com")')
    expect(await old.locator('.u-switch').getAttribute('aria-checked')).toBe('false')
    expect(await old.locator('.u-note').first().textContent()).toContain('Its sign-in expired. On the Mac, run omp login anthropic.')
  })

  test('with two Claude accounts and Codex, the usage row is three even tiles in one row, each saying whose it is', async () => {
    const limit = (used: number) => ({ id: 'x:5h', name: '5-hour', durationMs: 5 * 3_600_000, used, resetsAt: Date.now() + 3_600_000, status: 'ok', trend: [], trendSpanMs: 86_400_000 })
    const account = (provider: string, name: string, email: string, used: number) =>
      ({ provider, name, email, plan: null, state: 'live', note: null, asOf: Date.now(), id: 1, enabled: true, needsLogin: false, savedResets: 0, limits: [limit(used)] })
    const usage = { generatedAt: Date.now(), accounts: [
      account('anthropic', 'Claude', 'alex@example.com', 0.07),
      account('anthropic', 'Claude', 'sam@example.org', 0.25),
      account('openai-codex', 'Codex', 'alex@example.com', 0.03),
    ] }
    await phone.page.route('**/api/usage', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(usage) }))
    await phone.page.reload()
    await phone.page.waitForSelector('.usage-strip .us-item')
    const tiles = await phone.page.$$eval('.usage-strip .us-item', els => els.map(e => {
      const r = e.getBoundingClientRect()
      return { text: Array.from(e.children, c => c.textContent).filter(Boolean).join(' '), top: Math.round(r.top), width: Math.round(r.width), clipped: e.scrollWidth > e.clientWidth }
    }))
    expect(tiles.map(t => t.text)).toEqual(['Claude7% alex', 'Claude25% sam', 'Codex3%'])
    expect(new Set(tiles.map(t => t.top)).size).toBe(1)
    expect(Math.max(...tiles.map(t => t.width)) - Math.min(...tiles.map(t => t.width))).toBeLessThanOrEqual(1)
    expect(tiles.some(t => t.clipped)).toBe(false)
    // The bars line up across the row, Codex's too (it has no "whose" line).
    expect(new Set(await phone.page.$$eval('.usage-strip .us-bar', els => els.map(e => Math.round(e.getBoundingClientRect().top)))).size).toBe(1)
    await phone.page.unroute('**/api/usage')
  })

  test('a ```mermaid block in a reply is drawn (left-to-right flowcharts top to bottom); other code stays code', async () => {
    fx.addSession('s7', 'Diagrams', 3)
    fx.registry.applyEvent('s7', { kind: 'assistant_message', text: 'So the flow is:\n\n```mermaid\nflowchart LR\n  Dev --> GL[GitLab]\n```\n\n```bash\necho hi\n```' })
    // Mermaid itself comes from jsDelivr; here a stand-in that echoes what it was asked to draw.
    await phone.page.route('https://cdn.jsdelivr.net/npm/mermaid@*/dist/mermaid.min.js', r => r.fulfill({ contentType: 'text/javascript', body: `
      window.mermaid = { initialize() {}, async render(id, src) {
        return { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><text y="20">' + src.split('\\n')[0] + '</text></svg>' } } }` }))
    await phone.page.reload()
    await phone.openSession('Diagrams')
    await phone.page.waitForSelector('.md-diagram.drawn svg')
    expect(await phone.page.textContent('.md-diagram svg text')).toBe('flowchart TD')
    expect(await phone.page.locator('.md-diagram pre').count()).toBe(0)
    expect(await phone.page.textContent('.msg.agent >> nth=-1 >> pre.md-code')).toBe('echo hi')
    await phone.page.unroute('https://cdn.jsdelivr.net/npm/mermaid@*/dist/mermaid.min.js')
  })

  test('an <img> or ![](…) in a reply shows the picture from the Mac; a missing one says so', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'romp-e2e-img-'))
    mkdirSync(join(dir, 'docs'))
    // A 2×1 PNG.
    writeFileSync(join(dir, 'docs', 'designer-mockup.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP8z8DwnwEIGAEAFgQB/9mAwoUAAAAASUVORK5CYII=', 'base64'))
    fx.registry.connect({ sessionId: 's8', title: 'Pictures', cwd: dir, model: 'anthropic/claude-opus', thinking: 'low' })
    for (let n = 1; n <= 4; n++) fx.registry.applyEvent('s8', { kind: 'assistant_message', text: `Reply ${n}` })
    fx.registry.applyEvent('s8', { kind: 'assistant_message', text: '**1. Mockup**\n\n<img src="docs/designer-mockup.png" alt="Designer plugin mockup" width="100%">\n\n![old](docs/gone.png)' })
    await phone.page.reload()
    await phone.openSession('Pictures')
    await phone.page.waitForFunction(() => (document.querySelector('.md-img[alt="Designer plugin mockup"]') as HTMLImageElement | null)?.naturalWidth === 2)
    expect(await phone.page.locator('.msg.agent:has-text("<img")').count()).toBe(0)
    await phone.page.waitForSelector('.md-img-missing')
    expect(await phone.page.textContent('.md-img-missing')).toBe('🖼 old: not found on the Mac')
  })

  test('a message sent while the agent works waits "Queued" after the chat until the agent reads it, then joins the chat', async () => {
    fx.registry.connect({ sessionId: 's9', title: 'Queue', cwd: '/work/queue', model: 'anthropic/claude-opus', thinking: 'low' })
    for (let n = 1; n <= 4; n++) fx.registry.applyEvent('s9', { kind: 'assistant_message', text: `Reply ${n}` })
    fx.registry.applyEvent('s9', { kind: 'run_start', at: Date.now() })
    fx.registry.applyEvent('s9', { kind: 'tool_start', toolCallId: 't1', toolName: 'bash', summary: 'sleep 60', detail: '' })
    await phone.page.reload()
    await phone.openSession('Queue')
    await phone.openKeyboard()
    await phone.page.keyboard.type('also check the logs')
    await phone.tap('.composer .send')
    // Typed on the Mac while it works: queued too.
    fx.registry.applyEvent('s9', { kind: 'queue', items: ['also check the logs', 'and the metrics'] })
    await phone.page.waitForFunction(() => document.querySelectorAll('.msg.user.queued').length === 2)
    const order = () => phone.page.$$eval('.chat > .msg', els => els.map(e => e.className.replace('msg ', '') + ':' + (e.querySelector('.bubble')?.textContent ?? e.textContent)))
    expect((await order()).slice(-3)).toEqual(['user queued:also check the logs', 'user queued:and the metrics', 'live:$ bash sleep 60'])
    expect(await phone.page.locator('.msg.user.pending').count()).toBe(0)
    expect(await phone.page.textContent('.msg.user.queued .msg-status')).toBe('Queued · the agent has not read it yet')

    // The agent reads the first at its next step: it joins the chat there; the other still waits.
    fx.registry.applyEvent('s9', { kind: 'tool_end', toolCallId: 't1', toolName: 'bash', isError: false, output: '' })
    fx.registry.applyEvent('s9', { kind: 'user_message', text: 'also check the logs' })
    fx.registry.applyEvent('s9', { kind: 'queue', items: ['and the metrics'] })
    fx.registry.applyEvent('s9', { kind: 'assistant_message', text: 'Logs are clean.' })
    await phone.page.waitForFunction(() => document.querySelectorAll('.msg.user.queued').length === 1)
    expect((await order()).slice(-4)).toEqual(['user:also check the logs', 'agent:Logs are clean.', 'user queued:and the metrics', 'live:Thinking…'])

    // The run is stopped before the agent reads it: it leaves the queue with a note.
    fx.registry.applyEvent('s9', { kind: 'queue', items: [], unsent: ['and the metrics'] })
    await phone.page.waitForFunction(() => document.querySelectorAll('.msg.user.queued').length === 0)
    expect(await phone.page.textContent('.msg.note.error')).toBe('Not sent: the run stopped before the agent read “and the metrics”')
  })

  test('/btw in the message box asks a side question: an answer card, no message to the agent', async () => {
    fx.registry.connect({ sessionId: 's10', title: 'Btw', cwd: '/work/btw', model: 'anthropic/claude-opus', thinking: 'low' })
    for (let n = 1; n <= 4; n++) fx.registry.applyEvent('s10', { kind: 'assistant_message', text: `Reply ${n}` })
    fx.registry.applyEvent('s10', { kind: 'run_start', at: Date.now() })
    await phone.page.reload()
    await phone.openSession('Btw')
    await phone.openKeyboard()
    await phone.page.keyboard.type('/btw what is the ticket for PR 1057?')
    await phone.tap('.composer .send')
    await phone.page.waitForSelector('.msg.btw .btw-wait')
    expect(await phone.page.textContent('.msg.btw .btw-q')).toBe('what is the ticket for PR 1057?')
    await phone.page.waitForSelector('.msg.btw .md strong')
    expect(await phone.page.textContent('.msg.btw .md')).toBe('It is BOX-12.')
    expect(fx.commands).toEqual([['s10', { kind: 'btw', text: 'what is the ticket for PR 1057?' }]])
    expect(await phone.page.locator('.msg.user, .msg.user.queued').count()).toBe(0)
    expect(await phone.page.inputValue('.composer textarea')).toBe('')

    // A bare /btw asks for the question and sends nothing.
    await phone.page.keyboard.type('/btw')
    await phone.tap('.composer .send')
    await phone.page.waitForTimeout(200)
    expect(fx.commands.length).toBe(1)
    expect(await phone.page.inputValue('.composer textarea')).toBe('/btw')
  })

  test('the btw chip opens a side-question box: Ask closes it and the answer card appears; nothing goes to the agent', async () => {
    fx.registry.connect({ sessionId: 's12', title: 'Btw chip', cwd: '/work/btw2', model: 'anthropic/claude-opus', thinking: 'low' })
    for (let n = 1; n <= 4; n++) fx.registry.applyEvent('s12', { kind: 'assistant_message', text: `Reply ${n}` })
    fx.registry.applyEvent('s12', { kind: 'run_start', at: Date.now() })
    await phone.page.reload()
    await phone.openSession('Btw chip')
    await phone.tap('nav.chips [data-k="btw"]')
    await phone.page.waitForSelector('.sheet .btw-input')
    expect(await phone.page.evaluate(() => document.activeElement?.className)).toBe('btw-input')
    expect(await phone.page.textContent('.sheet .palette-head strong')).toBe('Side question (btw)')
    // An empty question is refused and the box stays.
    await phone.tap('.sheet .btw-ask')
    expect(await phone.page.textContent('#toast')).toBe('Type your question first')
    await phone.page.keyboard.type('who reviewed the PR?')
    await phone.tap('.sheet .btw-ask')
    await phone.page.waitForSelector('.sheet', { state: 'detached' })
    await phone.page.waitForSelector('.msg.btw .md strong')
    expect(await phone.page.textContent('.msg.btw .btw-q')).toBe('who reviewed the PR?')
    expect(fx.commands).toEqual([['s12', { kind: 'btw', text: 'who reviewed the PR?' }]])
    expect(await phone.page.locator('.msg.user').count()).toBe(0)
  })

  test('chat text is selectable despite Telegram iOS\'s injected user-select:none; buttons are not; no copy buttons', async () => {
    fx.registry.connect({ sessionId: 's11', title: 'Selecting', cwd: '/work/copy', model: 'anthropic/claude-opus', thinking: 'low' })
    for (let n = 1; n <= 12; n++) fx.registry.applyEvent('s11', { kind: 'assistant_message', text: `Reply ${n}` })
    fx.registry.applyEvent('s11', { kind: 'assistant_message', text: 'Run **this**:\n\n```\nmake deploy\n```\n\nDocs: https://example.com/docs' })
    await phone.page.reload()
    await phone.openSession('Selecting')
    const select = (sel: string) => phone.page.evaluate(s => getComputedStyle(document.querySelector(s)!).webkitUserSelect, sel)
    // The fixture injects Telegram's style, as Telegram for iOS does: it reaches the page.
    expect(await select('nav.chips .chip')).toBe('none')
    const last = '.msg.agent:last-of-type'
    for (const part of [`${last} .md`, `${last} strong`, `${last} pre code`, '.msg.agent:first-of-type .md p'])
      expect([part, await select(part)]).toEqual([part, 'text'])
    expect(await phone.page.locator('.copy-btn').count()).toBe(0)

    // A link: selecting it gave only its text, so holding it copies the address; a tap still opens it.
    expect(await select(`${last} a`)).toBe('none')
    await phone.page.evaluate(() => {
      const w = window as unknown as { __copied: string[]; __opened: string[]; Telegram: { WebApp: { openLink: (u: string) => void } } }
      w.__copied = []
      w.__opened = []
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => { w.__copied.push(t) } } })
      w.Telegram.WebApp.openLink = u => { w.__opened.push(u) }
    })
    const seen = () => phone.page.evaluate(() => { const w = window as unknown as { __copied: string[]; __opened: string[] }; return { copied: w.__copied, opened: w.__opened } })
    await phone.press(`${last} a`, 600)
    // iOS sends a click after the long press too (Chrome does not): it must not open the link.
    await phone.page.evaluate(s => document.querySelector(s)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })), `${last} a`)
    await phone.page.waitForTimeout(200)
    expect(await seen()).toEqual({ copied: ['https://example.com/docs'], opened: [] })
    expect(await phone.page.textContent('#toast')).toBe('🔗 Link copied')
    await phone.tap(`${last} a`)
    await phone.page.waitForTimeout(200)
    expect(await seen()).toEqual({ copied: ['https://example.com/docs'], opened: ['https://example.com/docs'] })

    // Text selected in a reply: dragging right moves the selection handles; the chat stays open.
    await phone.page.evaluate(() => {
      const p = document.querySelectorAll('.msg.agent .md')[1]!
      const r = document.createRange()
      r.selectNodeContents(p)
      getSelection()!.removeAllRanges()
      getSelection()!.addRange(r)
    })
    await phone.swipe(40, 300, 320, 300)
    await phone.page.waitForTimeout(300)
    expect(await phone.visible('.composer textarea')).toBe(true)
    expect(await phone.page.evaluate(() => String(getSelection()))).toContain('Reply 2')

    // iOS paints its own selection in Telegram's white tint (invisible): the app draws a blue one over the text.
    await phone.page.evaluate(() => {
      const strong = document.querySelector('.msg.agent:last-of-type strong')!
      const r = document.createRange()
      r.setStart(strong.previousSibling!, 1)
      r.setEnd(strong.firstChild!, 2)
      getSelection()!.removeAllRanges()
      getSelection()!.addRange(r)
    })
    // (The earlier "Reply 2" selection had one mark: wait for this one's two.)
    await phone.page.waitForFunction(() => document.querySelectorAll('.sel-layer .sel-mark').length === 2)
    expect(await phone.page.locator('.sel-layer .sel-bar').count()).toBe(2)
    expect(await phone.page.locator('.sel-layer .sel-knob').count()).toBe(2)
    const marks = await phone.page.evaluate(() => {
      const box = (el: Element) => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) } }
      const range = getSelection()!.getRangeAt(0).getBoundingClientRect()
      return { marks: Array.from(document.querySelectorAll('.sel-layer .sel-mark'), box), range: { left: Math.round(range.left), right: Math.round(range.right) }, bars: Array.from(document.querySelectorAll('.sel-layer .sel-bar'), box) }
    })
    // "un " and "th": one mark per text node, together exactly the selected span; bars at its two ends.
    expect(marks.marks.length).toBe(2)
    expect(marks.marks[0]!.left).toBe(marks.range.left)
    expect(marks.marks[1]!.right).toBe(marks.range.right)
    expect(marks.bars.map(b => b.left + 1)).toEqual([marks.range.left, marks.range.right])
    // Scrolling moves the marks with the text; clearing the selection removes them.
    const before = marks.marks[0]!.top
    await phone.page.evaluate(() => { document.querySelector('.scroller')!.scrollTop -= 40 })
    await phone.page.waitForFunction(t => Math.round(document.querySelector('.sel-layer .sel-mark')?.getBoundingClientRect().top ?? -1) !== t, before)
    await phone.page.evaluate(() => getSelection()!.removeAllRanges())
    await phone.page.waitForFunction(() => document.querySelectorAll('.sel-layer > *').length === 0)
  })

  test('tapping a picture opens it full screen: pinch zooms, double-tap zooms in and out, a drag down closes', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="#3b82c4"/></svg>').toString('base64')
    fx.registry.connect({ sessionId: 's13', title: 'Viewer', cwd: '/work/viewer', model: 'anthropic/claude-opus', thinking: 'low' })
    for (let n = 1; n <= 4; n++) fx.registry.applyEvent('s13', { kind: 'assistant_message', text: `Reply ${n}` })
    fx.registry.applyEvent('s13', { kind: 'assistant_message', text: `The chart:\n\n![Redis KEYS watch](data:image/svg+xml;base64,${svg})` })
    await phone.page.reload()
    await phone.openSession('Viewer')
    await phone.tap('.md-img')
    await phone.page.waitForSelector('.viewer .viewer-img')
    const scale = () => phone.page.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector('.viewer-img')!).transform).a)
    const cdp = await phone.context.newCDPSession(phone.page)
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: { x: number; y: number }[]) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points })
    // Pinch out from 80px apart to 240px apart: 3×.
    await touch('touchStart', [{ x: 155, y: 422 }, { x: 235, y: 422 }])
    for (let i = 1; i <= 8; i++) await touch('touchMove', [{ x: 155 - 10 * i, y: 422 }, { x: 235 + 10 * i, y: 422 }])
    await touch('touchEnd', [])
    expect(Math.round((await scale()) * 10) / 10).toBe(3)
    // Double-tap: back to normal size; again: 2.5×.
    const tapAt = async (x: number, y: number) => { await touch('touchStart', [{ x, y }]); await touch('touchEnd', []) }
    const doubleTap = async () => { await tapAt(195, 422); await Bun.sleep(80); await tapAt(195, 422); await Bun.sleep(300) }
    await doubleTap()
    expect(await scale()).toBe(1)
    await doubleTap()
    expect(await scale()).toBe(2.5)
    await doubleTap()
    // At normal size a drag down closes it.
    await touch('touchStart', [{ x: 195, y: 300 }])
    for (let i = 1; i <= 8; i++) await touch('touchMove', [{ x: 195, y: 300 + 25 * i }])
    await touch('touchEnd', [])
    await cdp.detach()
    await phone.page.waitForSelector('.viewer', { state: 'detached' })
    // ✕ closes it too.
    await phone.tap('.md-img')
    await phone.page.waitForSelector('.viewer .viewer-close')
    await phone.tap('.viewer-close')
    await phone.page.waitForSelector('.viewer', { state: 'detached' })
  })
})
