import { requireThat, wording } from '../rehearsal/rules.js';

// 撤下后、替代句经确认前，投影上给观众的固定说明。
// 不含任何原句或待审内容，保证公开接口在等待期只给当前可公放信息。
export const HOLD_CAPTION = '本句已临时撤下，替代字幕正在确认，请稍候';

export function findTicket(run, card, cue) {
  return (run.captionSwaps ?? []).find(ticket => ticket.card === card && ticket.cue === cue) ?? null;
}

function ticketId(run) {
  return 'SW' + String((run.captionSwaps?.length ?? 0) + 1).padStart(2, '0');
}

// 该段字幕最初公放的秒点（取自经办时间线）：
// 第 1 段在节目上场时即显示（started 行携带 cue 0），其余段由 caption 动作发出。
export function broadcastAt(run, card, cue) {
  let at = null;
  for (const row of run.trail) {
    if (row.card !== card || row.cue !== cue) continue;
    if (row.kind === 'caption' || (cue === 0 && row.kind === 'started')) at = row.at;
  }
  return at;
}

// 撤下当前公放段：只登记这一个 (节目, 段次) 位置，原签发内容与实际公放内容都快照留痕。
export function pullCaption(run, item, cueIndex, at, memo) {
  const slot = item.cues[cueIndex];
  requireThat(slot, 'swap_target', '找不到要撤下的字幕段', 422);
  requireThat(!findTicket(run, item.id, cueIndex), 'swap_state',
    '该段字幕已经办理撤换，不能重复撤下', 409);
  const ticket = {
    id: ticketId(run),
    status: 'pending',
    card: item.id,
    cue: cueIndex,
    cueNo: cueIndex + 1,
    signed: { at: slot.at, text: slot.text },
    broadcast: { at: broadcastAt(run, item.id, cueIndex), text: slot.text },
    withdrawnAt: at,
    reason: memo,
    approvedAt: null,
    basis: null,
    replacement: null,
  };
  run.captionSwaps.push(ticket);
  return ticket;
}

// 确认替代句：替代文本与批准依据都进入经办记录，复盘可据此查证。
export function approveCaption(run, ticket, at, text, basis) {
  requireThat(ticket && ticket.status === 'pending', 'swap_state',
    '该段没有等待确认的撤换记录', 409);
  const replacementText = wording(text, '替代字幕', 100);
  const approvalBasis = wording(basis, '批准依据', 120);
  ticket.status = 'approved';
  ticket.approvedAt = at;
  ticket.basis = approvalBasis;
  ticket.replacement = { text: replacementText };
  return ticket;
}

// 投影当前段的唯一合法公开内容。按 run.active + run.cue 定位，
// 任何其他节目/段次的撤换票据都不会在这里命中，杜绝跨队错投。
export function resolveNow(run, edition) {
  const item = run.active && edition.cards.find(card => card.id === run.active);
  if (!item || !Number.isSafeInteger(run.cue) || run.cue < 0) return null;
  const slot = item.cues[run.cue];
  if (!slot) return null;
  const ticket = findTicket(run, item.id, run.cue);
  if (!ticket) return { title: item.title, caption: slot.text, kind: 'signed' };
  if (ticket.status === 'approved') {
    return { title: item.title, caption: ticket.replacement.text, kind: 'replaced' };
  }
  return { title: item.title, caption: HOLD_CAPTION, kind: 'hold' };
}

function ticketView(ticket) {
  return {
    id: ticket.id,
    status: ticket.status,
    card: ticket.card,
    cue: ticket.cue,
    cueNo: ticket.cueNo ?? ticket.cue + 1,
    signed: ticket.signed,
    broadcast: ticket.broadcast,
    withdrawnAt: ticket.withdrawnAt,
    reason: ticket.reason,
    approvedAt: ticket.approvedAt,
    basis: ticket.basis,
    replacement: ticket.replacement,
  };
}

// 场控面板：把改动钉死在当前这一段上，附带原句与办理状态。
export function currentSwapView(run, edition) {
  if (!run.active) return null;
  const item = edition.cards.find(card => card.id === run.active);
  if (!item || !Number.isSafeInteger(run.cue)) return null;
  const slot = item.cues[run.cue] ?? null;
  const ticket = findTicket(run, item.id, run.cue);
  return {
    card: item.id,
    title: item.title,
    team: item.team,
    cue: run.cue,
    cueNo: run.cue + 1,
    signedAt: slot?.at ?? null,
    signedText: slot?.text ?? null,
    ticket: ticket ? ticketView(ticket) : null,
  };
}

// 复盘/场控经办列表：所有撤换票据，补上节目名与段次。
export function swapRecords(run, edition) {
  const cards = new Map(edition.cards.map(card => [card.id, card]));
  return (run.captionSwaps ?? []).map(ticket => {
    const card = cards.get(ticket.card);
    return { ...ticketView(ticket), title: card?.title ?? ticket.card, team: card?.team ?? null };
  });
}
