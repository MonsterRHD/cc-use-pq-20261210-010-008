import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { firstDraft } from '../rehearsal/fixtures.js';
import { seal } from '../rehearsal/plan.js';
import { archive, csv } from '../stage/evidence.js';
import { openLedger } from '../stage/ledger.js';
import { blankStage, desk, operate, screen } from '../stage/live.js';
import { HOLD_CAPTION } from '../stage/caption-swap.js';

const edition = seal(firstDraft(), null, { revision: 1, note: '签发完成' });
const ORIGINAL = '校园书画巡展开始';
const REPLACEMENT = '请改看入口处的合作长卷';
const BASIS = '教研组长依据教师现场裁定确认';

function runAction(run, action, at, changes = {}) {
  return operate(run, edition, {
    revision: run.revision, version: 1, action, at, card: edition.cards[run.cursor]?.id,
    memo: '经办说明', ...changes,
  });
}

function openedOnS01() {
  let run = runAction(blankStage(), 'open', 5, { memo: '开场' });
  run = runAction(run, 'start', 7, { memo: '第一节上场' });
  return run;
}

test('撤下当前公放段后投影只给固定等待提示，原句与说明不进入公开快照', () => {
  const playing = openedOnS01();
  assert.equal(screen(playing, edition).now.caption, ORIGINAL);
  const pulled = runAction(playing, 'withdraw', 20, {
    cue: 0, memo: '教师裁定该句不再继续公开',
  });
  assert.equal(pulled.revision, 3);
  assert.equal(pulled.trail.at(-1).kind, 'caption_pulled');
  assert.equal(pulled.trail.at(-1).card, 'S01');
  assert.equal(pulled.trail.at(-1).cue, 0);
  const ticket = pulled.captionSwaps[0];
  assert.equal(ticket.id, 'SW01');
  assert.equal(ticket.status, 'pending');
  assert.equal(ticket.card, 'S01');
  assert.equal(ticket.cue, 0);
  assert.equal(ticket.signed.text, ORIGINAL);
  assert.equal(ticket.broadcast.text, ORIGINAL);
  assert.equal(ticket.broadcast.at, 7);
  assert.equal(ticket.withdrawnAt, 20);
  assert.equal(ticket.reason, '教师裁定该句不再继续公开');

  const publicView = screen(pulled, edition);
  assert.deepEqual(publicView.now, { title: '纸上行旅', caption: HOLD_CAPTION, kind: 'hold' });
  const wire = JSON.stringify(publicView);
  assert.doesNotMatch(wire, /校园书画巡展开始/);
  assert.doesNotMatch(wire, /教师裁定/);

  const deskView = desk(pulled, edition);
  assert.equal(deskView.currentSwap.card, 'S01');
  assert.equal(deskView.currentSwap.cueNo, 1);
  assert.equal(deskView.currentSwap.ticket.status, 'pending');
  assert.equal(deskView.swapRecords[0].title, '纸上行旅');
  assert.equal(deskView.swapRecords[0].cueNo, 1);
});

test('经确认的替代句才上投影，原签发版与摘要保持不变，重复办理被拒绝', () => {
  let run = openedOnS01();
  run = runAction(run, 'withdraw', 20, { cue: 0, memo: '撤下' });
  run = runAction(run, 'replace', 25, { cue: 0, text: '  ' + REPLACEMENT + '  ', basis: BASIS });
  assert.equal(run.revision, 4);
  assert.equal(run.trail.at(-1).kind, 'caption_replaced');
  assert.equal(run.trail.at(-1).cue, 0);
  const ticket = run.captionSwaps[0];
  assert.equal(ticket.status, 'approved');
  assert.equal(ticket.approvedAt, 25);
  assert.equal(ticket.basis, BASIS);
  assert.equal(ticket.replacement.text, REPLACEMENT);

  const now = screen(run, edition).now;
  assert.equal(now.caption, REPLACEMENT);
  assert.equal(now.kind, 'replaced');
  // 旧签发材料仍是原来的内容和版本。
  assert.equal(edition.version, 1);
  assert.equal(edition.cards[0].cues[0].text, ORIGINAL);
  assert.match(edition.seal, /^[a-f0-9]{64}$/);

  assert.throws(() => runAction(run, 'withdraw', 26, { cue: 0, memo: '再撤' }),
    { code: 'swap_state' });
  assert.throws(() => runAction(run, 'replace', 26, { cue: 0, text: '又一句', basis: '依据' }),
    { code: 'swap_state' });
});

test('撤换不打断顺序：替代确认后下一段字幕照常发送，错位段次被拒', () => {
  let run = openedOnS01();
  run = runAction(run, 'withdraw', 20, { cue: 0, memo: '撤下首段' });
  run = runAction(run, 'replace', 24, { cue: 0, text: REPLACEMENT, basis: BASIS });
  // 第一段槽位仍是 cue 0，顺序发送第二段。
  run = runAction(run, 'caption', 69, { cue: 1, memo: '主持交代参观动线' });
  assert.equal(run.cue, 1);
  assert.equal(screen(run, edition).now.caption, '请在展架前留出通道');
  assert.equal(screen(run, edition).now.kind, 'signed');
  // 当前公放的是第二段，不能再对第一段票据位置发起撤换。
  assert.throws(() => runAction(run, 'withdraw', 70, { cue: 0, memo: '错段' }),
    { code: 'swap_target' });
  // 可以撤下当前第二段并走同样的确认流程。
  run = runAction(run, 'withdraw', 71, { cue: 1, memo: '第二段也撤' });
  assert.equal(screen(run, edition).now.caption, HOLD_CAPTION);
  assert.equal(run.captionSwaps.length, 2);
  run = runAction(run, 'replace', 74, { cue: 1, text: '通道说明改为轻声引导', basis: '现场指挥确认' });
  assert.equal(screen(run, edition).now.caption, '通道说明改为轻声引导');
});

test('节目暂停时允许撤换与确认，恢复后投影读到替代句', () => {
  let run = openedOnS01();
  run = runAction(run, 'pause', 18, { memo: '暂待展架调整' });
  assert.equal(run.state, 'paused');
  const pulled = runAction(run, 'withdraw', 20, { cue: 0, memo: '暂停期间裁定撤下' });
  assert.equal(screen(pulled, edition).now.kind, 'hold');
  assert.throws(() => runAction(pulled, 'withdraw', 21, { cue: 0, memo: '重复' }),
    { code: 'swap_state' });
  const approved = runAction(pulled, 'replace', 22, { cue: 0, text: REPLACEMENT, basis: BASIS });
  assert.equal(screen(approved, edition).now.caption, REPLACEMENT);
  run = runAction(approved, 'resume', 30, { memo: '调整完成' });
  assert.equal(run.state, 'live');
  assert.equal(screen(run, edition).now.caption, REPLACEMENT);
});

test('撤换严格钉在当前节目段：S01 退场、S02 上场后替代词不会错投另一队', () => {
  let run = openedOnS01();
  run = runAction(run, 'withdraw', 20, { cue: 0, memo: 'S01 撤句' });
  run = runAction(run, 'replace', 25, { cue: 0, text: 'S01-ONLY-替代词', basis: BASIS });
  run = runAction(run, 'finish', 96, { memo: '第一节目退场' });
  run = runAction(run, 'start', 112, { card: 'S02', memo: '榆树组第二节上场' });
  assert.equal(run.active, 'S02');
  const now = screen(run, edition).now;
  assert.equal(now.title, '笔下的远山');
  assert.equal(now.caption, '从纸上看山色');
  assert.equal(now.kind, 'signed');
  assert.doesNotMatch(JSON.stringify(now), /S01-ONLY-替代词/);
  const view = desk(run, edition);
  assert.equal(view.currentSwap.card, 'S02');
  assert.equal(view.currentSwap.ticket, null);
  assert.equal(view.swapRecords.length, 1);
  assert.equal(view.swapRecords[0].card, 'S01');
  // 旧节目卡片号的操作被通用 card 钉住机制拒绝。
  assert.throws(() => runAction(run, 'withdraw', 113, { card: 'S01', cue: 0, memo: '迟到操作' }),
    { code: 'card_changed' });
});

test('未批准的撤换随节目切换留在经办记录，复盘与 CSV 可分辨公放、时点和状态', () => {
  let run = openedOnS01();
  run = runAction(run, 'caption', 69, { cue: 1, memo: '发出第二段' });
  run = runAction(run, 'withdraw', 80, { cue: 1, memo: '第二段临时撤下' });
  run = runAction(run, 'finish', 86, { memo: '退场' });
  run = runAction(run, 'skip', 89, { card: 'S02', memo: 'S02 场外讲解' });
  const report = archive(run, edition);
  assert.equal(report.captionSwaps.length, 1);
  const record = report.captionSwaps[0];
  assert.equal(record.card, 'S01');
  assert.equal(record.title, '纸上行旅');
  assert.equal(record.cueNo, 2);
  assert.equal(record.status, 'pending');
  assert.equal(record.signed.text, '请在展架前留出通道');
  assert.equal(record.broadcast.text, '请在展架前留出通道');
  assert.equal(record.broadcast.at, 69);
  assert.equal(record.withdrawnAt, 80);
  assert.equal(record.replacement, null);
  assert.equal(record.basis, null);
  assert.ok(report.events.some(row => row.kind === 'caption' && row.cue === 1));
  assert.ok(report.events.some(row => row.kind === 'caption_pulled' && row.at === 80));

  const document = csv(report);
  assert.match(document, /撤下字幕/);
  assert.match(document, /"SW01","S01","纸上行旅","2","请在展架前留出通道","请在展架前留出通道","80","第二段临时撤下","等待替代确认"/);
  assert.match(document, /操作版本","事件","节目号","字幕编号"/);
});

test('替代文本与依据受长度和可见字符约束，过期 revision 被拒', () => {
  let run = openedOnS01();
  run = runAction(run, 'withdraw', 20, { cue: 0, memo: '撤下' });
  assert.throws(() => runAction(run, 'replace', 21, {
    revision: run.revision - 1, cue: 0, memo: 'x', text: REPLACEMENT, basis: BASIS,
  }), { code: 'stale' });
  assert.throws(() => runAction(run, 'replace', 21, { cue: 0, memo: 'x', text: '字'.repeat(101), basis: BASIS }),
    { code: 'words' });
  assert.throws(() => runAction(run, 'replace', 21, { cue: 0, memo: 'x', text: REPLACEMENT, basis: '   ' }),
    { code: 'words' });
  assert.throws(() => runAction(run, 'withdraw', 21, { cue: 9, memo: '错段' }), { code: 'number' });
});

test('SQLite 持久化撤换票据，重开可读当前公开内容，凭据重放返回同一答复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-swap-'));
  const file = join(dir, 'swap.sqlite3');
  try {
    const book = openLedger(file);
    try {
      assert.equal(book.write('sign', 'sign-swap', { revision: 1, note: '签发' }).answer.version, 1);
      book.write('operate', 'open-swap', { revision: 0, action: 'open', version: 1, at: 5, memo: '开场' });
      book.write('operate', 'start-swap', { revision: 1, action: 'start', card: 'S01', at: 7, memo: '上场' });
      const pulled = book.write('operate', 'pull-swap', {
        revision: 2, action: 'withdraw', at: 20, card: 'S01', cue: 0, memo: '撤句',
      });
      assert.equal(pulled.answer.published.now.kind, 'hold');
      const approved = book.write('operate', 'approve-swap', {
        revision: 3, action: 'replace', at: 25, card: 'S01', cue: 0,
        memo: BASIS, basis: BASIS, text: REPLACEMENT,
      });
      assert.equal(approved.answer.published.now.caption, REPLACEMENT);
      const replay = book.write('operate', 'approve-swap', {
        revision: 3, action: 'replace', at: 25, card: 'S01', cue: 0,
        memo: BASIS, basis: BASIS, text: REPLACEMENT,
      });
      assert.equal(replay.changed, false);
      assert.deepEqual(replay.answer, approved.answer);
    } finally {
      book.close();
    }
    const restored = openLedger(file);
    try {
      assert.equal(restored.screen().now.caption, REPLACEMENT);
      assert.equal(restored.screen().now.kind, 'replaced');
      const report = restored.archive();
      assert.equal(report.captionSwaps.length, 1);
      assert.equal(report.captionSwaps[0].basis, BASIS);
      assert.equal(restored.desk().currentSwap.ticket.status, 'approved');
    } finally {
      restored.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
