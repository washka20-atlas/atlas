const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const playwright = require('./browser.cjs');

async function fixture(root, temp, count) {
  const file = path.join(temp, count + '.html');
  const template = await fs.readFile(path.join(root, 'examples/live.html'), 'utf8');
  const marker = '<script id="seed" type="application/json">';
  const start = template.indexOf(marker) + marker.length, end = template.indexOf('</script>', start);
  const pkg = JSON.parse(template.slice(start, end));
  for (let i = 3; i < count; ++i) {
    const id = 'screen-' + i, file = id + '.html';
    const title = 'Просмотр ' + i;
    pkg.files[file] = '<title>' + title + '</title><h1>' + title + '</h1><label>Пример <input></label><button data-proto-goto="estimate">Смета</button>';
    pkg.screens.push({ id, file, title, width: 720, height: 480, flow: 'Раздел ' + Math.floor(i / 8) });
  }
  const json = JSON.stringify(pkg).replaceAll('<', '\\u003c');
  await fs.writeFile(file, template.slice(0, start) + json + template.slice(end));
  return pathToFileURL(file).href;
}

async function measure(page) {
  return page.evaluate(async () => {
    const next = () => new Promise(resolve => requestAnimationFrame(resolve));
    const stage = document.querySelector('#stage'), world = document.querySelector('#world');
    const r = stage.getBoundingClientRect();
    const matrix = () => new DOMMatrix(getComputedStyle(world).transform);
    const start = matrix(), timings = [], work = [], response = [];
    let mid;
    let stamp = await next();
    for (let i = 0; i < 36; ++i) {
      const direction = i < 18 ? 1 : -1;
      const input = performance.now();
      for (let j = 0; j < 4; ++j) {
        stage.dispatchEvent(new WheelEvent('wheel', { clientX: r.left + 300, clientY: r.top + 200,
          deltaX: direction * 2, deltaY: direction * 1.25, bubbles: true, cancelable: true }));
      }
      work.push(performance.now() - input);
      const frame = await next();
      response.push(performance.now() - input);
      if (i === 17) mid = matrix();
      timings.push(frame - stamp);
      stamp = frame;
    }
    const end = matrix();
    for (const series of [timings, work, response]) series.sort((a, b) => a - b);
    const percentile = (n, data = timings) => +data[Math.floor(data.length * n)].toFixed(2);
    return { medianMs: percentile(.5), p95Ms: percentile(.95), worstMs: percentile(.999),
      p95WorkMs: percentile(.95, work), p95NextFrameMs: percentile(.95, response),
      mounted: world.querySelectorAll('iframe').length, thumbnails: world.querySelectorAll('.miniature').length,
      dx: +(mid.e - start.e).toFixed(3), dy: +(mid.f - start.f).toFixed(3), zoomRatio: +(mid.a/start.a).toFixed(3),
      drift: Math.hypot(end.e - start.e, end.f - start.f) };
  });
}

async function gestures(page, reduced) {
  const stage = page.locator('#stage'), world = page.locator('#world');
  const matrix = () => world.evaluate(n => {
    const m = new DOMMatrix(getComputedStyle(n).transform);
    return { x: m.e, y: m.f, k: m.a };
  });
  const wheel = async (target, dx, dy, ctrlKey = false) => target.evaluate(async (n, opts) => {
    const r = document.querySelector('#stage').getBoundingClientRect();
    const event = new WheelEvent('wheel', { ...opts, bubbles: true, cancelable: true, clientX: r.left + 240, clientY: r.top + 180 });
    n.dispatchEvent(event);
    await new Promise(resolve => requestAnimationFrame(resolve));
    return event.defaultPrevented;
  }, { deltaX: dx, deltaY: dy, ctrlKey });
  const preview = page.locator('.card[data-id="estimate"] .shield');
  const before = await matrix();
  for (const [target, dx, dy] of [[stage, 13, 0], [stage, 0, 40], [preview, 31.5, 65.5], [preview, -31.5, -65.5]]) {
    const old = await matrix();
    assert.ok(await wheel(target, dx, dy));
    const now = await matrix();
    assert.equal(now.k, old.k, 'Прокрутка сохранила масштаб');
    assert.ok(Math.abs(now.x - old.x + dx) < .02 && Math.abs(now.y - old.y + dy) < .02, JSON.stringify({ old, now, dx, dy }));
  }
  const previous = await matrix();
  await wheel(preview, 0, -25, true);
  const zoomed = await matrix();
  assert.ok(zoomed.k > before.k);
  const anchored = (a, b) => {
    for (const [axis, point] of [['x', 240], ['y', 180]]) {
      assert.ok(Math.abs((point - a[axis]) / a.k - (point - b[axis]) / b.k) < .05, 'Точка под указателем неподвижна');
    }
  };
  anchored(previous, zoomed);
  await stage.evaluate(async n => {
    const r = n.getBoundingClientRect();
    for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 1.5], ['gesturechange', 1.2], ['gestureend', 1.2]]) {
      n.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX: r.left + 240, clientY: r.top + 180 }));
    }
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  const pinched = await matrix();
  assert.ok(Math.abs(pinched.k / zoomed.k - 1.2) < .001, 'Щипок WebKit');
  anchored(zoomed, pinched);
  const interrupted = await page.getByRole('button', { name: 'Смета', exact: true }).evaluate(async button => {
    button.click();
    const world = document.querySelector('#world'), stage = document.querySelector('#stage');
    const flight = world.getAnimations().find(a => a.id === 'atlas-camera');
    if (flight) { flight.pause(); flight.currentTime = 65; }
    const from = new DOMMatrix(getComputedStyle(world).transform);
    stage.dispatchEvent(new WheelEvent('wheel', { deltaX: 8, deltaY: -10, bubbles: true, cancelable: true }));
    await new Promise(resolve => requestAnimationFrame(resolve));
    const to = new DOMMatrix(getComputedStyle(world).transform);
    return { animated: !!flight, remains: world.getAnimations().some(a => a.id === 'atlas-camera'), dx: to.e - from.e, dy: to.f - from.f, dk: to.a - from.a };
  });
  assert.equal(interrupted.animated, !reduced);
  assert.equal(interrupted.remains, false);
  assert.ok(Math.abs(interrupted.dx + 8) < .05 && Math.abs(interrupted.dy - 10) < .05 && Math.abs(interrupted.dk) < .0001, JSON.stringify(interrupted));
}

async function scrollOwnership(page) {
  const estimate = page.locator('.card[data-id="estimate"]'), stage = page.locator('#stage');
  await page.getByRole('button', { name: 'Смета', exact: true }).click();
  await page.evaluate(() => Promise.allSettled(document.getAnimations().map(a => a.finished)));
  const view = () => stage.evaluate(n => n.querySelector('#world').style.transform);
  const zoom = () => page.locator('#zoom').innerText();
  const changed = old => page.waitForFunction(old => document.querySelector('#world').style.transform !== old, old);
  const moveOver = async locator => {
    const r = await locator.boundingBox();
    await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
  };
  const initial = await view(), scale = await zoom();
  await moveOver(estimate.locator('.shield'));
  await page.mouse.wheel(27, 38);
  await changed(initial);
  assert.equal(await zoom(), scale);
  await estimate.locator('.run-inline').click();
  const field = estimate.frameLocator('.live-frame').getByLabel('Количество');
  await field.fill('3');
  const body = estimate.frameLocator('.live-frame').locator('body');
  await body.evaluate(async n => {
    n.style.minHeight = '300vh';
    // Wait for the scrollable surface to be painted before delivering the wheel event.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const fixed = await view();
  await moveOver(estimate.locator('.live-frame'));
  await page.mouse.wheel(0, 120);
  const content = await (await body.elementHandle()).ownerFrame();
  await content.waitForFunction(() => window.scrollY > 0);
  assert.equal(await view(), fixed, 'Живой экран прокрутился без сдвига доски');
  await field.press('Escape');
  await estimate.locator('.run-inline').waitFor();
  await moveOver(estimate.locator('.shield'));
  await page.mouse.wheel(-27, -38);
  await changed(fixed);
  assert.equal(await zoom(), scale);
  assert.equal(await field.inputValue(), '3');
  await page.locator('.menu summary').click();
  await page.getByRole('checkbox', { name: 'Масштабировать колесом' }).check();
  await page.locator('.menu summary').click();
  await moveOver(estimate.locator('.shield'));
  await page.mouse.wheel(0, -80);
  await page.waitForFunction(old => document.querySelector('#zoom').textContent !== old, scale);
  assert.equal(await field.inputValue(), '3');
  console.log('PASS', 'прокрутка прототипа, Esc, продолжение сеанса и режим колеса');
}

(async () => {
  const engine = process.env.ATLAS_ENGINE || 'chromium';
  const root = path.resolve(process.argv[2]?.startsWith('--') ? path.join(__dirname, '..') : process.argv[2] || path.join(__dirname, '..'));
  const baseline = process.argv.includes('--measure-only');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-gestures-'));
  let browser;
  try {
    browser = await playwright[engine].launch({ headless: true, executablePath: process.env.ATLAS_EXECUTABLE || undefined });
    for (const count of [3, 32, 100]) {
      const url = await fixture(root, temp, count);
      for (const reduced of [false, true]) {
        const page = await browser.newPage({locale:'ru-RU', viewport: { width: 1280, height: 800 }, reducedMotion: reduced ? 'reduce' : 'no-preference' });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(url);
        await page.waitForFunction(count => document.querySelectorAll('.card').length === count && !document.documentElement.classList.contains('atlas-loading'), count);
        await page.evaluate(() => Promise.allSettled(document.getAnimations().map(a => a.finished)));
        if (!baseline) await page.waitForFunction(count => document.querySelectorAll('.viewport iframe,.viewport .miniature').length === count, count);
        if (process.env.ATLAS_CAPTURE && !reduced) await page.screenshot({path: path.join(process.env.ATLAS_CAPTURE, engine + '-' + count + '.png')});
        const metrics = await measure(page);
        console.log(JSON.stringify({ engine, version: browser.version(), count, reduced, ...metrics }));
        if (!baseline) {
          assert.ok(metrics.drift < .05, 'Разворот жеста без дрейфа');
          assert.equal(metrics.zoomRatio, 1);
          assert.ok(Math.abs(metrics.dx + 144) < .05 && Math.abs(metrics.dy + 90) < .05);
          await gestures(page, reduced);
          if (count === 3 && !reduced) await scrollOwnership(page);
        }
        assert.deepEqual(errors, []);
        await page.close();
      }
    }
  } finally {
    await browser?.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
