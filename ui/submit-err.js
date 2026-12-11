// Controls for the vendor's submit_sm_resp errors (simulator and routing vendors), and the per-status counts
window.SubmitErr = (() => {
  const t = (s, p) => I18N.t(s, p);
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const OPTS = [['0', 'OK'], ['0x08', 'SYSERR 0x08'], ['0x14', 'MSGQFUL 0x14'], ['0x58', 'THROTTLED 0x58'], ['0x45', 'SUBMITFAIL 0x45'], ['custom', 'custom']];
  const NAMES = { '0x00000000': 'OK', '0x00000008': 'SYSERR', '0x00000014': 'MSGQFUL', '0x00000058': 'THROTTLED', '0x00000045': 'SUBMITFAIL', '0x00000004': 'INVBNDSTS' };
  const hex8 = n => '0x' + (n >>> 0).toString(16).padStart(8, '0');
  const norm = s => { const v = parseInt(String(s).replace(/^0x/i, ''), 16); return Number.isInteger(v) ? v : NaN; };

  // e: { status, pct, firstN } or null
  function html(e) {
    const st = e && e.status != null ? (typeof e.status === 'number' ? e.status : norm(e.status)) : 0;
    const known = OPTS.find(([v]) => v !== 'custom' && norm(v) === st);
    const sel = known ? known[0] : 'custom';
    return `<span class="se">
      <select data-se="status">${OPTS.map(([v, l]) => `<option value="${v}" ${v === sel ? 'selected' : ''}>${l === 'custom' ? esc(t('custom (hex)')) : l}</option>`).join('')}</select>
      <input data-se="hex" class="w-s" placeholder="0x…" value="${sel === 'custom' ? esc(hex8(st)) : ''}" style="width:90px;${sel === 'custom' ? '' : 'display:none'}" spellcheck="false">
      <label title="${esc(t('Share of submit_sm that get this status (100 = all)'))}"><input data-se="pct" type="number" min="0" max="100" step="any" value="${e ? e.pct || 0 : 0}" style="width:64px"> %</label>
      <label title="${esc(t('Only the next N submit_sm get this status, then every submit is accepted (0 = use the %)'))}">${esc(t('first N'))} <input data-se="firstN" type="number" min="0" value="${e ? e.firstN || 0 : 0}" style="width:72px"></label>
      <button class="small" data-se="apply">${esc(t('Apply'))}</button></span>`;
  }
  // Show the hex field only for "custom"
  document.addEventListener('change', ev => {
    const s = ev.target.closest && ev.target.closest('select[data-se="status"]'); if (!s) return;
    const h = s.parentElement.querySelector('[data-se="hex"]'); h.style.display = s.value === 'custom' ? '' : 'none';
  });
  function read(root) {
    const q = k => root.querySelector(`[data-se="${k}"]`);
    const sv = q('status').value, status = sv === 'custom' ? norm(q('hex').value) : norm(sv);
    const pct = Math.max(0, Math.min(100, Number(q('pct').value) || 0)), firstN = Math.max(0, Math.floor(Number(q('firstN').value) || 0));
    if (!Number.isInteger(status)) return { error: t('Enter the status as hex, e.g. 0x0000000B') };
    if (!status || (!pct && !firstN)) return null;
    return { status: hex8(status), pct, firstN };
  }
  const label = e => { if (!e) return t('off: every submit accepted'); const s = typeof e.status === 'number' ? hex8(e.status) : e.status; return e.firstN ? t('{s} for the next {n} submits', { s, n: e.firstN }) : t('{s} for {p}% of submits', { s, p: e.pct }); };
  const shortHex = k => '0x' + k.replace(/^0x0*/, '').padStart(2, '0');
  // { '0x00000000': n, … } → "OK 1,234 · SYSERR 0x08 56"
  function counts(r) {
    const E = Object.entries(r || {}).filter(([, n]) => n).sort((a, b) => parseInt(a[0], 16) - parseInt(b[0], 16));
    if (!E.length) return '—';
    return E.map(([k, n]) => `${NAMES[k] ? NAMES[k] + (k === '0x00000000' ? '' : ' ' + shortHex(k)) : shortHex(k)} ${Math.round(n).toLocaleString(I18N.locale)}`).join(' · ');
  }
  return { html, read, label, counts };
})();
