const {chromium, expect} = require(process.env.PLAYWRIGHT_MODULE)
const fs = require('node:fs')

async function run() {
  const {origin, sid, user, password, texts} = JSON.parse(fs.readFileSync(0, 'utf8'))
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM, args: ['--disable-background-networking']})
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 860}})
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
    const page = await context.newPage()
    const box = page.locator('[data-slot="composer-root"] [contenteditable="true"]').filter({visible: true}).first()
    const frames = []
    page.on('websocket', socket => {
      if (!socket.url().includes('/api/ws?native_dial=browser')) return
      socket.on('framesent', frame => {
        try {
          const parsed = JSON.parse(frame.payload)
          if (parsed.method === 'prompt.submit') frames.push(parsed.params)
        } catch { /* not JSON-RPC */ }
      })
    })
    const signin = await context.request.post(origin + '/auth/password-login', {
      headers: {'Origin': origin, 'Sec-Fetch-Site': 'same-origin'},
      data: {provider: 'basic', username: user, password}
    })
    expect(signin.status()).toBe(200)
    const target = origin + '/#/' + encodeURIComponent(sid)
    await page.goto(target)
    await expect(box).toBeVisible({timeout: 30000})
    const welcome = page.getByRole('button', {name: /get to work/i})
    await welcome.waitFor({state: 'visible', timeout: 8000}).catch(() => undefined)
    if (await welcome.isVisible()) {
      await welcome.click()
      await expect(welcome).toBeHidden({timeout: 12000})
    }
    await expect(page.getByText('LOCAL_ACK_WS_SHARED').first()).toBeVisible({timeout: 30000})
    await box.fill(texts[1])
    await box.press('Enter')
    await expect.poll(() => frames.length, {timeout: 25000}).toBe(1)
    expect(frames[0].session_id).toBe(sid)
    expect(frames[0].surface).toBe('desktop')
    expect(frames[0].text).toBe(texts[1])
    const id = frames[0].submission_id ?? frames[0].input_id
    expect(typeof id).toBe('string')
    console.log(JSON.stringify({submitted: id}))
    await expect(page.getByText(texts[2].split('\n', 1)[0]).first()).toBeVisible({timeout: 60000})
    expect(frames.length).toBe(1)
    console.log('PASS: pinned stock renderer submitted once into the existing chat and showed the backend follow-up')
  } finally {
    await browser.close()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })