/**
 * The ONLY module that knows how Integration Suite looks and how its resources are read/written.
 * Everything else works on plain XSD text. SAP changes here => changes here only (spec §12).
 *
 * STATUS: the SAP implementation is a stub. It is completed in milestone M0 (the discovery spike),
 * which needs a real tenant: capture the requests the standard editor makes when it loads and saves
 * an XSD, then fill in `SapIntegrationSuiteAdapter` and Appendix A of the spec.
 */

export interface ResourceRef {
  /** stable identifier within the adapter (e.g. package/artifact/resource path) */
  id: string;
  /** shown in the editor title */
  label: string;
}

export interface LoadedResource {
  text: string;
  /** opaque version token used for conflict detection (DA-3) */
  version: string;
  /** set when the resource cannot be saved (not in edit mode, locked, no authorization) (DA-4) */
  readOnlyReason?: string;
}

export class ConflictError extends Error {
  constructor(message = 'The resource was changed on the server after you opened it.') {
    super(message);
    this.name = 'ConflictError';
  }
}
export class NotEditableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotEditableError';
  }
}
export class AdapterNotImplementedError extends Error {
  constructor(what: string) {
    super(`${what} is not implemented yet. It needs the discovery spike (spec milestone M0).`);
    this.name = 'AdapterNotImplementedError';
  }
}

export interface Adapter {
  /** Return a reference when the current page shows an XSD resource the editor can open. */
  detect(): ResourceRef | null;
  load(ref: ResourceRef): Promise<LoadedResource>;
  /** Must re-check `expectedVersion` against the server and throw ConflictError on mismatch. */
  save(ref: ResourceRef, text: string, expectedVersion: string): Promise<{ version: string }>;
}

export interface SapRef extends ResourceRef {
  pkg: string;
  flow: string;
  file: string;
}

/** Injected in tests; defaults to the page's own fetch/location. */
export interface SapDeps {
  fetch?: typeof fetch;
  baseUrl?: () => string;
  pathname?: () => string;
  /** true when SAP's own resource editor is visibly in edit mode (OK button shown); undefined if unknown */
  domEditMode?: () => boolean | undefined;
}

export class SapHttpError extends Error {
  constructor(what: string, public status: number) {
    super(
      status === 401 || status === 403
        ? 'Your session has expired or you are not authorized. Reload the page and sign in again.'
        : status === 404
          ? `${what}: not found (HTTP 404).`
          : `${what} failed (HTTP ${status}).`,
    );
    this.name = 'SapHttpError';
  }
}

/** /shell/design/contentpackage/<package>/integrationflows/<flow>/resources/xsd/<file>.xsd (captured in spike M0) */
const XSD_PATH = /^\/shell\/design\/contentpackage\/([^/]+)\/integrationflows\/([^/]+)\/resources\/xsd\/([^/]+\.xsd)\/?$/i;

function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}
/** SAP returns no version/ETag for resources, so the "version" is a hash of the content (spike finding). */
export const versionOf = (content: string) => `${content.length}:${fnv1a(content)}`;
const normalizeEol = (s: string) => s.replace(/\r\n/g, '\n');
const odataQuote = (s: string) => encodeURIComponent(s.replace(/'/g, "''"));

/**
 * Integration Suite adapter. Endpoints and payloads come from the M0 spike
 * (see docs/appendix-a-sap-api.md). Everything runs with the user's own session.
 */
export class SapIntegrationSuiteAdapter implements Adapter {
  private ids = new Map<string, { pkgId: string; artifactId: string }>();

  constructor(private deps: SapDeps = {}) {}

  detect(): SapRef | null {
    const path = this.deps.pathname ? this.deps.pathname() : location.pathname;
    const m = XSD_PATH.exec(path);
    if (!m) return null;
    try {
      const [pkg, flow, file] = [m[1], m[2], m[3]].map(decodeURIComponent);
      return { id: `${pkg}/${flow}/${file}`, label: `${file} (${flow})`, pkg, flow, file };
    } catch {
      return null;
    }
  }

  async load(ref: ResourceRef): Promise<LoadedResource> {
    const r = ref as SapRef;
    const ids = await this.resolveIds(r);
    const text = await this.readContent(ids, r.file);
    const readOnlyReason = await this.editBlocker(ids).catch(
      e => `Could not check whether the integration flow is in edit mode: ${(e as Error).message}`,
    );
    return { text, version: versionOf(text), readOnlyReason };
  }

  async save(ref: ResourceRef, text: string, expectedVersion: string): Promise<{ version: string }> {
    const r = ref as SapRef;
    const ids = await this.resolveIds(r);

    const blocker = await this.editBlocker(ids);
    if (blocker) throw new NotEditableError(blocker);

    // DA-3: SAP gives no version token, so compare content with what the user opened.
    const current = await this.readContent(ids, r.file);
    if (versionOf(current) !== expectedVersion) throw new ConflictError();

    const put = (token: string) =>
      this.http(this.resourceUrl(ids, r.file, false), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify({ content: text, fileName: r.file, resourceLocation: 'xsd' }),
      });

    let res = await put(await this.csrfToken(ids));
    if (res.status === 403) res = await put(await this.csrfToken(ids)); // DA-2: one retry on token expiry
    if (!res.ok) throw new SapHttpError('Saving the schema', res.status);

    // DA-6: read back and confirm.
    const after = await this.readContent(ids, r.file);
    if (normalizeEol(after) !== normalizeEol(text)) {
      throw new Error('The schema was sent, but reading it back returned different content. Check it in the standard editor before continuing.');
    }
    return { version: versionOf(after) };
  }

  // ------------------------------------------------------------ internals

  private url(path: string): string {
    return new URL(path, this.deps.baseUrl ? this.deps.baseUrl() : document.baseURI).toString();
  }

  private http(url: string, init: RequestInit = {}): Promise<Response> {
    const f = this.deps.fetch ?? fetch.bind(globalThis);
    return f(url, {
      credentials: 'same-origin',
      ...init,
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json', ...(init.headers as Record<string, string>) },
    });
  }

  private async getJson<T>(url: string, what: string): Promise<T> {
    const res = await this.http(url);
    if (!res.ok) throw new SapHttpError(what, res.status);
    return (await res.json()) as T;
  }

  /** Package and artifact "reg_id"s: the API addresses things by id, the page URL by name. */
  private async resolveIds(r: SapRef) {
    const key = `${r.pkg}/${r.flow}`;
    const hit = this.ids.get(key);
    if (hit) return hit;
    const pkgPath = `odata/1.0/workspace.svc/ContentEntities.ContentPackages('${odataQuote(r.pkg)}')`;
    const pkg = await this.getJson<{ d?: { reg_id?: string } }>(this.url(`${pkgPath}?$format=json`), 'Looking up the package');
    const arts = await this.getJson<{ d?: { results?: Array<{ Name: string; Type: string; reg_id: string }> } }>(
      this.url(`${pkgPath}/Artifacts?$format=json`), 'Looking up the integration flow');
    const art = arts.d?.results?.find(a => a.Name === r.flow && a.Type === 'IFlow');
    const pkgId = pkg.d?.reg_id;
    if (!pkgId || !art?.reg_id) throw new Error(`Could not find integration flow "${r.flow}" in package "${r.pkg}".`);
    const ids = { pkgId, artifactId: art.reg_id };
    this.ids.set(key, ids);
    return ids;
  }

  private entityBase(ids: { pkgId: string; artifactId: string }) {
    return `api/1.0/workspace/${ids.pkgId}/artifacts/${ids.artifactId}/entities/${ids.artifactId}`;
  }

  private resourceUrl(ids: { pkgId: string; artifactId: string }, file: string, query: boolean): string {
    const base = `${this.entityBase(ids)}/resource/${encodeURIComponent(file)}`;
    return this.url(query ? `${base}?resourceLocation=xsd&resourcePersistenceType=DEFAULT&artifactType=IFlow&action=edit` : base);
  }

  private async readContent(ids: { pkgId: string; artifactId: string }, file: string): Promise<string> {
    const body = await this.getJson<{ content?: unknown }>(this.resourceUrl(ids, file, true), 'Reading the schema');
    if (typeof body.content !== 'string') throw new Error('Unexpected response when reading the schema.');
    return body.content;
  }

  private async csrfToken(ids: { pkgId: string; artifactId: string }): Promise<string> {
    const res = await this.http(this.url(`${this.entityBase(ids)}/resource?artifactType=IFlow&profile=iflmap&action=edit`), {
      headers: { 'X-CSRF-Token': 'Fetch' },
    });
    if (!res.ok) throw new SapHttpError('Getting a security token', res.status);
    const token = res.headers.get('x-csrf-token');
    if (!token || token.toLowerCase() === 'required') throw new Error('Could not obtain a security token from the server.');
    return token;
  }

  /**
   * DA-4. Returns a reason when the schema must not be written, otherwise undefined.
   *
   * Authoritative source: the server's lock info for this flow. If that cannot be read (SAP changed
   * the response, or the call failed) we fall back to what SAP's own editor shows: it only displays
   * an enabled OK button when the flow is editable. If neither says "edit mode" we stay read-only.
   */
  private async editBlocker(ids: { pkgId: string; artifactId: string }): Promise<string | undefined> {
    const lock = await this.lockState(ids);
    switch (lock.kind) {
      case 'mine': return undefined;
      case 'other': return `This integration flow is locked by ${lock.lockedBy ?? 'another user'}.`;
      case 'unlocked': return 'The integration flow is not in edit mode. Click Edit on the flow, then open this schema again.';
      default:
        if (this.domEditMode() === true) return undefined;
        return `Could not read the lock state of this integration flow (${lock.detail}), and SAP's own schema editor does not look like it is in edit mode.`;
    }
  }

  private domEditMode(): boolean | undefined {
    if (this.deps.domEditMode) return this.deps.domEditMode();
    if (typeof document === 'undefined') return undefined;
    const ok = document.querySelector<HTMLElement>('[id$="resourceOkBtn"]');
    if (!ok) return false;
    const visible = ok.getClientRects().length > 0;
    const disabled = ok.classList.contains('sapMBtnDisabled') || !!ok.closest('.sapMBtnDisabled');
    return visible && !disabled;
  }

  private async lockState(ids: { pkgId: string; artifactId: string }): Promise<
    | { kind: 'mine' } | { kind: 'other'; lockedBy?: string } | { kind: 'unlocked' } | { kind: 'unknown'; detail: string }
  > {
    let res: Response;
    try {
      // The page sends x-navcontext-header on this call; without it the response may differ.
      res = await this.http(this.url(`api/1.0/contentpackage/${ids.pkgId}/artifacts?$resourceinfo=true`), {
        headers: { 'x-navcontext-header': 'Integration', 'Content-Type': 'application/json; charset=utf-8' },
      });
    } catch (e) {
      return { kind: 'unknown', detail: `request failed: ${(e as Error).message}` };
    }
    if (!res.ok) return { kind: 'unknown', detail: `HTTP ${res.status}` };
    let body: any;
    try { body = await res.json(); } catch { return { kind: 'unknown', detail: 'response was not JSON' }; }
    const list: any[] = Array.isArray(body) ? body : Array.isArray(body?.artifacts) ? body.artifacts : Array.isArray(body?.d?.results) ? body.d.results : [];
    const entry = list.find(a => a?.id === ids.artifactId || a?.reg_id === ids.artifactId);
    if (!entry) return { kind: 'unknown', detail: `HTTP 200 with ${list.length} entr${list.length === 1 ? 'y' : 'ies'}, none for this flow` };
    const li = entry.lockInfo;
    if (!li || typeof li !== 'object') return { kind: 'unknown', detail: `entry has no lockInfo (fields: ${Object.keys(entry).join(', ')})` };
    if (li.isLocked && li.isCurrentUserHasLock) return { kind: 'mine' };
    if (li.isLocked) return { kind: 'other', lockedBy: li.lockedBy };
    return { kind: 'unlocked' };
  }
}

/** Works anywhere: pick a local .xsd, edit, save by downloading. Used for the dev harness and offline testing. */
export class LocalFileAdapter implements Adapter {
  private name = 'schema.xsd';
  private text = '';

  detect(): ResourceRef | null {
    return null;
  }

  async pick(): Promise<ResourceRef | null> {
    const file = await new Promise<File | null>(resolve => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.xsd,.xml,text/xml,application/xml';
      input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
      input.addEventListener('cancel', () => resolve(null));
      input.click();
    });
    if (!file) return null;
    this.name = file.name;
    // Decode as UTF-8 without stripping a BOM so an untouched file stays byte-identical.
    this.text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await file.arrayBuffer());
    return { id: file.name, label: file.name };
  }

  setText(name: string, text: string) {
    this.name = name;
    this.text = text;
  }

  async load(ref: ResourceRef): Promise<LoadedResource> {
    return { text: this.text, version: String(this.text.length), readOnlyReason: undefined };
  }

  async save(_ref: ResourceRef, text: string): Promise<{ version: string }> {
    const blob = new Blob([text], { type: 'application/xml' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = this.name;
    a.click();
    URL.revokeObjectURL(a.href);
    this.text = text;
    return { version: String(text.length) };
  }
}
