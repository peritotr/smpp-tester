// Report section for per-message records (records.js): counts, downloads, duplicate-DLR examples.
// Used by the load test report and by the routing test report (one block per client).
window.RecordsUI = (() => {

  function findings(R, name, t, N) {
    if (!R || R.error) return [];
    const who = name ? name + ': ' : '', F = [];
    if (R.duplicateIds) F.push(['bad', who + t('{n} messages got more than one DLR ({extra} extra DLRs). The list is in the per-message records (Duplicate DLRs).', { n: N(R.duplicateIds), extra: N(R.extraDlrs) })]);
    if (R.statusChanged) F.push(['bad', who + t('{n} messages got a later DLR with another status than the first one.', { n: N(R.statusChanged) })]);
    if (R.doneChanged) F.push(['bad', who + t('{n} messages got a later DLR with another done date than the first one.', { n: N(R.doneChanged) })]);
    if (R.missing) F.push(['warn', who + t('{n} accepted messages got no DLR.', { n: N(R.missing) })]);
    if (R.unmatched) F.push(['warn', who + t('{n} DLRs match no message this client sent.', { n: N(R.unmatched) })]);
    if (!R.duplicateIds && !R.missing && !R.unmatched) F.push(['ok', who + t('Every accepted message got exactly one DLR ({n} DLRs).', { n: N(R.dlrs) })]);
    return F;
  }

  // R: totals.records; title: section heading; esc/t/N/MS from the report
  function section(R, title, h) {
    const { esc, t, N } = h;
    if (!R) return '';
    if (R.error) return `<section><h2>${esc(title)}</h2><p class="err">${esc(t('The records could not be summarised: {msg}', { msg: R.error }))}</p></section>`;
    const rows = [
      [t('Submits sent'), N(R.submits)], [t('Accepted (submit_sm_resp OK)'), N(R.accepted)], [t('DLRs received'), N(R.dlrs)], [t('Distinct receipted_message_id'), N(R.uniqueDlrs)],
      [t('Messages with more than one DLR'), N(R.duplicateIds), R.duplicateIds ? 'err' : ''], [t('Extra DLRs'), N(R.extraDlrs), R.extraDlrs ? 'err' : ''],
      [t('Status changed after first DLR'), R.statusChanged == null ? '—' : N(R.statusChanged), R.statusChanged ? 'err' : ''], [t('Done date changed after first DLR'), R.doneChanged == null ? '—' : N(R.doneChanged), R.doneChanged ? 'err' : ''],
      [t('Accepted without a DLR'), N(R.missing), R.missing ? 'warn' : ''], [t('DLRs matching no submit'), N(R.unmatched), R.unmatched ? 'warn' : ''],
    ];
    // Long messages: DLRs per message (parts with a DLR), and messages where some parts got none
    const M = R.multipart;
    if (M) rows.push(
      [t('Long messages (parts)'), `${N(M.messages)} (${N(M.parts)})`],
      [t('DLRs per message'), Object.entries(M.dlrsPerMessage).sort((a, b) => b[0] - a[0]).map(([k, n]) => t('{k} DLR: {n}', { k, n: N(n) })).join(' · ')],
      [t('Long messages with every part\'s DLR'), N(M.allPartsDlr)],
      [t('Long messages with missing part DLRs'), N(M.someMissing), M.someMissing ? 'warn' : ''],
      [t('Long messages without any DLR'), N(M.noDlr), M.noDlr ? 'warn' : '']);
    const ex = R.examples || [];
    const KINDS = [['submits', t('Submits')], ['dlrs', t('DLRs received')], ['duplicates', t('Duplicate DLRs')], ['missing', t('Submits without a DLR')], ['unmatched', t('DLRs matching no submit')]];
    return `<section><h2>${esc(title)}</h2>
      <div class="grid2"><table class="kv"><tbody>${rows.map(r => `<tr><td>${esc(r[0])}</td><td class="n ${r[2] || ''}">${r[1]}</td></tr>`).join('')}</tbody></table>
      <div><p class="note">${esc(t('Every submit (with the message_id from submit_sm_resp) and every DLR this client received, one row each, with UTC times in ms, session, ids, stat, err, dates and addresses. Test id: {run}', { run: R.run }))}</p>
      <div class="rec-dl no-print">${KINDS.map(([k, l]) => `<button data-run="${esc(R.run)}" data-kind="${k}">${esc(l)} ↓</button>`).join(' ')}</div></div></div>
      ${ex.length ? `<h3>${esc(t('Messages with more than one DLR (first {n})', { n: ex.length }))}</h3><div class="scroll"><table><thead><tr><th>receipted_message_id</th><th class="n">DLR</th><th>${esc(t('Arrivals (UTC)'))}</th><th>stat</th><th>${esc(t('Done date'))}</th><th>${esc(t('Session'))}</th><th>${esc(t('Submitted (UTC)'))}</th><th>${esc(t('Recipient'))}</th></tr></thead><tbody>
        ${ex.map(x => `<tr><td class="mono">${esc(x.id)}</td><td class="n err">${x.n}</td><td class="mono">${x.at.map(esc).join('<br>')}</td><td class="mono ${x.statusChanged ? 'err' : ''}">${x.stat.map(esc).join('<br>')}</td><td class="mono ${x.doneChanged ? 'err' : ''}">${(x.done || []).map(esc).join('<br>')}</td><td class="mono">${x.sess.map(esc).join('<br>')}</td><td class="mono">${esc(x.sent || '—')}</td><td class="mono">${esc(x.dst || '—')}</td></tr>`).join('')}
      </tbody></table></div>` : ''}
    </section>`;
  }

  // Failed submits by result (T: totals with fails, failures, disconnects, reconnects); shown even without per-message records
  function failures(T, title, h) {
    const { esc, t, N } = h;
    const F = T && T.fails ? Object.entries(T.fails).filter(([, v]) => v) : [];
    if (!F.length && !(T && T.disconnects)) return '';
    const order = k => k === 'timeout' ? 0 : k === 'session_closed' ? 1 : k === 'late_resp' ? 2 : k === 'ok_after_retry' ? 4 : 3;
    F.sort((a, b) => order(a[0]) - order(b[0]) || b[1] - a[1]);
    const note = {
      timeout: t('no submit_sm_resp within the response limit while the session stayed bound'),
      session_closed: t('the session closed before a submit_sm_resp came; the platform may or may not have read it'),
      late_resp: t('submit_sm_resp came after the response limit (also counted as timeout); message_id is in the CSV'),
      ok_after_retry: t('throttled first, accepted on a later attempt (not a failure; attempts and message_id are in the CSV)'),
    };
    const fr = T.failures;
    return `<section><h2>${esc(title)}</h2><div class="grid2"><table class="kv"><tbody>
      ${F.map(([k, v]) => `<tr><td><span class="mono">${esc(k)}</span>${note[k] ? `<br><span class="muted">${esc(note[k])}</span>` : ''}</td><td class="n ${k === 'ok_after_retry' ? 'ok' : k === 'late_resp' ? 'warn' : 'err'}">${N(v)}</td></tr>`).join('')}
      <tr><td>${esc(t('Session disconnects / reconnects'))}</td><td class="n ${T.disconnects ? 'err' : ''}">${N(T.disconnects || 0)} / ${N(T.reconnects || 0)}</td></tr>
    </tbody></table><div><p class="note">${esc(t('One row per failed submit: UTC send time, session and bind, sequence number, client ref, recipient, result, command_status, response time, message_id, attempts and first send time. Throttled submits get one row with their final outcome.'))}</p>
      ${fr && fr.rows ? `<div class="rec-dl no-print"><button data-run="${esc(fr.run)}" data-kind="failures">${esc(t('Failed submits'))} ↓</button></div>` : ''}</div></div></section>`;
  }

  // Download buttons (call after the HTML is in the page)
  function wire() {
    document.querySelectorAll('.rec-dl button').forEach(b => b.onclick = () => {
      const run = b.dataset.run, kind = b.dataset.kind;
      if (api.recordsSave && !api.web) return api.recordsSave(run, kind);
      const a = document.createElement('a'); a.href = `/records?run=${encodeURIComponent(run)}&kind=${kind}`; a.download = `${run}-${kind}.csv`; document.body.appendChild(a); a.click(); a.remove();
    });
  }
  return { section, findings, failures, wire };
})();
