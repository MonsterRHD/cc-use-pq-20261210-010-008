import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stageServer } from '../stage/http.js';
import { HOLD_CAPTION } from '../stage/caption-swap.js';
import { launch, observe } from './browser.js';

async function ready(page, title) {
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
  await page.locator('main[aria-busy=false]').waitFor();
}

async function navigate(page, title) {
  await page.getByRole('navigation').getByRole('link', { name: title, exact: true }).click();
  await ready(page, title === '场控' ? '现场场控' : title);
}

async function operation(page, action, second, memo, version) {
  await page.getByLabel('现场动作').selectOption(action);
  await page.getByLabel('现场秒数').fill(String(second));
  await page.getByLabel('现场说明').fill(memo);
  await page.getByRole('button', { name: '登记场控' }).click();
  await page.locator('[data-revision="' + version + '"]').waitFor();
  await ready(page, '现场场控');
}

async function screenState(page, state, caption) {
  await page.locator('.projector [data-state="' + state + '"]').waitFor();
  if (caption !== undefined) {
    await page.waitForFunction(expected => document.querySelector('.caption')?.textContent === expected, caption);
  }
}

async function boot(mode) {
  const server = stageServer({ root: resolve('dist', mode) });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }),
  };
}

async function call(origin, path, payload) {
  const response = await fetch(origin + '/api/' + path, payload && {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Stage-Operation': randomUUID() },
    body: JSON.stringify(payload),
  });
  return { code: response.status, body: await response.json() };
}

async function getJSON(origin, path) {
  const response = await fetch(origin + path);
  return { status: response.status, body: await response.json() };
}

// 临场撤换连续核验：同一句正在公放时完成撤下与确认替代，
// 再做投影离线/同页恢复与清缓存新开；390px 真实 Chromium 下
// 恢复窗口的脚本+接口线路传输不得超过 12 KiB，长替代句不得造成横向溢出。
const SWAP_BUDGET = 12 * 1024;
const SWAP_ORIGINAL = '校园书画巡展开始';
const SWAP_LONG = '经确认替代句：' + '长'.repeat(52) + 'a'.repeat(36);
const SWAP_BASIS = '教研组长现场确认，依据教师撤换裁定记录 008';
const SWAP_REASON = '教师裁定该句不再继续公开';

async function swapScenario(browser, mode) {
  const local = await boot(mode);
  const deskObs = await observe(browser, false);
  const tvObs = await observe(browser, true);
  const desk = deskObs.page;
  const screen = tvObs.page;
  const metrics = { budget: SWAP_BUDGET, longChars: SWAP_LONG.length };
  try {
    const sign = await call(local.origin, 'write/sign', { revision: 1, note: '临场撤换核验签发' });
    assert.equal(sign.code, 201);
    const open = await call(local.origin, 'write/operate', {
      revision: 0, action: 'open', version: 1, at: 5, memo: '开场',
    });
    assert.equal(open.code, 201);
    const start = await call(local.origin, 'write/operate', {
      revision: open.body.revision, action: 'start', card: 'S01', at: 7, memo: '第一节上场',
    });
    assert.equal(start.code, 201);
    assert.equal(start.body.revision, 2);

    await tvObs.phase('连续核验·同句正在公放', async () => {
      await screen.goto(local.origin + '/screen');
      await screenState(screen, 'live', SWAP_ORIGINAL);
    }, true);

    await desk.goto(local.origin + '/#desk');
    await ready(desk, '现场场控');
    await desk.locator('[data-swap-status="signed"]').waitFor();
    const pin = await desk.locator('.swap-pin').first().innerText();
    assert.match(pin, /S01/);
    assert.match(pin, /纸上行旅/);
    assert.match(pin, /第 1 段/);
    assert.equal(await desk.locator('.swap-original').innerText(), '当前签发句：' + SWAP_ORIGINAL);

    // 1) 场控撤下当前这一段（UI 办理，秒数 20）。
    const signedCard = desk.locator('[data-swap-status="signed"]');
    await signedCard.getByLabel(/撤下说明/).fill(SWAP_REASON);
    await signedCard.getByLabel('撤下秒数').fill('20');
    await signedCard.getByRole('button', { name: '撤下当前字幕' }).click();
    await desk.locator('[data-swap-status="pending"]').waitFor();

    await screenState(screen, 'live', HOLD_CAPTION);
    await screen.locator('.caption.caption-hold').waitFor();
    assert.equal(await screen.locator('.caption').textContent(), HOLD_CAPTION);
    const pendingWire = await getJSON(local.origin, '/api/screen');
    assert.equal(pendingWire.body.now.kind, 'hold');
    assert.doesNotMatch(JSON.stringify(pendingWire.body), new RegExp(SWAP_ORIGINAL));
    assert.doesNotMatch(JSON.stringify(pendingWire.body), /教师裁定/);

    // 2) 准备并确认经批准的长替代句（秒数 25），同一槽位立即合法显示。
    const pendingCard = desk.locator('[data-swap-status="pending"]');
    await pendingCard.getByLabel('替代句').fill(SWAP_LONG);
    await pendingCard.getByLabel(/批准依据/).fill(SWAP_BASIS);
    await pendingCard.getByLabel('批准秒数').fill('25');
    await pendingCard.getByRole('button', { name: '确认替代句并公放' }).click();
    await desk.locator('[data-swap-status="approved"]').waitFor();

    await tvObs.phase('长替代句·390 宽零横向溢出', async () => {
      await screenState(screen, 'live', SWAP_LONG);
    });
    const layout = tvObs.lastPhase();
    assert.equal(layout.overflow, false, '长替代句阶段检测到横向溢出');
    const box = await screen.evaluate(() => {
      const caption = document.querySelector('.caption');
      const rect = caption.getBoundingClientRect();
      return { doc: document.documentElement.scrollWidth, inner: window.innerWidth,
        captionWidth: Math.round(rect.width), captionScroll: caption.scrollWidth };
    });
    assert.ok(box.doc <= box.inner, 'document 横向溢出: ' + JSON.stringify(box));
    assert.ok(box.captionScroll <= box.captionWidth + 1, '字幕段内部横向溢出: ' + JSON.stringify(box));
    metrics.longLayout = box;

    const approvedWire = await getJSON(local.origin, '/api/screen');
    assert.equal(approvedWire.body.now.caption, SWAP_LONG);
    assert.doesNotMatch(JSON.stringify(approvedWire.body), /教研组长/);

    // 3) 投影离线：清屏并出现中断提示；恢复后同页轮询首次合法显示即替代句。
    await tvObs.offline(true);
    await screen.getByRole('alert').waitFor();
    assert.equal(await screen.locator('.caption').textContent(), '');
    await tvObs.phase('网络恢复到替代句首次合法显示', async () => {
      await tvObs.offline(false);
      await screenState(screen, 'live', SWAP_LONG);
    });
    const recovery = tvObs.lastPhase();
    metrics.recoveryTransfer = recovery.scripts.transfer + recovery.data.transfer;
    metrics.recovery = { overflow: recovery.overflow,
      scripts: recovery.scripts.transfer, api: recovery.data.transfer, elapsed: recovery.elapsed };
    assert.ok(metrics.recoveryTransfer <= SWAP_BUDGET,
      '恢复窗口脚本+接口传输 ' + metrics.recoveryTransfer + ' 超过 12 KiB');
    assert.equal(recovery.overflow, false);

    // 4) 普通观众“投影新开”：清缓存后全新加载，仍只得到当前可公放内容；
    //    脚本与接口的线路传输合计同样必须在 12 KiB 内。
    await tvObs.clearCache();
    await tvObs.phase('恢复后投影新开·脚本与接口预算', async () => {
      await screen.goto(local.origin + '/screen');
      await screenState(screen, 'live', SWAP_LONG);
    }, true);
    const reopen = tvObs.lastPhase();
    metrics.reopenTransfer = reopen.scripts.transfer + reopen.data.transfer;
    metrics.reopen = { overflow: reopen.overflow,
      scripts: reopen.scripts.transfer, api: reopen.data.transfer, elapsed: reopen.elapsed,
      scriptItems: reopen.scripts.items.map(row => ({ path: row.path, transfer: row.transfer })) };
    assert.ok(metrics.reopenTransfer <= SWAP_BUDGET,
      '新开窗口脚本+接口传输 ' + metrics.reopenTransfer + ' 超过 12 KiB');
    assert.equal(reopen.overflow, false);
    assert.equal(await screen.locator('.caption').textContent(), SWAP_LONG);

    // 5) 正好切到下一节：S01 退场、S02（另一队）上场，替代词不得错投。
    await operation(desk, 'finish', 96, '第一节撤换后正常退场', 5);
    await operation(desk, 'start', 112, '第二节榆树组上场', 6);
    await screenState(screen, 'live', '从纸上看山色');
    assert.equal(await screen.locator('.projector h1').textContent(), '笔下的远山');
    const nextCaption = await screen.locator('.caption').textContent();
    assert.equal(nextCaption, '从纸上看山色');
    assert.ok(!nextCaption.includes(SWAP_LONG));
    await desk.locator('[data-swap-status="signed"]').waitFor();
    const nextPin = await desk.locator('.swap-pin').first().innerText();
    assert.match(nextPin, /S02/);
    assert.match(nextPin, /笔下的远山/);

    const records = desk.getByRole('table', { name: '字幕撤换经办' });
    await records.waitFor();
    const rowText = await records.getByRole('row').filter({ hasText: 'SW01' }).innerText();
    assert.ok(rowText.includes(SWAP_ORIGINAL), '经办记录缺少原公放句: ' + rowText);
    assert.ok(rowText.includes(SWAP_LONG), '经办记录缺少批准替代句: ' + rowText);
    assert.ok(rowText.includes(SWAP_BASIS), '经办记录缺少批准依据: ' + rowText);
    assert.match(rowText, /00:20/);
    assert.match(rowText, /00:25/);

    // 6) 复盘页面与 CSV 能分辨公放内容、撤下时点与批准依据；旧签发材料原样保留。
    await navigate(desk, '演出复盘');
    const archiveTable = desk.getByRole('table', { name: '字幕撤换经办' });
    await archiveTable.waitFor();
    const archiveRow = await archiveTable.getByRole('row').filter({ hasText: 'SW01' }).innerText();
    assert.ok(archiveRow.includes(SWAP_ORIGINAL));
    assert.ok(archiveRow.includes(SWAP_LONG));
    assert.ok(archiveRow.includes(SWAP_BASIS));
    const csv = await exported(desk);
    assert.ok(csv.includes('撤下字幕'));
    assert.ok(csv.includes('确认替代字幕'));
    assert.ok(csv.includes(SWAP_LONG));
    assert.ok(csv.includes(SWAP_BASIS));
    const edition = await getJSON(local.origin, '/api/edition/1');
    assert.equal(edition.body.cards[0].cues[0].text, SWAP_ORIGINAL);
    const captionsSheet = await getJSON(local.origin, '/api/sheet/1?desk=captions');
    assert.equal(captionsSheet.body.lines[0].cues[0].text, SWAP_ORIGINAL);
    const liveNow = await getJSON(local.origin, '/api/screen');
    assert.equal(liveNow.body.now.caption, '从纸上看山色');

    const tvReport = await tvObs.report();
    const deskReport = await deskObs.report();
    assert.deepEqual(tvReport.errors, []);
    assert.deepEqual(deskReport.errors, []);
    metrics.errors = { tv: tvReport.errors, desk: deskReport.errors };
    return metrics;
  } finally {
    await Promise.all([tvObs.close(), deskObs.close()]);
    await local.close();
  }
}

async function skipRest(origin, revision) {
  for (let number = 3; number <= 6; number++) {
    const result = await call(origin, 'write/operate', {
      revision, action: 'skip', card: 'S0' + number, at: 99 + number, memo: '开场演练结束',
    });
    assert.equal(result.code, 201);
    revision = result.body.revision;
  }
  return revision;
}

async function exported(page) {
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载演出 CSV' }).click();
  const exportFile = await pending;
  assert.equal(exportFile.suggestedFilename(), 'stage-log.csv');
  const buffers = [];
  for await (const chunk of await exportFile.createReadStream()) buffers.push(chunk);
  return Buffer.concat(buffers).toString();
}

async function scenario(browser, mode) {
  const local = await boot(mode);
  const controller = await observe(browser, false);
  const projector = await observe(browser, true);
  const desk = controller.page;
  const screen = projector.page;
  try {
    await projector.phase('投影冷开', async () => {
      await screen.goto(local.origin + '/screen');
      await screenState(screen, 'idle');
    }, true);
    await controller.phase('签发演出本', async () => {
      await desk.goto(local.origin + '/#draft');
      await ready(desk, '节目校核');
      await desk.getByLabel('签发说明').fill('联合走台已核准');
      await desk.getByRole('button', { name: '签发台本' }).click();
      await desk.getByRole('table', { name: '台本签发记录' }).waitFor();
      await desk.getByRole('link', { name: '查看第 1 版走台单' }).click();
      await desk.getByRole('heading', { name: '诗画校园联演走台单' }).waitFor();
      await desk.getByLabel('岗位').selectOption('floor');
      await desk.getByText('第 1 版 · 舞台与换景 · 联合走台已核准').waitFor();
      assert.equal(await desk.getByRole('table', { name: '提示与字幕' }).count(), 0);
      await navigate(desk, '场控');
    }, true);

    await projector.phase('上场、暂停和恢复', () => controller.phase('控场交接', async () => {
      await operation(desk, 'open', 5, '开始联演', 1);
      await operation(desk, 'start', 7, '第一节上台', 2);
      await screenState(screen, 'live', '校园书画巡展开始');
      const late = await call(local.origin, 'write/operate', { revision: 1, card: 'S01', action: 'skip', at: 8, memo: '旧工位操作' });
      assert.equal(late.code, 409);
      await operation(desk, 'pause', 28, '暂待展架调整', 3);
      await screenState(screen, 'paused', '请稍候');
      await operation(desk, 'resume', 45, '展架调整完成', 4);
      await operation(desk, 'caption', 69, '主持交代参观动线', 5);
      await screenState(screen, 'live', '请在展架前留出通道');
    }));

    await projector.phase('断线后恢复当前投影', async () => {
      await projector.offline(true);
      await screen.getByRole('alert').waitFor();
      assert.equal(await screen.locator('.caption').textContent(), '');
      await operation(desk, 'finish', 86, '第一节目退场', 6);
      await operation(desk, 'skip', 89, '展览讲解改为场外', 7);
      await projector.offline(false);
      await screenState(screen, 'live');
      assert.equal(await screen.locator('.caption').textContent(), '');
      assert.match(await screen.locator('.projector').innerText(), /我走过的小路/);
    });
    const last = await skipRest(local.origin, 7);
    await controller.phase('结束后进入现场复盘', async () => {
      await navigate(desk, '节目校核');
      await navigate(desk, '场控');
      await operation(desk, 'close', 110, '演练落幕', last + 1);
      await navigate(desk, '演出复盘');
      const plan = desk.getByRole('table', { name: '计划与实演' });
      assert.match(await plan.getByRole('row').filter({ hasText: '纸上行旅' }).innerText(), /01:02/);
    });
    await screenState(screen, 'done');
    const csv = await controller.phase('展开时间线和原据', async () => {
      await desk.getByRole('button', { name: '展开实演时间线' }).click();
      await desk.locator('canvas').waitFor();
      await desk.getByLabel('筛选节目').selectOption('S01');
      const evidence = desk.getByRole('table', { name: '现场原据' });
      assert.equal(await evidence.getByRole('row').count(), 6);
      const file = await exported(desk);
      assert.match(file, /展览讲解改为场外/);
      assert.doesNotMatch(file, /旧工位操作/);
      return file;
    });
    const tv = await projector.report();
    const staff = await controller.report();
    assert.deepEqual(tv.errors, []);
    assert.deepEqual(staff.errors, []);
    assert.ok(tv.phases.every(phase => !phase.overflow));
    return { tv, staff, evidence: csv };
  } finally {
    await Promise.all([projector.close(), controller.close()]);
    await local.close();
  }
}

const browser = await launch();
try {
  const manifest = JSON.parse(await readFile('dist/split/manifest.json', 'utf8'));
  const split = await scenario(browser, 'split');
  const single = await scenario(browser, 'single');
  assert.equal(split.evidence, single.evidence);
  const small = split.tv.phases[0];
  const whole = single.tv.phases[0];
  assert.deepEqual(small.scripts.items.map(row => row.path), [manifest.entry]);
  assert.ok(small.data.items.every(row => row.path === '/api/screen'));
  assert.ok(small.scripts.body < whole.scripts.body * .6);
  const plot = manifest.parts.find(part => part.sources.includes('site/plot.js')).url;
  assert.ok(split.staff.phases.slice(0, -1).every(phase => !phase.scripts.items.some(row => row.path === plot)));
  assert.ok(split.staff.phases.at(-1).scripts.items.some(row => row.path === plot));
  const swap = await swapScenario(browser, 'split');
  assert.ok(swap.recoveryTransfer <= SWAP_BUDGET);
  assert.ok(swap.reopenTransfer <= SWAP_BUDGET);
  console.log(JSON.stringify({
    chromium: browser.version(),
    projectorCold: { split: small.scripts.body, single: whole.scripts.body,
      splitTransfer: small.scripts.transfer, singleTransfer: whole.scripts.transfer },
    swapContinuity: swap,
    split: { tv: split.tv, staff: split.staff }, single: { tv: single.tv, staff: single.staff },
  }, null, 2));
} finally { await browser.close(); }
