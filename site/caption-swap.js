import { teams, timecode } from '../rehearsal/fixtures.js';
import { write } from './client.js';
import { button, card, el, field, notice, submit, table } from './ui.js';

const statusLabel = { pending: '已撤下 · 等待替代确认', approved: '替代句已确认并公放' };

function showError(feedback, context, message) {
  const refresh = button('读取当前舞台');
  refresh.addEventListener('click', () => context.reload());
  feedback.replaceChildren(notice(message, true), refresh);
}

// 当前公放段的撤换办理：所有提交都带 revision 与钉死的 card/cue，
// 服务端会再次核对它就是舞台当前段，防止落到已开场的另一队。
function currentBlock(view, context, feedback) {
  const current = view.currentSwap;
  if (!current) return null;
  const ticket = current.ticket;
  const status = ticket?.status ?? 'signed';
  const section = el('section', {
    class: 'swap-card',
    'data-swap-status': status,
    'aria-label': '当前字幕撤换办理',
  });
  const pin = el('p', { class: 'swap-pin' },
    el('strong', {}, current.card + ' · ' + current.title),
    ' · ' + (teams[current.team] ?? current.team),
    ' · 第 ' + current.cueNo + ' 段（台本 ' + timecode(current.signedAt ?? 0) + '）');
  section.append(pin,
    el('p', { class: 'swap-original' }, '当前签发句：' + (current.signedText ?? '—')));

  if (status === 'signed') {
    const reason = el('input', { name: 'reason', maxlength: '120', required: true,
      placeholder: '例如：教师裁定该句不再继续公开' });
    const at = el('input', { name: 'at', type: 'number', min: '0', max: '86400',
      value: String(view.lastAt), required: true });
    const commit = button('撤下当前字幕', 'submit');
    const form = el('form', {},
      el('div', { class: 'grid' },
        field('撤下说明（写入经办记录）', reason),
        field('撤下秒数', at)),
      commit);
    submit(form, commit, async values => {
      try {
        await write('operate', {
          revision: view.revision, action: 'withdraw',
          at: Number(values.get('at')), memo: values.get('reason'),
          card: current.card, cue: current.cue,
        });
        if (!context.signal.aborted) await context.reload();
      } catch (err) {
        if (!context.signal.aborted) showError(feedback, context, err.message);
      }
    });
    section.append(notice('撤下后投影立即改为等待确认提示；只影响这一段，下一段仍按顺序发送。'), form);
    return section;
  }

  section.append(el('p', { class: 'swap-state-line' },
    el('span', { class: 'swap-tag ' + status }, statusLabel[status]),
    ' 撤于 ' + timecode(ticket.withdrawnAt) + ' · 说明：' + ticket.reason));

  if (status === 'pending') {
    const replacement = el('input', { name: 'text', maxlength: '100', required: true,
      placeholder: '经确认的替代句（1 至 100 字，长句自动换行）' });
    const basis = el('input', { name: 'basis', maxlength: '120', required: true,
      placeholder: '批准依据，例如：教研组长依据教师现场裁定确认' });
    const at = el('input', { name: 'at', type: 'number', min: '0', max: '86400',
      value: String(view.lastAt), required: true });
    const commit = button('确认替代句并公放', 'submit');
    const form = el('form', {},
      el('div', { class: 'grid' },
        field('替代句', replacement),
        field('批准依据（复盘可查）', basis),
        field('批准秒数', at)),
      commit);
    submit(form, commit, async values => {
      const basisText = values.get('basis');
      try {
        await write('operate', {
          revision: view.revision, action: 'replace',
          at: Number(values.get('at')), memo: basisText, basis: basisText,
          card: current.card, cue: current.cue, text: values.get('text'),
        });
        if (!context.signal.aborted) await context.reload();
      } catch (err) {
        if (!context.signal.aborted) showError(feedback, context, err.message);
      }
    });
    section.append(notice('替代句经确认后才会投上当前这一段；未确认前观众看到撤下等待提示。', true), form);
    return section;
  }

  section.append(
    el('p', { class: 'swap-approved-text' }, '已公放替代句：' + ticket.replacement.text),
    el('p', {}, '批准于 ' + timecode(ticket.approvedAt) + ' · 依据：' + ticket.basis),
    notice('原句与第 ' + (view.version ?? '') + ' 版签发材料仍原样留存，可在演出复盘查证。'));
  return section;
}

function recordsTable(view) {
  const records = view.swapRecords ?? [];
  if (!records.length) return null;
  return table('字幕撤换经办',
    ['编号', '节目', '段次', '状态', '原签发句', '撤下时公放', '撤下时间', '撤下说明',
      '替代句', '批准时间', '批准依据'],
    records.map(row => [
      row.id, row.card + ' ' + row.title, '第 ' + row.cueNo + ' 段',
      el('span', { class: 'swap-tag ' + row.status }, statusLabel[row.status]),
      row.signed?.text ?? '—', row.broadcast?.text ?? '—', timecode(row.withdrawnAt), row.reason,
      row.replacement?.text ?? '—',
      row.approvedAt == null ? '—' : timecode(row.approvedAt),
      row.basis ?? '—',
    ]));
}

export function swapPanel(view, context) {
  const current = view.currentSwap;
  const records = view.swapRecords ?? [];
  if (!current && !records.length) return null;
  const feedback = el('div', { class: 'swap-feedback', 'aria-live': 'polite' });
  const children = [
    el('h2', {}, '字幕临场撤换'),
    el('p', { class: 'status' }, '改动按「节目号 + 段次」钉死；节目切换后不会把本节替代词投向另一队。'),
    currentBlock(view, context, feedback),
    records.length ? el('div', { class: 'swap-records' },
      el('h3', {}, '撤换经办记录'), recordsTable(view)) : null,
    feedback,
  ].filter(Boolean);
  return card(...children);
}
