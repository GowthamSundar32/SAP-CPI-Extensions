import { describe, it, expect } from 'vitest';
import { SapIntegrationSuiteAdapter, SapRef, ConflictError, NotEditableError, versionOf } from '../src/extension/adapter';

const XSD = '<?xml version="1.0"?>\n<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"/>\n';

/** A fake Integration Suite that answers exactly the calls captured in the M0 spike. */
function fakeSap(opts: Partial<{ content: string; lock: any; dropWrites: boolean; rejectFirstPut: boolean; pkg: string; dom: boolean | undefined; lockList: any }> = {}) {
  const pkg = opts.pkg ?? 'test';
  const state = {
    content: opts.content ?? XSD,
    lock: opts.lock ?? { isLocked: true, isCurrentUserHasLock: true, lockedBy: 'me@example.com' },
    token: 'tok-1', tokenSeq: 1, navHeader: null as string | null, puts: [] as any[], urls: [] as string[], rejectFirstPut: !!opts.rejectFirstPut,
  };
  const json = (b: unknown, h: Record<string, string> = {}, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...h } });

  const fetchFn = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    state.urls.push(url.pathname + url.search);
    const headers = new Headers(init.headers);
    const p = decodeURIComponent(url.pathname);
    const method = (init.method ?? 'GET').toUpperCase();

    if (p === `/odata/1.0/workspace.svc/ContentEntities.ContentPackages('${pkg.replace(/'/g, "''")}')`) return json({ d: { reg_id: 'PKG' } });
    if (p.endsWith('/Artifacts')) return json({ d: { results: [{ Name: 'flow', Type: 'IFlow', reg_id: 'ART' }, { Name: 'other', Type: 'IFlow', reg_id: 'X' }] } });
    if (p === '/api/1.0/contentpackage/PKG/artifacts') {
      if (opts.lockList !== undefined) return json(opts.lockList);
      state.navHeader = headers.get('x-navcontext-header');
      return json([{ id: 'ART', lockInfo: state.lock }]);
    }
    if (p === '/api/1.0/workspace/PKG/artifacts/ART/entities/ART/resource') {
      return json([], headers.get('X-CSRF-Token') === 'Fetch' ? { 'x-csrf-token': state.token } : {});
    }
    if (p === '/api/1.0/workspace/PKG/artifacts/ART/entities/ART/resource/order.xsd') {
      if (method === 'GET') return json({ content: state.content });
      if (method === 'PUT') {
        const body = JSON.parse(init.body as string);
        state.puts.push({ body, token: headers.get('X-CSRF-Token'), contentType: headers.get('Content-Type') });
        if (state.rejectFirstPut) { state.rejectFirstPut = false; state.token = `tok-${++state.tokenSeq}`; return new Response('', { status: 403 }); }
        if (headers.get('X-CSRF-Token') !== state.token) return new Response('', { status: 403 });
        if (!opts.dropWrites) state.content = body.content;
        return json({ content: body.content });
      }
    }
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;

  const adapter = new SapIntegrationSuiteAdapter({ fetch: fetchFn, baseUrl: () => 'https://host.example/', pathname: () => `/shell/design/contentpackage/${pkg}/integrationflows/flow/resources/xsd/order.xsd`, domEditMode: () => opts.dom });
  return { state, adapter };
}

describe('SAP adapter: detection', () => {
  const at = (path: string) => new SapIntegrationSuiteAdapter({ pathname: () => path }).detect();
  it('recognises the XSD resource view', () => {
    expect(at('/shell/design/contentpackage/test/integrationflows/xsd_editor_extension/resources/xsd/order.xsd'))
      .toMatchObject({ pkg: 'test', flow: 'xsd_editor_extension', file: 'order.xsd' });
  });
  it('decodes encoded names and ignores everything else', () => {
    expect(at('/shell/design/contentpackage/My%20Pkg/integrationflows/f/resources/xsd/a%20b.xsd')).toMatchObject({ pkg: 'My Pkg', file: 'a b.xsd' });
    expect(at('/shell/design/contentpackage/test/integrationflows/f')).toBeNull();
    expect(at('/shell/design/contentpackage/test/integrationflows/f/resources/xsd/map.xsl')).toBeNull();
    expect(at('/shell/monitoring')).toBeNull();
  });
});

describe('SAP adapter: load', () => {
  it('reads content and reports editable when this user holds the lock', async () => {
    const { adapter } = fakeSap();
    const ref = adapter.detect()!;
    const res = await adapter.load(ref);
    expect(res.text).toBe(XSD);
    expect(res.readOnlyReason).toBeUndefined();
    expect(res.version).toBe(versionOf(XSD));
  });
  it('is read-only when the flow is not in edit mode', async () => {
    const { adapter } = fakeSap({ lock: { isLocked: false, isCurrentUserHasLock: false } });
    expect((await adapter.load(adapter.detect()!)).readOnlyReason).toMatch(/not in edit mode/);
  });
  it('is read-only when someone else holds the lock', async () => {
    const { adapter } = fakeSap({ lock: { isLocked: true, isCurrentUserHasLock: false, lockedBy: 'alex@example.com' } });
    expect((await adapter.load(adapter.detect()!)).readOnlyReason).toMatch(/locked by alex@example.com/);
  });
  it('escapes quotes in package names for OData', async () => {
    const { adapter, state } = fakeSap({ pkg: "o'brien" });
    await adapter.load(adapter.detect()!);
    expect(state.urls.some(u => u.includes("ContentPackages('o''brien')"))).toBe(true);
  });
  it('fails clearly when the flow cannot be found', async () => {
    const { adapter } = fakeSap();
    const ref = { ...adapter.detect()!, flow: 'missing' } as SapRef;
    await expect(adapter.load(ref)).rejects.toThrow(/Could not find integration flow "missing"/);
  });
});

describe('SAP adapter: edit-mode detection fallbacks', () => {
  it('sends the navigation-context header the SAP page sends', async () => {
    const { adapter, state } = fakeSap();
    await adapter.load(adapter.detect()!);
    expect(state.navHeader).toBe('Integration');
  });
  it('lock info unreadable + SAP editor in edit mode: allows editing', async () => {
    const { adapter } = fakeSap({ lockList: [], dom: true });
    expect((await adapter.load(adapter.detect()!)).readOnlyReason).toBeUndefined();
  });
  it('lock info unreadable + SAP editor not in edit mode: read-only, and says what came back', async () => {
    const { adapter } = fakeSap({ lockList: [{ id: 'ART' }], dom: false });
    expect((await adapter.load(adapter.detect()!)).readOnlyReason).toMatch(/no lockInfo.*does not look like it is in edit mode/);
    const none = fakeSap({ lockList: [], dom: undefined });
    expect((await none.adapter.load(none.adapter.detect()!)).readOnlyReason).toMatch(/0 entries, none for this flow/);
  });
  it('a readable "not locked" answer wins over the page', async () => {
    const { adapter } = fakeSap({ lock: { isLocked: false }, dom: true });
    expect((await adapter.load(adapter.detect()!)).readOnlyReason).toMatch(/not in edit mode/);
  });
});

describe('SAP adapter: save', () => {
  const edited = XSD.replace('/>', '>\n  <xs:element name="A" type="xs:string"/>\n</xs:schema>').replace('</xs:schema>\n</xs:schema>', '</xs:schema>');

  it('PUTs the exact payload SAP uses, with a fetched CSRF token, and verifies', async () => {
    const { adapter, state } = fakeSap();
    const ref = adapter.detect()!;
    const { version } = (await adapter.load(ref));
    const out = await adapter.save(ref, edited, version);
    expect(state.puts).toHaveLength(1);
    expect(state.puts[0].body).toEqual({ content: edited, fileName: 'order.xsd', resourceLocation: 'xsd' });
    expect(state.puts[0].token).toBe('tok-1');
    expect(state.puts[0].contentType).toBe('application/json');
    expect(state.content).toBe(edited);
    expect(out.version).toBe(versionOf(edited));
  });
  it('refuses to overwrite a resource that changed after it was opened', async () => {
    const { adapter, state } = fakeSap();
    const ref = adapter.detect()!;
    const { version } = await adapter.load(ref);
    state.content = XSD + '<!-- someone else -->';
    await expect(adapter.save(ref, edited, version)).rejects.toBeInstanceOf(ConflictError);
    expect(state.puts).toHaveLength(0);
    expect(state.content).toContain('someone else');
  });
  it('does not write when the edit lock has been lost', async () => {
    const { adapter, state } = fakeSap();
    const ref = adapter.detect()!;
    const { version } = await adapter.load(ref);
    state.lock = { isLocked: false, isCurrentUserHasLock: false };
    await expect(adapter.save(ref, edited, version)).rejects.toBeInstanceOf(NotEditableError);
    expect(state.puts).toHaveLength(0);
  });
  it('retries once with a fresh token when the first PUT is rejected', async () => {
    const { adapter, state } = fakeSap({ rejectFirstPut: true });
    const ref = adapter.detect()!;
    const { version } = await adapter.load(ref);
    await adapter.save(ref, edited, version);
    expect(state.puts.map(p => p.token)).toEqual(['tok-1', 'tok-2']);
    expect(state.content).toBe(edited);
  });
  it('reports a failed read-back instead of claiming success', async () => {
    const { adapter } = fakeSap({ dropWrites: true });
    const ref = adapter.detect()!;
    const { version } = await adapter.load(ref);
    await expect(adapter.save(ref, edited, version)).rejects.toThrow(/different content/);
  });
  it('accepts a server that normalises CRLF on read-back', async () => {
    const { adapter, state } = fakeSap();
    const ref = adapter.detect()!;
    const { version } = await adapter.load(ref);
    const crlf = edited.replace(/\n/g, '\r\n');
    const orig = state.content;
    await adapter.save(ref, crlf, version);
    expect(state.content).toBe(crlf);
    expect(orig).not.toBe(crlf);
  });
});
