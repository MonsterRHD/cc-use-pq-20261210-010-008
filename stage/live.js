import { bounded, checkRevision, requireThat, wording } from '../rehearsal/rules.js';

import {
  approveCaption, currentSwapView, findTicket, pullCaption, resolveNow, swapRecords,
} from './caption-swap.js';
import { pendingTurnaround } from './turnarounds.js';

export function blankStage() {
  return { revision: 0, version: null, state: 'idle', cursor: 0, active: null, started: null,
    lastAt: 0, cue: null, pauseStart: null, pausedFor: 0, trail: [], captionSwaps: [] };
}

const transitions = {
  start(run, item, at) {
    requireThat(run.state === 'live' && !run.active && item, 'state', '先结束当前节目，再通知下一组上场', 409);
    run.active = item.id;
    run.started = at;
    run.cue = 0;
    run.pausedFor = 0;
  },
  caption(run, item, at, input) {
    requireThat(run.state === 'live' && run.active, 'state', '只有正在演出的节目可以发字幕', 409);
    const index = bounded(input.cue, '字幕序号', 0, item.cues.length - 1);
    requireThat(index === run.cue + 1, 'cue_order', '按台本顺序发送下一段字幕', 409);
    requireThat(at >= run.started + run.pausedFor + item.cues[index].at,
      'cue_early', '该字幕尚未到台本标注的出场秒数', 409);
    run.cue = index;
  },
  withdraw(run, item, at, input) {
    requireThat(run.state === 'live' || run.state === 'paused', 'state',
      '只有正在演出或暂停的节目可以撤下字幕', 409);
    const cue = bounded(input.cue, '字幕序号', 0, item.cues.length - 1);
    requireThat(cue === run.cue, 'swap_target', '只能撤下投影当前显示的这一段字幕', 409);
    pullCaption(run, item, cue, at, input.memo);
  },
  replace(run, item, at, input) {
    requireThat(run.state === 'live' || run.state === 'paused', 'state',
      '只有正在演出或暂停的节目可以确认替代句', 409);
    const cue = bounded(input.cue, '字幕序号', 0, item.cues.length - 1);
    requireThat(cue === run.cue, 'swap_target', '替代句只能确认到投影当前显示的这一段', 409);
    const ticket = findTicket(run, item.id, cue);
    approveCaption(run, ticket, at, input.text, input.basis ?? input.memo);
  },
  pause(run, _item, at) {
    requireThat(run.state === 'live' && run.active, 'state', '当前没有可暂停的节目', 409);
    run.state = 'paused';
    run.pauseStart = at;
  },
  resume(run, _item, at) {
    requireThat(run.state === 'paused', 'state', '舞台尚未暂停', 409);
    run.state = 'live';
    run.pausedFor += at - run.pauseStart;
    run.pauseStart = null;
  },
  finish(run) {
    requireThat(run.state === 'live' && run.active, 'state', '当前没有可退场的节目', 409);
    run.active = null;
    run.cue = null;
    run.cursor++;
  },
  skip(run, item) {
    requireThat(run.state === 'live' && !run.active && item, 'state', '只有尚未上场的节目可以跳过', 409);
    run.cursor++;
  },
  close(run, item) {
    requireThat(run.state === 'live' && !run.active && !item, 'state', '还有节目或舞台操作未处理', 409);
    run.state = 'done';
  },
};

const event = {
  start: 'started', caption: 'caption', withdraw: 'caption_pulled', replace: 'caption_replaced',
  pause: 'paused', resume: 'resumed', finish: 'finished', skip: 'skipped', close: 'closed',
};

export function operate(prior, edition, input) {
  checkRevision(input.revision, prior.revision);
  const at = bounded(input.at, '现场秒数', prior.lastAt, 86400);
  const memo = wording(input.memo, '现场说明', 120);
  input = { ...input, memo };
  const run = structuredClone(prior);
  if (!Array.isArray(run.captionSwaps)) run.captionSwaps = [];
  const item = edition.cards[run.cursor];
  if (input.action === 'open') {
    requireThat(prior.state === 'idle', 'state', '本场演出已开场', 409);
    checkRevision(input.version, edition.version);
    run.state = 'live';
    run.version = edition.version;
    run.opened = at;
  } else {
    requireThat(run.version === edition.version, 'edition', '当前场次使用另一版台本', 409);
    requireThat(Object.hasOwn(transitions, input.action), 'operation', '不识别该场控动作');
    if (input.action !== 'close') requireThat(item, 'state', '当前没有待处理节目', 409);
    if (item) requireThat(input.card === item.id, 'card_changed', '现场节目已变更，请核对当前舞台', 409);
    transitions[input.action](run, item, at, input);
  }
  run.revision++;
  run.lastAt = at;
  const relevant = !['open', 'close'].includes(input.action);
  run.trail.push({
    revision: run.revision, kind: event[input.action] ?? 'opened', at, memo, state: run.state,
    card: relevant ? item.id : null,
    cue: ['start', 'caption', 'withdraw', 'replace'].includes(input.action) ? run.cue : null,
  });
  return run;
}

export function screen(run, edition) {
  const now = resolveNow(run, edition);
  return {
    revision: run.revision,
    state: run.state, edition: edition?.version ?? null,
    now: now ? { title: now.title, caption: now.caption, kind: now.kind } : null,
    next: edition?.cards[run.cursor + (run.active ? 1 : 0)]?.title ?? null,
  };
}

export function desk(run, edition) {
  const { trail, ...compact } = run;
  return {
    ...compact, title: edition?.title ?? '',
    latestVersion: edition?.version ?? null,
    current: edition?.cards[run.cursor] ?? null,
    currentSwap: currentSwapView(run, edition),
    swapRecords: edition ? swapRecords(run, edition) : [],
    turnaround: edition ? pendingTurnaround(run, edition) : null,
    completedCount: trail.filter(entry => entry.kind === 'finished').length,
    skippedCount: trail.filter(entry => entry.kind === 'skipped').length,
  };
}
