import { existsSync } from 'node:fs'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
export const hasChrome = existsSync(CHROME)

export const SCREEN = { width: 390, height: 844 }
/** Height the iPhone keyboard (with its suggestion bar) takes from the app. */
export const KEYBOARD = 336

/**
 * Behaviour of iOS that Chrome does not have, added so the tests fail the way the phone does:
 *
 * 1. The keyboard. Focusing the message box opens it: the app gets KEYBOARD px shorter (the test resizes the viewport
 *    through `__keyboard`); blurring closes it.
 * 2. Lost taps. If the page visibly changes between the start of a tap's synthetic mouse events (mousedown, where the
 *    focus moves) and its click, iOS treats the tap as a hover and never sends the click. Swallowed clicks are counted
 *    in `window.__droppedClicks`.
 * 3. A microphone: getUserMedia returns a 440 Hz tone, recorded by Chrome's real MediaRecorder.
 */
const IOS = `
(() => {
  let open = false
  const sync = () => {
    const want = document.activeElement?.tagName === 'TEXTAREA'
    if (want !== open) { open = want; window.__keyboard(want) }
  }
  document.addEventListener('focusin', () => setTimeout(sync))
  document.addEventListener('focusout', () => setTimeout(sync))
  window.__droppedClicks = 0
  let watching = false
  let changed = false
  // Records reach this callback between events, so remember them here; takeRecords() catches the rest.
  const changes = new MutationObserver(records => { if (watching && records.length) changed = true })
  document.addEventListener('mousedown', () => {
    changes.takeRecords()
    watching = true
    changed = false
    changes.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden', 'style'] })
  }, true)
  document.addEventListener('click', e => {
    if (!watching) return
    const dropped = changed || changes.takeRecords().length > 0
    watching = false
    changes.disconnect()
    if (dropped) { window.__droppedClicks++; e.stopImmediatePropagation(); e.preventDefault() }
  }, true)

  navigator.mediaDevices.getUserMedia = async () => {
    const ctx = new AudioContext(); await ctx.resume()
    const tone = ctx.createOscillator(); const out = ctx.createMediaStreamDestination()
    tone.frequency.value = 440; tone.connect(out); tone.start()
    return out.stream
  }
})()
`

export class Phone {
  private constructor(readonly browser: Browser, readonly context: BrowserContext, readonly page: Page) {}

  static async open(url: string): Promise<Phone> {
    const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] })
    const context = await browser.newContext({ viewport: SCREEN, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
    const page = await context.newPage()
    await page.exposeFunction('__keyboard', (open: boolean) =>
      page.setViewportSize({ width: SCREEN.width, height: open ? SCREEN.height - KEYBOARD : SCREEN.height }))
    await page.addInitScript(IOS)
    await page.goto(url)
    await page.waitForSelector('.sess-card')
    return new Phone(browser, context, page)
  }

  close(): Promise<void> {
    return this.browser.close()
  }

  /**
   * A finger drag from (x1, y1) to (x2, y2) over `ms`, as real touch events (start, moves every ~16 ms, end):
   * what the page's swipe gestures see on an iPhone.
   */
  async swipe(x1: number, y1: number, x2: number, y2: number, ms = 250): Promise<void> {
    const cdp = await this.context.newCDPSession(this.page)
    const steps = Math.max(2, Math.round(ms / 16))
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x1, y: y1 }] })
    for (let i = 1; i <= steps; i++) {
      await Bun.sleep(ms / steps)
      const f = i / steps
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x1 + (x2 - x1) * f, y: y1 + (y2 - y1) * f }] })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await cdp.detach()
  }

  /** A finger held still on the middle of `selector` for `ms`, then lifted (a long press). */
  async press(selector: string, ms = 600): Promise<void> {
    const box = (await this.page.locator(selector).first().boundingBox())!
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    const cdp = await this.context.newCDPSession(this.page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await Bun.sleep(ms)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await cdp.detach()
  }

  /** A finger tap (touch events, then the compatibility mouse events and click Chrome derives from them). */
  tap(selector: string): Promise<void> {
    return this.page.tap(selector)
  }

  async openSession(title: string): Promise<void> {
    await this.tap(`.sess-card:has-text("${title}")`)
    await this.page.waitForSelector('.composer textarea')
    await this.page.waitForFunction(() => document.querySelectorAll('.chat .msg').length > 3)
    await this.settle()
  }

  /** Waits out animations (glides, sheets, fades) and a couple of frames. */
  async settle(): Promise<void> {
    await this.page.waitForTimeout(80)
    await this.page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity))
    await this.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
  }

  async openKeyboard(): Promise<void> {
    await this.tap('.composer textarea')
    await this.page.waitForFunction(h => window.innerHeight === h, SCREEN.height - KEYBOARD)
    await this.settle()
  }

  keyboardOpen(): Promise<boolean> {
    return this.page.evaluate(h => window.innerHeight === h && document.activeElement?.tagName === 'TEXTAREA', SCREEN.height - KEYBOARD)
  }

  droppedClicks(): Promise<number> {
    return this.page.evaluate(() => (window as unknown as { __droppedClicks: number }).__droppedClicks)
  }

  /** Space between the bottom of the last message and the top of the message box. */
  gapAboveComposer(): Promise<number> {
    return this.page.evaluate(() => {
      const rows = document.querySelectorAll('.chat > .msg')
      return Math.round(document.querySelector('.composer')!.getBoundingClientRect().top - rows[rows.length - 1]!.getBoundingClientRect().bottom)
    })
  }

  /** How far the chat is scrolled up from the latest message. */
  distanceFromEnd(): Promise<number> {
    return this.page.evaluate(() => {
      const s = document.querySelector('.session-scroller')!
      return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight)
    })
  }

  visible(selector: string): Promise<boolean> {
    return this.page.locator(selector).first().isVisible()
  }
}
