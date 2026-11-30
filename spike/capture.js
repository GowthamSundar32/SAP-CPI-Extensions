/*
 * M0 discovery helper. Paste into the DevTools console of an Integration Suite tab
 * (Design > integration flow > open an XSD resource), then do: open XSD -> edit -> save.
 * It records every fetch/XHR (method, URL, status, request body, response preview).
 * Header VALUES for auth/CSRF/cookies are redacted; only header NAMES are kept, so the
 * output is safe to share. Bodies may contain your schema content: review before sharing.
 *
 * When done run:  copy(JSON.stringify(window.__xsdSpike, null, 2))   and paste into a file.
 */
(() => {
  if (window.__xsdSpikeInstalled) return console.log('already installed');
  window.__xsdSpikeInstalled = true;
  window.__xsdSpike = [];
  const SENSITIVE = /^(authorization|cookie|set-cookie|x-csrf-token|x-xsrf-token)$/i;
  const clip = (s, n = 4000) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + `…[+${s.length - n} chars]` : s);
  const redact = h => Object.fromEntries([...h.entries()].map(([k, v]) => [k, SENSITIVE.test(k) ? '<redacted>' : v]));

  const origFetch = window.fetch;
  window.fetch = async function (input, init = {}) {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init.method || (typeof input !== 'string' && input.method) || 'GET').toUpperCase();
    const entry = { t: new Date().toISOString(), kind: 'fetch', method, url,
      reqHeaders: redact(new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined))),
      reqBody: typeof init.body === 'string' ? clip(init.body) : init.body ? `<${init.body.constructor.name}>` : null };
    window.__xsdSpike.push(entry);
    const res = await origFetch.apply(this, arguments);
    entry.status = res.status;
    entry.resHeaders = redact(res.headers);
    try { entry.resPreview = clip(await res.clone().text(), 1500); } catch {}
    return res;
  };

  const open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send, setH = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (method, url) { this.__e = { t: new Date().toISOString(), kind: 'xhr', method, url, reqHeaders: {} }; return open.apply(this, arguments); };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) { if (this.__e) this.__e.reqHeaders[k] = SENSITIVE.test(k) ? '<redacted>' : v; return setH.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (body) {
    const e = this.__e; if (e) {
      e.reqBody = typeof body === 'string' ? clip(body) : body ? `<${body.constructor.name}>` : null;
      window.__xsdSpike.push(e);
      this.addEventListener('loadend', () => { e.status = this.status; try { e.resPreview = clip(this.responseText, 1500); } catch {} });
    }
    return send.apply(this, arguments);
  };
  console.log('xsd spike capture installed. Now: open an XSD, change something, save. Then: copy(JSON.stringify(window.__xsdSpike, null, 2))');
})();
