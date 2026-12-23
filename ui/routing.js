// Routing test view: several vendors and clients at once (uses $, val, setVal, esc, t, tm, profiles from renderer.js)
(() => {
  const MAX = 4;
  const fmtN = n => n == null || isNaN(n) ? '—' : Math.round(n).toLocaleString(I18N.locale);
  const VCOLS = [['name', 'w-m'], ['port', 'w-s', 'number'], ['systemId', 'w-m'], ['password', 'w-m', 'password'], ['prefixes', 'w-m'], ['backup', 'w-m'], ['respDelay', 'w-s', 'number'], ['dlrDelay', 'w-s', 'number'], ['failPct', 'w-s', 'number'], ['maxTps', 'w-s', 'number'], ['dupExact', 'w-s', 'number'], ['dupDone', 'w-s', 'number'], ['dupStatus', 'w-s', 'number'], ['dupDelay', 'w-s', 'number']];
  const CCOLS = [['name', 'w-m'], ['profile', 'w-m', 'profile'], ['host', 'w-m'], ['port', 'w-s', 'number'], ['systemId', 'w-m'], ['password', 'w-m', 'password'], ['dst', 'w-l'], ['sessions', 'w-s', 'number'], ['window', 'w-s', 'number'], ['tps', 'w-s', 'number']];
  const newV = i => ({ name: 'Vendor ' + String.fromCharCode(65 + i), port: 2781 + i, systemId: 'vend' + String.fromCharCode(65 + i), password: 'test', prefixes: '', respDelay: 0, dlrDelay: 1000, failPct: 0, maxTps: 0, dupExact: 0, dupDone: 0, dupStatus: 0, dupDelay: 5000 });
  const newC = i => ({ name: 'Client ' + (i + 1), profile: '', host: val('host') || '', port: Number(val('port')) || 2775, systemId: '', password: '', dst: '', sessions: 4, window: 200, tps: 1000 });

  let F = null;
  try { F = JSON.parse(localStorage.getItem('routingForm') || 'null'); } catch {}
  if (!F || !Array.isArray(F.vendors)) F = {
    vendors: [{ ...newV(0), prefixes: '9053' }, { ...newV(1), prefixes: '9054' }],
    clients: [{ ...newC(0), dst: '9053XXXXXXXX:70, 9054XXXXXXXX:30' }, { ...newC(1), dst: '9053XXXXXXXX:30, 9054XXXXXXXX:70' }],
  };
  // 1.12.0 had one duplicate share: it is the exact-duplicate share now
  for (const v of F.vendors) if (v.dupPct != null && v.dupExact == null) { v.dupExact = v.dupPct; delete v.dupPct; }
  // Client passwords are not kept in the browser: they come from the selected profile or are typed in for this session
  const save = () => { try { localStorage.setItem('routingForm', JSON.stringify({ ...F, clients: F.clients.map(c => ({ ...c, password: '' })) })); } catch {} };
  for (const id of ['rtName', 'rtDuration', 'rtRamp', 'rtDlrWait', 'rtDlrIdle', 'rtDlrRespDelay', 'rtDlrRespPct', 'rtText', 'rtEncoding', 'rtMultipart', 'rtSchedule', 'rtValidity', 'rtDlr', 'rtRecord']) { if (F[id] != null) setVal(id, F[id]); $(id).addEventListener('change', () => { F[id] = val(id); save(); }); }

  function cell(row, [k, cls, type], kind) {
    if (type === 'profile') return `<td><select class="${cls}" data-k="${k}"><option value="">—</option>${(typeof profiles !== 'undefined' ? profiles : []).map(p => `<option ${p.name === row.profile ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></td>`;
    return `<td><input class="${cls}" data-k="${k}" type="${type || 'text'}" value="${esc(row[k] ?? '')}" spellcheck="false"${type === 'number' ? ' min="0"' : ''}></td>`;
  }
  function table(kind) {
    const rows = kind === 'v' ? F.vendors : F.clients, cols = kind === 'v' ? VCOLS : CCOLS;
    $(kind === 'v' ? 'rtV' : 'rtC').innerHTML = rows.map((r, i) => `<tr data-i="${i}">${cols.map(c => cell(r, c, kind)).join('')}<td>${rows.length > 1 ? `<button class="ghost small" data-del="${i}" title="${esc(t('Remove'))}">✕</button>` : ''}</td></tr>`).join('');
    $(kind === 'v' ? 'rtAddV' : 'rtAddC').disabled = rows.length >= MAX || running;
    vHint();
  }
  function textInfo() { $('rtTextInfo').textContent = SmsInfo.label(val('rtText') || 'Routing test', val('rtEncoding'), val('rtMultipart'), true); }
  ['rtText', 'rtEncoding', 'rtMultipart'].forEach(id => { $(id).addEventListener('input', textInfo); $(id).addEventListener('change', textInfo); });
  textInfo();
  function render() { table('v'); table('c'); errTable(); setRunning(running); }
  // submit_sm errors per vendor: kept with the vendor (used when the vendors start), Apply also sends it to a running vendor
  function errTable() {
    $('rtErr').innerHTML = F.vendors.map((v, i) => `<tr data-i="${i}"><td class="w-m">${esc(v.name || '')}</td><td>${SubmitErr.html(v.submitErr)}</td><td class="muted small" id="rtErrNow${i}"></td></tr>`).join('');
  }
  function errNow(L) { (L || []).forEach((v, i) => { const el = $('rtErrNow' + i); if (el) el.textContent = t('now') + ': ' + SubmitErr.label(v.submitErr); }); }
  $('rtErr').addEventListener('click', async e => {
    const b = e.target.closest('[data-se="apply"]'); if (!b) return;
    const tr = b.closest('tr'), i = Number(tr.dataset.i), se = SubmitErr.read(tr);
    if (se && se.error) return log(se.error);
    F.vendors[i].submitErr = se; save();
    if (vUp || running) { const r = await api.routingVendorSubmitErr(i, se); if (!r || !r.ok) log(t('{name}: not running; the setting is used when the vendors start', { name: F.vendors[i].name })); }
    else log(t('{name}: the setting is used when the vendors start', { name: F.vendors[i].name }));
  });
  async function vHint() {
    let ips = []; try { ips = await api.ips() || []; } catch {}
    const ip = (ips[0] && ips[0].address) || 'this server';
    $('rtVHint').textContent = t('Add them on your platform as vendors: {list}', { list: F.vendors.map(v => `${v.name} → ${ip}:${v.port} (${v.systemId || '—'})`).join(' · ') });
  }
  for (const kind of ['v', 'c']) {
    const tb = $(kind === 'v' ? 'rtV' : 'rtC'), rows = () => kind === 'v' ? F.vendors : F.clients;
    tb.addEventListener('input', e => {
      const k = e.target.dataset.k, i = Number(e.target.closest('tr').dataset.i); if (!k) return;
      rows()[i][k] = e.target.type === 'number' ? Number(e.target.value) : e.target.value;
      if (kind === 'v') vHint();
      save();
    });
    tb.addEventListener('change', e => {
      if (e.target.dataset.k !== 'profile') return;
      const r = F.clients[Number(e.target.closest('tr').dataset.i)], p = (profiles || []).find(x => x.name === e.target.value);
      r.profile = e.target.value;
      if (p) { r.host = p.host || ''; r.port = Number(p.port) || 2775; r.systemId = p.systemId || ''; r.password = p.password || ''; if (!r.name || /^Client \d$/.test(r.name)) r.name = p.name; }
      save(); table('c');
    });
    tb.addEventListener('click', e => { const d = e.target.dataset.del; if (d == null) return; rows().splice(Number(d), 1); save(); table(kind); });
  }
  $('rtAddV').onclick = () => { if (F.vendors.length < MAX) { F.vendors.push(newV(F.vendors.length)); save(); table('v'); } };
  $('rtAddC').onclick = () => { if (F.clients.length < MAX) { F.clients.push(newC(F.clients.length)); save(); table('c'); } };

  // ---------- Run ----------
  let running = false, reportId = null, vUp = false;
  function setRunning(r) {
    running = r;
    $('rtStart').disabled = r; $('rtStop').disabled = !r;
    document.querySelectorAll('#view-routing .compose input, #view-routing .compose select, #rtV button, #rtC button').forEach(e => e.disabled = r);
    // While the vendors are up their settings are fixed (the platform is bound to them)
    if (vUp) document.querySelectorAll('#rtV input, #rtV button').forEach(e => e.disabled = true);
    if (!r) { $('rtAddV').disabled = vUp || F.vendors.length >= MAX; $('rtAddC').disabled = F.clients.length >= MAX; } else { $('rtAddV').disabled = $('rtAddC').disabled = true; }
    $('rtVendors').disabled = r;
    $('rtVendors').textContent = vUp ? t('Stop vendors') : t('Start vendors');
    $('rtVendors').classList.toggle('primary', !vUp && !r);
    if (r) $('rtReport').style.display = 'none';
  }
  function vendorsState(m) {
    vUp = !!(m && m.up);
    const L = (m && m.list) || [];
    $('rtVState').innerHTML = vUp ? chips(L) : '';
    if (vUp && !running) $('rtLiveV').innerHTML = L.map((v, i) => `<tr><td>${esc(v.name)}${v.down ? ` <span class="err">${esc(t('down'))}</span>` : ''}</td><td class="r ${v.conns ? 'ok' : 'warn'}">${v.conns}</td><td class="r">—</td><td class="r">—</td><td class="r">—</td><td class="r">—</td><td class="r">—</td><td class="r small">${esc(SubmitErr.counts(v.resp))}</td><td class="r">${vBtn(i, v.down)}</td></tr>`).join('');
    errNow(L);
    setRunning(running);
  }
  $('rtVendors').onclick = async () => {
    $('rtVendors').disabled = true;
    const wasUp = vUp;
    const r = wasUp ? await api.routingVendorsStop() : await api.routingVendorsStart({ vendors: F.vendors.map(v => ({ ...v })), clients: F.clients.map(c => ({ dst: c.dst })) });
    $('rtVendors').disabled = false;
    if (!r || !r.ok) phase(r && r.key ? { key: r.key, p: r.p } : { text: t('Error: {msg}', { msg: r && r.error }) }, 'err');
    else phase(wasUp ? '' : t('Vendors are up: add them on your platform and wait until each shows "bound".'));
  };
  api.on('routing:vendors', vendorsState);
  // Next to "Stop vendors": each vendor's bind state and a button to stop or start that one vendor (failover test)
  function chips(L) {
    return L.map((v, i) => `<span class="rt-chip ${v.down ? 'err' : v.conns ? 'ok' : 'warn'}">${esc(v.name)} ${v.down ? esc(t('stopped')) : v.conns ? '✓ ' + esc(t('bound')) : '○ ' + esc(t('waiting for bind'))} ${vBtn(i, v.down)}</span>`).join(' ');
  }
  // Failover test: take one vendor down and bring it back while the test runs
  const vBtn = (i, down) => `<button class="small ${down ? 'primary' : 'ghost'}" data-vi="${i}" data-down="${down ? 1 : 0}" title="${esc(down ? t('Start this vendor again: it listens and accepts binds') : t('Stop only this vendor: its binds drop and its port closes; the other vendors keep running'))}">${esc(down ? t('Start vendor') : t('Stop vendor'))}</button>`;
  const onVBtn = async e => {
    const b = e.target.closest('button[data-vi]'); if (!b) return;
    b.disabled = true;
    await (b.dataset.down === '1' ? api.routingVendorUp(Number(b.dataset.vi)) : api.routingVendorDown(Number(b.dataset.vi)));
  };
  $('rtLiveV').addEventListener('click', onVBtn);
  $('rtVState').addEventListener('click', onVBtn);
  const phase = (m, cls) => { $('rtPhase').textContent = m ? tm(m) : ''; $('rtPhase').className = cls || 'muted'; };
  const log = m => { const el = $('rtLog'); el.textContent = `${new Date().toLocaleTimeString(I18N.locale)}  ${m}\n` + el.textContent.slice(0, 20000); };

  $('rtStart').onclick = async () => {
    const miss = F.clients.find(c => !c.host || !c.dst);
    if (miss) { alert(t('{name}: enter the host and the prefix mix.', { name: miss.name })); return; }
    const spec = {
      name: val('rtName').trim(), duration: Number(val('rtDuration')) || 60, ramp: Number(val('rtRamp')) || 0, dlrWait: Number(val('rtDlrWait')) || 0, dlrIdle: Number(val('rtDlrIdle')) || 0, dlrRespDelay: Number(val('rtDlrRespDelay')) || 0, dlrRespDelayPct: val('rtDlrRespPct') === '' ? 100 : Number(val('rtDlrRespPct')),
      dlr: val('rtDlr'), record: val('rtRecord'), text: val('rtText') || 'Routing test', encoding: val('rtEncoding') || 'auto', multipart: val('rtMultipart') || 'udh', schedule: (val('rtSchedule') || '').trim(), validity: (val('rtValidity') || '').trim(), respTimeout: 10, bindWait: 30,
      vendors: F.vendors.map(v => ({ ...v })), clients: F.clients.map(c => ({ ...c, bindMode: 'trx' })),
    };
    $('rtLog').textContent = ''; $('rtLiveC').innerHTML = $('rtLiveV').innerHTML = '';
    setRunning(true); phase('Starting…');
    const r = await api.routingStart(spec);
    if (!r || !r.ok) { setRunning(false); phase(r && r.key ? { key: r.key, p: r.p } : { text: t('Error: {msg}', { msg: r && r.error }) }, 'err'); }
  };
  $('rtStop').onclick = () => { api.routingStop(); phase('Stopping… (press again to finish without waiting)'); };
  $('rtReport').onclick = () => reportId && api.reportOpen(reportId);

  const PH = { idle: '—', waiting: 'Waiting for binds…', binding: 'Binding…', running: 'Sending', draining: 'Waiting for responses and DLRs…', done: 'Done', error: 'Error' };
  api.on('routing:phase', m => {
    if (m.phase === 'error') { setRunning(false); phase(m.key ? m : { text: m.text }, 'err'); }
    else if (m.phase === 'done') { setRunning(false); }
    else { if (!running) setRunning(true); phase(m); }
    if (m.key && m.phase !== 'done') log(tm(m));
  });
  api.on('routing:log', m => log(tm(m)));
  api.on('routing:clog', m => log(`${m.client}: ${tm(m.msg)}`));
  api.on('routing:vlog', m => log(`${m.vendor}: ${tm(m.msg)}`));
  api.on('routing:tick', m => {
    $('rtLiveC').innerHTML = m.clients.map(c => `<tr><td>${esc(c.name)}</td><td class="${c.phase === 'error' ? 'err' : ''}">${esc(t(PH[c.phase] || c.phase))}</td><td class="r">${fmtN(c.sentTps)}</td><td class="r">${fmtN(c.okTps)}</td>
      <td class="r">${c.p95 == null ? '—' : c.p95 < 10 ? c.p95.toFixed(1) : Math.round(c.p95)}</td><td class="r ${c.thrTps ? 'warn' : ''}">${fmtN(c.thrTps)}</td><td class="r ${c.errTps ? 'err' : ''}">${fmtN(c.errTps)}</td><td class="r">${fmtN(c.sent)}</td><td class="r">${fmtN(c.dlr)}</td></tr>`).join('');
    $('rtVState').innerHTML = chips(m.vendors);
    $('rtLiveV').innerHTML = m.vendors.map((v, i) => `<tr><td>${esc(v.name)}${v.down ? ` <span class="err">${esc(t('down'))}</span>` : ''}</td><td class="r">${v.conns}</td><td class="r">${fmtN(v.rx)}</td><td class="r">${fmtN(v.n)}</td>
      <td class="r">${v.e2eP95 == null ? '—' : Math.round(v.e2eP95) + ' ms'}</td><td class="r ${v.misroute ? 'err' : 'ok'}">${fmtN(v.misroute)}</td><td class="r ${v.failover ? 'warn' : ''}">${fmtN(v.failover)}</td><td class="r small">${esc(SubmitErr.counts(v.resp))}</td><td class="r">${vBtn(i, v.down)}</td></tr>`).join('');
    errNow(m.vendors);
  });
  api.on('routing:done', m => {
    setRunning(false); reportId = m.reportId;
    if (m.totals) {
      const T = m.totals, issues = [T.misroute && t('{n} misrouted', { n: fmtN(T.misroute) }), T.lost && t('{n} lost', { n: fmtN(T.lost) }), T.dup && t('{n} duplicates', { n: fmtN(T.dup) }), T.wrongDlr && t('{n} DLRs at the wrong client', { n: fmtN(T.wrongDlr) })].filter(Boolean);
      phase({ text: issues.length ? t('Finished with issues: {list}', { list: issues.join(', ') }) : t('Finished: every message reached the right vendor') }, issues.length ? 'err' : 'ok');
    } else phase('Test finished', 'ok');
    if (reportId) $('rtReport').style.display = '';
    if (window.refreshReports) window.refreshReports();
  });
  // Web version: the test keeps running on the server when the page reloads
  window.onRoutingSync = st => {
    if (st.vendors) vendorsState(st.vendors);
    if (['starting', 'running', 'finishing'].includes(st.phase)) { setRunning(true); phase(st); }
    if (st.reportId && st.phase === 'done') { reportId = st.reportId; $('rtReport').style.display = ''; }
  };
  document.querySelector('.modes [data-mode=routing]').addEventListener('click', () => table('c')); // profiles may have changed
  I18N.onChange(render);
  render();
})();
