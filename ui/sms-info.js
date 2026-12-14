// Encoding, length and part count of a message text, the way the load engine splits it
window.SmsInfo = (() => {
  const BASIC = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
  const EXT = '\f^{}\\[~]|€';
  const B = new Set(BASIC), E = new Set(EXT);
  const isGsm = s => Array.from(s).every(c => B.has(c) || E.has(c));
  // Length in the unit the limits count: septets (GSM-7), bytes (Latin-1) or 2-byte units (UCS-2)
  function units(c, enc) { return enc === 'gsm7' ? (E.has(c) ? 2 : 1) : enc === 'ucs2' ? (c.codePointAt(0) > 0xffff ? 2 : 1) : 1; }
  function info(text, encPref, mode, e2e) {
    const enc = encPref && encPref !== 'auto' ? encPref : isGsm(text) ? 'gsm7' : 'ucs2';
    if (enc === 'gsm7' && !isGsm(text)) return { enc, error: true };
    const body = Array.from(text), tail = e2e ? 23 : 0; // ' #T' + 20 digits
    const total = body.reduce((a, c) => a + units(c, enc), 0) + tail;
    const single = enc === 'gsm7' ? 160 : enc === 'ucs2' ? 70 : 140;
    let parts = 1;
    if (mode !== 'payload' && total > single) {
      const max = mode === 'udh16' ? (enc === 'gsm7' ? 152 : enc === 'ucs2' ? 66 : 132) : (enc === 'gsm7' ? 153 : enc === 'ucs2' ? 67 : 134);
      let cur = 0; parts = 1;
      const U = body.map(c => units(c, enc)); if (tail) U.push(tail);
      for (const l of U) { if (cur + l > max && cur) { parts++; cur = 0; } cur += l; }
    }
    return { enc, chars: body.length, units: total, parts };
  }
  const NAME = { gsm7: 'GSM-7', ucs2: 'UCS-2', latin1: 'Latin-1' };
  // "GSM-7 · 400 characters · 3 parts"
  function label(text, encPref, mode, e2e) {
    const r = info(text, encPref, mode, e2e), t = (s, p) => I18N.t(s, p);
    if (r.error) return t('The text has characters outside GSM-7');
    return `${NAME[r.enc]} · ${t('{n} characters', { n: r.chars })} · ${mode === 'payload' && r.units > (r.enc === 'gsm7' ? 160 : r.enc === 'ucs2' ? 70 : 140) ? t('1 submit_sm (message_payload)') : t('{n} part(s)', { n: r.parts })}`;
  }
  return { info, label };
})();
