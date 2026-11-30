"use strict";
(() => {
  // src/extension/adapter.ts
  var ConflictError = class extends Error {
    constructor(message = "The resource was changed on the server after you opened it.") {
      super(message);
      this.name = "ConflictError";
    }
  };
  var NotEditableError = class extends Error {
    constructor(message) {
      super(message);
      this.name = "NotEditableError";
    }
  };
  var SapHttpError = class extends Error {
    constructor(what, status) {
      super(
        status === 401 || status === 403 ? "Your session has expired or you are not authorized. Reload the page and sign in again." : status === 404 ? `${what}: not found (HTTP 404).` : `${what} failed (HTTP ${status}).`
      );
      this.status = status;
      this.name = "SapHttpError";
    }
    status;
  };
  var XSD_PATH = /^\/shell\/design\/contentpackage\/([^/]+)\/integrationflows\/([^/]+)\/resources\/xsd\/([^/]+\.xsd)\/?$/i;
  function fnv1a(s) {
    let h2 = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h2 ^= s.charCodeAt(i);
      h2 = Math.imul(h2, 16777619) >>> 0;
    }
    return h2.toString(16);
  }
  var versionOf = (content) => `${content.length}:${fnv1a(content)}`;
  var normalizeEol = (s) => s.replace(/\r\n/g, "\n");
  var odataQuote = (s) => encodeURIComponent(s.replace(/'/g, "''"));
  var SapIntegrationSuiteAdapter = class {
    constructor(deps = {}) {
      this.deps = deps;
    }
    deps;
    ids = /* @__PURE__ */ new Map();
    detect() {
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
    async load(ref) {
      const r = ref;
      const ids = await this.resolveIds(r);
      const text = await this.readContent(ids, r.file);
      const readOnlyReason = await this.editBlocker(ids).catch(
        (e) => `Could not check whether the integration flow is in edit mode: ${e.message}`
      );
      return { text, version: versionOf(text), readOnlyReason };
    }
    async save(ref, text, expectedVersion) {
      const r = ref;
      const ids = await this.resolveIds(r);
      const blocker = await this.editBlocker(ids);
      if (blocker) throw new NotEditableError(blocker);
      const current = await this.readContent(ids, r.file);
      if (versionOf(current) !== expectedVersion) throw new ConflictError();
      const put = (token) => this.http(this.resourceUrl(ids, r.file, false), {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": token },
        body: JSON.stringify({ content: text, fileName: r.file, resourceLocation: "xsd" })
      });
      let res = await put(await this.csrfToken(ids));
      if (res.status === 403) res = await put(await this.csrfToken(ids));
      if (!res.ok) throw new SapHttpError("Saving the schema", res.status);
      const after = await this.readContent(ids, r.file);
      if (normalizeEol(after) !== normalizeEol(text)) {
        throw new Error("The schema was sent, but reading it back returned different content. Check it in the standard editor before continuing.");
      }
      return { version: versionOf(after) };
    }
    // ------------------------------------------------------------ internals
    url(path) {
      return new URL(path, this.deps.baseUrl ? this.deps.baseUrl() : document.baseURI).toString();
    }
    http(url, init = {}) {
      const f = this.deps.fetch ?? fetch.bind(globalThis);
      return f(url, {
        credentials: "same-origin",
        ...init,
        headers: { "X-Requested-With": "XMLHttpRequest", Accept: "application/json", ...init.headers }
      });
    }
    async getJson(url, what) {
      const res = await this.http(url);
      if (!res.ok) throw new SapHttpError(what, res.status);
      return await res.json();
    }
    /** Package and artifact "reg_id"s: the API addresses things by id, the page URL by name. */
    async resolveIds(r) {
      const key = `${r.pkg}/${r.flow}`;
      const hit = this.ids.get(key);
      if (hit) return hit;
      const pkgPath = `odata/1.0/workspace.svc/ContentEntities.ContentPackages('${odataQuote(r.pkg)}')`;
      const pkg = await this.getJson(this.url(`${pkgPath}?$format=json`), "Looking up the package");
      const arts = await this.getJson(
        this.url(`${pkgPath}/Artifacts?$format=json`),
        "Looking up the integration flow"
      );
      const art = arts.d?.results?.find((a) => a.Name === r.flow && a.Type === "IFlow");
      const pkgId = pkg.d?.reg_id;
      if (!pkgId || !art?.reg_id) throw new Error(`Could not find integration flow "${r.flow}" in package "${r.pkg}".`);
      const ids = { pkgId, artifactId: art.reg_id };
      this.ids.set(key, ids);
      return ids;
    }
    entityBase(ids) {
      return `api/1.0/workspace/${ids.pkgId}/artifacts/${ids.artifactId}/entities/${ids.artifactId}`;
    }
    resourceUrl(ids, file, query) {
      const base = `${this.entityBase(ids)}/resource/${encodeURIComponent(file)}`;
      return this.url(query ? `${base}?resourceLocation=xsd&resourcePersistenceType=DEFAULT&artifactType=IFlow&action=edit` : base);
    }
    async readContent(ids, file) {
      const body = await this.getJson(this.resourceUrl(ids, file, true), "Reading the schema");
      if (typeof body.content !== "string") throw new Error("Unexpected response when reading the schema.");
      return body.content;
    }
    async csrfToken(ids) {
      const res = await this.http(this.url(`${this.entityBase(ids)}/resource?artifactType=IFlow&profile=iflmap&action=edit`), {
        headers: { "X-CSRF-Token": "Fetch" }
      });
      if (!res.ok) throw new SapHttpError("Getting a security token", res.status);
      const token = res.headers.get("x-csrf-token");
      if (!token || token.toLowerCase() === "required") throw new Error("Could not obtain a security token from the server.");
      return token;
    }
    /**
     * DA-4. Returns a reason when the schema must not be written, otherwise undefined.
     *
     * Authoritative source: the server's lock info for this flow. If that cannot be read (SAP changed
     * the response, or the call failed) we fall back to what SAP's own editor shows: it only displays
     * an enabled OK button when the flow is editable. If neither says "edit mode" we stay read-only.
     */
    async editBlocker(ids) {
      const lock = await this.lockState(ids);
      switch (lock.kind) {
        case "mine":
          return void 0;
        case "other":
          return `This integration flow is locked by ${lock.lockedBy ?? "another user"}.`;
        case "unlocked":
          return "The integration flow is not in edit mode. Click Edit on the flow, then open this schema again.";
        default:
          if (this.domEditMode() === true) return void 0;
          return `Could not read the lock state of this integration flow (${lock.detail}), and SAP's own schema editor does not look like it is in edit mode.`;
      }
    }
    domEditMode() {
      if (this.deps.domEditMode) return this.deps.domEditMode();
      if (typeof document === "undefined") return void 0;
      const ok = document.querySelector('[id$="resourceOkBtn"]');
      if (!ok) return false;
      const visible = ok.getClientRects().length > 0;
      const disabled = ok.classList.contains("sapMBtnDisabled") || !!ok.closest(".sapMBtnDisabled");
      return visible && !disabled;
    }
    async lockState(ids) {
      let res;
      try {
        res = await this.http(this.url(`api/1.0/contentpackage/${ids.pkgId}/artifacts?$resourceinfo=true`), {
          headers: { "x-navcontext-header": "Integration", "Content-Type": "application/json; charset=utf-8" }
        });
      } catch (e) {
        return { kind: "unknown", detail: `request failed: ${e.message}` };
      }
      if (!res.ok) return { kind: "unknown", detail: `HTTP ${res.status}` };
      let body;
      try {
        body = await res.json();
      } catch {
        return { kind: "unknown", detail: "response was not JSON" };
      }
      const list = Array.isArray(body) ? body : Array.isArray(body?.artifacts) ? body.artifacts : Array.isArray(body?.d?.results) ? body.d.results : [];
      const entry = list.find((a) => a?.id === ids.artifactId || a?.reg_id === ids.artifactId);
      if (!entry) return { kind: "unknown", detail: `HTTP 200 with ${list.length} entr${list.length === 1 ? "y" : "ies"}, none for this flow` };
      const li = entry.lockInfo;
      if (!li || typeof li !== "object") return { kind: "unknown", detail: `entry has no lockInfo (fields: ${Object.keys(entry).join(", ")})` };
      if (li.isLocked && li.isCurrentUserHasLock) return { kind: "mine" };
      if (li.isLocked) return { kind: "other", lockedBy: li.lockedBy };
      return { kind: "unlocked" };
    }
  };
  var LocalFileAdapter = class {
    name = "schema.xsd";
    text = "";
    detect() {
      return null;
    }
    async pick() {
      const file = await new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".xsd,.xml,text/xml,application/xml";
        input.addEventListener("change", () => resolve(input.files?.[0] ?? null));
        input.addEventListener("cancel", () => resolve(null));
        input.click();
      });
      if (!file) return null;
      this.name = file.name;
      this.text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await file.arrayBuffer());
      return { id: file.name, label: file.name };
    }
    setText(name, text) {
      this.name = name;
      this.text = text;
    }
    async load(ref) {
      return { text: this.text, version: String(this.text.length), readOnlyReason: void 0 };
    }
    async save(_ref, text) {
      const blob = new Blob([text], { type: "application/xml" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = this.name;
      a.click();
      URL.revokeObjectURL(a.href);
      this.text = text;
      return { version: String(text.length) };
    }
  };

  // src/core/xml-scan.ts
  var XmlSyntaxError = class extends Error {
    constructor(message, offset, line, column) {
      super(`${message} (line ${line}, column ${column})`);
      this.offset = offset;
      this.line = line;
      this.column = column;
      this.name = "XmlSyntaxError";
    }
    offset;
    line;
    column;
  };
  function lineCol(text, offset) {
    let line = 1;
    let last = -1;
    for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) {
      line++;
      last = i;
    }
    return { line, column: offset - last };
  }
  function fail(text, offset, msg) {
    const { line, column } = lineCol(text, offset);
    throw new XmlSyntaxError(msg, offset, line, column);
  }
  var NAME_END = /[\s/>=]/;
  var WS = /\s/;
  function splitName(qname) {
    const i = qname.indexOf(":");
    return i === -1 ? { prefix: null, local: qname } : { prefix: qname.slice(0, i), local: qname.slice(i + 1) };
  }
  function decodeEntities(s) {
    if (s.indexOf("&") === -1) return s;
    return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (m, g) => {
      switch (g) {
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "amp":
          return "&";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default: {
          const cp = g[1] === "x" ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
          try {
            return String.fromCodePoint(cp);
          } catch {
            return m;
          }
        }
      }
    });
  }
  function escapeAttr(value, quote) {
    let v = value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    v = quote === '"' ? v.replace(/"/g, "&quot;") : v.replace(/'/g, "&apos;");
    return v;
  }
  function parseXml(text) {
    let pos = 0;
    const n = text.length;
    const stack = [];
    let root = null;
    const baseScope = /* @__PURE__ */ new Map([["xml", "http://www.w3.org/XML/1998/namespace"]]);
    const skipWs = () => {
      while (pos < n && WS.test(text[pos])) pos++;
    };
    while (pos < n) {
      const lt = text.indexOf("<", pos);
      if (lt === -1) {
        if (text.slice(pos).trim() !== "" && stack.length === 0 && root) fail(text, pos, "Content after the root element");
        break;
      }
      if (stack.length === 0 && root && text.slice(pos, lt).trim() !== "") fail(text, pos, "Content after the root element");
      if (text.startsWith("<!--", lt)) {
        const e = text.indexOf("-->", lt + 4);
        if (e === -1) fail(text, lt, "Unterminated comment");
        pos = e + 3;
      } else if (text.startsWith("<![CDATA[", lt)) {
        const e = text.indexOf("]]>", lt + 9);
        if (e === -1) fail(text, lt, "Unterminated CDATA section");
        pos = e + 3;
      } else if (text.startsWith("<?", lt)) {
        const e = text.indexOf("?>", lt + 2);
        if (e === -1) fail(text, lt, "Unterminated processing instruction");
        pos = e + 2;
      } else if (text.startsWith("<!", lt)) {
        let i = lt + 2;
        let depth = 0;
        let quote = "";
        for (; i < n; i++) {
          const c = text[i];
          if (quote) {
            if (c === quote) quote = "";
            continue;
          }
          if (c === '"' || c === "'") quote = c;
          else if (c === "[") depth++;
          else if (c === "]") depth--;
          else if (c === ">" && depth <= 0) break;
        }
        if (i >= n) fail(text, lt, "Unterminated declaration");
        pos = i + 1;
      } else if (text.startsWith("</", lt)) {
        const gt = text.indexOf(">", lt + 2);
        if (gt === -1) fail(text, lt, "Unterminated end tag");
        const name = text.slice(lt + 2, gt).trim();
        const top = stack.pop();
        if (!top) fail(text, lt, `Unexpected end tag </${name}>`);
        if (top.name !== name) fail(text, lt, `End tag </${name}> does not match <${top.name}>`);
        top.closeStart = lt;
        top.end = gt + 1;
        pos = gt + 1;
      } else {
        pos = lt + 1;
        const nameStart = pos;
        while (pos < n && !NAME_END.test(text[pos])) pos++;
        const name = text.slice(nameStart, pos);
        if (!name) fail(text, lt, "Missing element name");
        const { prefix, local: local2 } = splitName(name);
        const el = {
          name,
          prefix,
          local: local2,
          start: lt,
          nameEnd: pos,
          openEnd: -1,
          closeStart: -1,
          end: -1,
          selfClosing: false,
          attrs: [],
          children: [],
          parent: stack[stack.length - 1] ?? null,
          scope: baseScope,
          id: ""
        };
        let nsDecls = null;
        for (; ; ) {
          const wsStart = pos;
          skipWs();
          if (pos >= n) fail(text, lt, `Unterminated start tag <${name}>`);
          const c = text[pos];
          if (c === ">") {
            pos++;
            el.openEnd = pos;
            break;
          }
          if (c === "/" && text[pos + 1] === ">") {
            pos += 2;
            el.openEnd = pos;
            el.end = pos;
            el.selfClosing = true;
            break;
          }
          if (wsStart === pos) fail(text, pos, "Expected whitespace between attributes");
          const aStart = pos;
          while (pos < n && !NAME_END.test(text[pos])) pos++;
          const aName = text.slice(aStart, pos);
          if (!aName) fail(text, pos, "Invalid attribute name");
          skipWs();
          if (text[pos] !== "=") fail(text, pos, `Attribute "${aName}" has no value`);
          pos++;
          skipWs();
          const q = text[pos];
          if (q !== '"' && q !== "'") fail(text, pos, `Attribute "${aName}" value must be quoted`);
          const vStart = pos + 1;
          const vEnd = text.indexOf(q, vStart);
          if (vEnd === -1) fail(text, pos, `Unterminated value for attribute "${aName}"`);
          if (text.slice(vStart, vEnd).indexOf("<") !== -1) fail(text, vStart, `"<" is not allowed in attribute "${aName}"`);
          pos = vEnd + 1;
          if (el.attrs.some((a) => a.name === aName)) fail(text, aStart, `Duplicate attribute "${aName}"`);
          const sp = splitName(aName);
          const value = decodeEntities(text.slice(vStart, vEnd));
          el.attrs.push({
            name: aName,
            prefix: sp.prefix,
            local: sp.local,
            value,
            wsStart,
            start: aStart,
            end: pos,
            valueStart: vStart,
            valueEnd: vEnd,
            quote: q
          });
          if (aName === "xmlns") (nsDecls ??= []).push(["", value]);
          else if (sp.prefix === "xmlns") (nsDecls ??= []).push([sp.local, value]);
        }
        const parent = el.parent;
        const parentScope = parent ? parent.scope : baseScope;
        if (nsDecls) {
          const m = new Map(parentScope);
          for (const [p, uri] of nsDecls) m.set(p, uri);
          el.scope = m;
        } else {
          el.scope = parentScope;
        }
        if (parent) parent.children.push(el);
        else if (root) fail(text, lt, "Multiple root elements");
        else root = el;
        if (!el.selfClosing) stack.push(el);
      }
    }
    if (stack.length) fail(text, n, `Element <${stack[stack.length - 1].name}> is not closed`);
    if (!root) fail(text, 0, "No root element found");
    return { root, text };
  }
  function resolveElementNs(el) {
    return el.scope.get(el.prefix ?? "") ?? null;
  }
  function resolveQName(el, qname) {
    const q = qname.trim();
    if (!q) return null;
    const { prefix, local: local2 } = splitName(q);
    if (!local2) return null;
    if (prefix === null) return { ns: el.scope.get("") ?? null, prefix: null, local: local2 };
    const ns = el.scope.get(prefix);
    return { ns: ns ?? null, prefix, local: local2 };
  }

  // src/core/patch.ts
  function applyEdits(source, edits) {
    const sorted = edits.map((e, i) => ({ e, i })).sort((a, b) => a.e.start - b.e.start || a.e.end - b.e.end || a.i - b.i).map((x) => x.e);
    let out = "";
    let cursor = 0;
    for (const e of sorted) {
      if (e.start < cursor) throw new Error(`Overlapping edits at offset ${e.start}`);
      if (e.end < e.start) throw new Error(`Invalid edit range ${e.start}-${e.end}`);
      out += source.slice(cursor, e.start) + e.text;
      cursor = e.end;
    }
    return out + source.slice(cursor);
  }

  // src/core/builtins.ts
  var BUILTIN_TYPE_GROUPS = {
    String: ["string", "normalizedString", "token", "language", "Name", "NCName", "ID", "IDREF", "anyURI", "QName"],
    Numeric: [
      "decimal",
      "integer",
      "int",
      "long",
      "short",
      "byte",
      "nonNegativeInteger",
      "positiveInteger",
      "nonPositiveInteger",
      "negativeInteger",
      "unsignedLong",
      "unsignedInt",
      "unsignedShort",
      "unsignedByte",
      "float",
      "double"
    ],
    "Date and time": ["date", "dateTime", "time", "duration", "gYear", "gYearMonth", "gMonth", "gMonthDay", "gDay"],
    Boolean: ["boolean"],
    Binary: ["base64Binary", "hexBinary"],
    Other: ["anyType", "anySimpleType"]
  };
  var BUILTIN_TYPES = new Set(Object.values(BUILTIN_TYPE_GROUPS).flat());
  var LEXICAL = {
    boolean: /^(true|false|1|0)$/,
    decimal: /^[+-]?(\d+(\.\d*)?|\.\d+)$/,
    integer: /^[+-]?\d+$/,
    int: /^[+-]?\d+$/,
    long: /^[+-]?\d+$/,
    short: /^[+-]?\d+$/,
    byte: /^[+-]?\d+$/,
    nonNegativeInteger: /^\+?\d+$/,
    positiveInteger: /^\+?\d+$/,
    unsignedLong: /^\+?\d+$/,
    unsignedInt: /^\+?\d+$/,
    unsignedShort: /^\+?\d+$/,
    unsignedByte: /^\+?\d+$/,
    float: /^([+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|[+-]?INF|NaN)$/,
    double: /^([+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|[+-]?INF|NaN)$/,
    date: /^-?\d{4,}-\d{2}-\d{2}(Z|[+-]\d{2}:\d{2})?$/,
    dateTime: /^-?\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/,
    time: /^\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/
  };
  function isLexicallyValid(builtinLocal, value) {
    const re = LEXICAL[builtinLocal];
    return re ? re.test(value.trim()) : true;
  }
  var NCNAME = /^[\p{L}_][\p{L}\p{N}_.\-\u00B7]*$/u;
  function isNCName(s) {
    return NCNAME.test(s);
  }

  // src/core/xsd-model.ts
  var XSD_NS = "http://www.w3.org/2001/XMLSchema";
  var XsdError = class extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
      this.name = "XsdError";
    }
    code;
  };
  var PARTICLE = /* @__PURE__ */ new Set(["element", "sequence", "choice", "all", "any", "group"]);
  var ATTR_LIKE = /* @__PURE__ */ new Set(["attribute", "attributeGroup", "anyAttribute"]);
  var GLOBAL_COMPONENTS = /* @__PURE__ */ new Set(["element", "complexType", "simpleType", "attribute", "group", "attributeGroup", "notation"]);
  var COMPOSITORS = /* @__PURE__ */ new Set(["sequence", "choice", "all"]);
  var KNOWN_KINDS = /* @__PURE__ */ new Set([
    "element",
    "attribute",
    "complexType",
    "simpleType",
    "sequence",
    "choice",
    "all",
    "group",
    "attributeGroup",
    "import",
    "include",
    "redefine",
    "any",
    "anyAttribute",
    "complexContent",
    "simpleContent"
  ]);
  var NO_CAPS = {
    rename: false,
    occurs: false,
    type: false,
    remove: false,
    move: false,
    duplicate: false,
    addChild: false,
    addAttribute: false
  };
  var XsdDocument = class _XsdDocument {
    constructor(source) {
      this.source = source;
      this.xml = parseXml(source);
      this.root = this.xml.root;
      if (!(resolveElementNs(this.root) === XSD_NS && this.root.local === "schema")) {
        throw new XsdError("NOT_XSD", "The root element is not an XML Schema <schema>.");
      }
      this.xsPrefix = this.root.prefix ?? "";
      this.targetNs = this.root.attrs.find((a) => a.name === "targetNamespace")?.value ?? "";
      this.eol = source.includes("\r\n") ? "\r\n" : "\n";
      this.assignIds(this.root, "r");
    }
    source;
    xml;
    root;
    byId = /* @__PURE__ */ new Map();
    targetNs;
    /** prefix used for XSD elements in this file ('' if XSD is the default namespace) */
    xsPrefix;
    eol;
    static parse(source) {
      return new _XsdDocument(source);
    }
    assignIds(el, id) {
      el.id = id;
      this.byId.set(id, el);
      el.children.forEach((c, i) => this.assignIds(c, `${id}.${i}`));
    }
    // ---------------------------------------------------------------- helpers
    isXsd(el, local2) {
      return resolveElementNs(el) === XSD_NS && (local2 === void 0 || el.local === local2);
    }
    attr(el, name) {
      return el.attrs.find((a) => a.name === name)?.value;
    }
    nameOf(el) {
      return this.attr(el, "name") ?? this.attr(el, "ref") ?? `<${el.local}>`;
    }
    xsChildren(el) {
      return el.children.filter((c) => this.isXsd(c));
    }
    get(id) {
      const el = this.byId.get(id);
      if (!el) throw new XsdError("NODE_NOT_FOUND", `Node ${id} no longer exists.`);
      return el;
    }
    *allElements(el = this.root) {
      yield el;
      for (const c of el.children) yield* this.allElements(c);
    }
    spaceOf(el) {
      if (!this.isXsd(el)) return null;
      switch (el.local) {
        case "element":
          return "element";
        case "complexType":
        case "simpleType":
          return "type";
        case "attribute":
          return "attribute";
        case "group":
          return "group";
        case "attributeGroup":
          return "attributeGroup";
        default:
          return null;
      }
    }
    refSpecs(el) {
      if (!this.isXsd(el)) return [];
      switch (el.local) {
        case "element":
          return [
            { attr: "ref", space: "element" },
            { attr: "type", space: "type" },
            { attr: "substitutionGroup", space: "element", list: true }
          ];
        case "attribute":
          return [{ attr: "ref", space: "attribute" }, { attr: "type", space: "type" }];
        case "group":
          return [{ attr: "ref", space: "group" }];
        case "attributeGroup":
          return [{ attr: "ref", space: "attributeGroup" }];
        case "extension":
        case "restriction":
          return [{ attr: "base", space: "type" }];
        case "list":
          return [{ attr: "itemType", space: "type" }];
        case "union":
          return [{ attr: "memberTypes", space: "type", list: true }];
        default:
          return [];
      }
    }
    /** Global component lookup by symbol space and local name (own target namespace only). */
    findGlobal(space, name) {
      return this.root.children.find((c) => this.spaceOf(c) === space && this.attr(c, "name") === name);
    }
    /**
     * Resolve a QName used in `from` to a global component of this file.
     * Returns 'external' when it belongs to another namespace.
     */
    resolveGlobal(from, qname, space) {
      const r = resolveQName(from, qname);
      if (!r) return void 0;
      if (r.prefix !== null && r.ns === null) return "unresolved-prefix";
      if ((r.ns ?? "") !== this.targetNs) return "external";
      return this.findGlobal(space, r.local);
    }
    tokens(a, list) {
      const raw = this.source.slice(a.valueStart, a.valueEnd);
      const out = [];
      const re = /\S+/g;
      let m;
      while (m = re.exec(raw)) {
        out.push({ text: m[0], start: a.valueStart + m.index, end: a.valueStart + m.index + m[0].length });
        if (!list) break;
      }
      return out;
    }
    collectRefs(target) {
      const space = this.spaceOf(target);
      const name = this.attr(target, "name");
      const hits = [];
      if (!space || !name || target.parent !== this.root) return hits;
      for (const el of this.allElements()) {
        for (const spec of this.refSpecs(el)) {
          if (spec.space !== space) continue;
          const a = el.attrs.find((x) => x.name === spec.attr);
          if (!a) continue;
          for (const tok of this.tokens(a, !!spec.list)) {
            const r = resolveQName(el, tok.text);
            if (r && (r.ns ?? "") === this.targetNs && r.local === name && !(r.prefix !== null && r.ns === null)) {
              hits.push({ el, attr: a, tok, prefix: r.prefix });
            }
          }
        }
      }
      return hits;
    }
    findReferences(id) {
      return this.collectRefs(this.get(id)).map((h2) => ({
        nodeId: h2.el.id,
        attr: h2.attr.name,
        line: this.lineAt(h2.attr.start)
      }));
    }
    lineAt(offset) {
      let line = 1;
      for (let i = this.source.indexOf("\n"); i !== -1 && i < offset; i = this.source.indexOf("\n", i + 1)) line++;
      return line;
    }
    builtinQName(local2) {
      return this.xsPrefix ? `${this.xsPrefix}:${local2}` : local2;
    }
    xsTag(local2) {
      return this.xsPrefix ? `${this.xsPrefix}:${local2}` : local2;
    }
    sourceOf(id) {
      const el = this.get(id);
      return { start: el.start, end: el.end, text: this.source.slice(el.start, el.end) };
    }
    // ------------------------------------------------------------------- tree
    tree(opts = {}) {
      return this.buildNode(this.root, false, opts.expandRefs ?? true, /* @__PURE__ */ new Set(), false);
    }
    kindOf(el) {
      if (el === this.root) return "schema";
      if (this.isXsd(el) && KNOWN_KINDS.has(el.local)) return el.local;
      return "other";
    }
    contentDerivation(ct) {
      return this.xsChildren(ct).find((c) => c.local === "complexContent" || c.local === "simpleContent");
    }
    anonType(el, kind) {
      return this.xsChildren(el).find((c) => c.local === kind);
    }
    compositorOf(ct) {
      return this.xsChildren(ct).find((c) => COMPOSITORS.has(c.local));
    }
    buildNode(el, ro, expandRefs, visiting, viaRef) {
      const kind = this.kindOf(el);
      const isGlobal = el.parent === this.root;
      const node = {
        id: el.id,
        kind,
        isGlobal,
        caps: { ...NO_CAPS },
        children: [],
        name: this.attr(el, "name"),
        ref: this.attr(el, "ref"),
        type: this.attr(el, "type")
      };
      if (viaRef) node.viaRef = true;
      const parent = el.parent;
      const parentKind = parent ? this.kindOf(parent) : void 0;
      const childList = (container, readOnly) => this.xsChildren(container).filter((c) => c.local !== "annotation").map((c) => this.buildNode(c, readOnly, expandRefs, visiting, viaRef));
      switch (kind) {
        case "schema":
          node.children = childList(el, false);
          node.caps.addChild = true;
          break;
        case "element": {
          node.min = this.attr(el, "minOccurs") ?? "1";
          node.max = this.attr(el, "maxOccurs") ?? "1";
          node.hasDefault = this.attr(el, "default") !== void 0 || this.attr(el, "fixed") !== void 0;
          const ct = this.anonType(el, "complexType");
          const st = this.anonType(el, "simpleType");
          if (ct) {
            node.anonymousType = "complex";
            node.children = this.childrenOfComplexType(ct, ro, expandRefs, visiting, viaRef);
          } else if (st) node.anonymousType = "simple";
          if (node.type) {
            const target = this.resolveGlobal(el, node.type, "type");
            if (target && typeof target !== "string") {
              node.typeTargetId = target.id;
              if (expandRefs && !ro && this.isXsd(target, "complexType") && !visiting.has(target.id) && visiting.size < 6) {
                visiting.add(target.id);
                node.children = this.childrenOfComplexType(target, ro, expandRefs, visiting, true);
                visiting.delete(target.id);
              }
            }
          }
          const hasRef = node.ref !== void 0;
          node.caps = {
            rename: !ro && !hasRef && node.name !== void 0,
            occurs: !ro && !isGlobal && !!parentKind && COMPOSITORS.has(parentKind),
            type: !ro && !hasRef && !ct && !st,
            remove: !ro,
            move: !ro,
            duplicate: !ro && !hasRef,
            addChild: !ro && !!ct && !!this.compositorOf(ct),
            addAttribute: !ro && !!ct && !this.contentDerivation(ct)
          };
          if (isGlobal) node.caps.occurs = false;
          break;
        }
        case "attribute":
          node.use = this.attr(el, "use") ?? "optional";
          node.hasDefault = this.attr(el, "default") !== void 0 || this.attr(el, "fixed") !== void 0;
          node.caps = {
            rename: !ro && node.ref === void 0 && node.name !== void 0,
            occurs: false,
            type: !ro && node.ref === void 0 && !this.anonType(el, "simpleType"),
            remove: !ro,
            move: !ro,
            duplicate: !ro && node.ref === void 0,
            addChild: false,
            addAttribute: false
          };
          if (this.anonType(el, "simpleType")) node.anonymousType = "simple";
          break;
        case "complexType": {
          const deriv = this.contentDerivation(el);
          if (deriv) {
            node.children = [this.buildNode(deriv, true, expandRefs, visiting, viaRef)];
          } else {
            node.children = this.childrenOfComplexType(el, ro, expandRefs, visiting, viaRef);
          }
          node.caps = {
            rename: !ro && isGlobal && !!node.name,
            occurs: false,
            type: false,
            remove: !ro && isGlobal,
            move: !ro && isGlobal,
            duplicate: !ro && isGlobal,
            addChild: !ro && !deriv && !!this.compositorOf(el),
            addAttribute: !ro && !deriv
          };
          break;
        }
        case "simpleType": {
          const r = this.xsChildren(el).find((c) => c.local === "restriction" || c.local === "list" || c.local === "union");
          if (r) node.type = this.attr(r, "base") ?? this.attr(r, "itemType") ?? this.attr(r, "memberTypes") ?? r.local;
          node.readOnlyReason = "Simple type facets are read-only in this version.";
          node.caps = { ...NO_CAPS, rename: !ro && isGlobal && !!node.name, remove: !ro && isGlobal, move: !ro && isGlobal, duplicate: !ro && isGlobal };
          break;
        }
        case "sequence":
        case "choice":
        case "all":
          node.min = this.attr(el, "minOccurs") ?? "1";
          node.max = this.attr(el, "maxOccurs") ?? "1";
          node.children = childList(el, ro);
          node.caps = {
            ...NO_CAPS,
            occurs: !ro && kind !== "all",
            remove: !ro,
            move: !ro,
            addChild: !ro
          };
          break;
        case "complexContent":
        case "simpleContent": {
          const d = this.xsChildren(el).find((c) => c.local === "extension" || c.local === "restriction");
          node.type = d ? this.attr(d, "base") : void 0;
          node.name = d ? d.local : void 0;
          node.readOnlyReason = `Derivation by ${d?.local ?? "extension/restriction"} is read-only in this version.`;
          break;
        }
        case "group":
        case "attributeGroup":
          node.readOnlyReason = `<${el.local}> is read-only in this version.`;
          node.caps.remove = !ro && !isGlobal;
          node.caps.move = !ro && !isGlobal;
          break;
        case "import":
        case "include":
        case "redefine":
          node.name = this.attr(el, "namespace") ?? this.attr(el, "schemaLocation");
          node.readOnlyReason = `<${el.local}> is read-only. Types from other schemas are shown as unresolved names.`;
          break;
        default:
          node.readOnlyReason = `<${el.local}> is not supported for visual editing and is preserved unchanged.`;
          break;
      }
      if (ro) node.caps = { ...NO_CAPS };
      return node;
    }
    childrenOfComplexType(ct, ro, expandRefs, visiting, viaRef) {
      const deriv = this.contentDerivation(ct);
      return this.xsChildren(ct).filter((c) => c.local !== "annotation").map((c) => this.buildNode(c, ro || !!deriv && c !== deriv, expandRefs, visiting, viaRef));
    }
    // ------------------------------------------------------- patch machinery
    commit(edits, message, extra = {}) {
      const next = applyEdits(this.source, edits);
      let doc;
      try {
        doc = _XsdDocument.parse(next);
      } catch (e) {
        throw new XsdError("PRODUCED_INVALID_XML", `The edit would produce invalid XML (${e.message}). Nothing was changed.`);
      }
      return { doc, message, warnings: [], ...extra };
    }
    attrEdits(el, changes) {
      const edits = [];
      let insertAt = el.attrs.length ? el.attrs[el.attrs.length - 1].end : el.nameEnd;
      for (const [name, value] of changes) {
        const a = el.attrs.find((x) => x.name === name);
        if (a) {
          if (value === null) edits.push({ start: a.wsStart, end: a.end, text: "" });
          else edits.push({ start: a.valueStart, end: a.valueEnd, text: escapeAttr(value, a.quote) });
        } else if (value !== null) {
          edits.push({ start: insertAt, end: insertAt, text: ` ${name}="${escapeAttr(value, '"')}"` });
        }
      }
      return edits;
    }
    indentAt(pos) {
      if (pos === 0) return "";
      const ls = this.source.lastIndexOf("\n", pos - 1) + 1;
      const ws = this.source.slice(ls, pos);
      return /^[ \t]*$/.test(ws) ? ws : null;
    }
    indentUnit() {
      const rootIndent = this.indentAt(this.root.start) ?? "";
      for (const c of this.root.children) {
        const ind = this.indentAt(c.start);
        if (ind !== null && ind.length > rootIndent.length && ind.startsWith(rootIndent)) return ind.slice(rootIndent.length);
      }
      return "  ";
    }
    /** The full-line range of an element when it sits alone on its lines; otherwise just the element. */
    blockRange(el) {
      const ls = el.start === 0 ? 0 : this.source.lastIndexOf("\n", el.start - 1) + 1;
      const leadingOk = /^[ \t]*$/.test(this.source.slice(ls, el.start));
      let i = el.end;
      while (i < this.source.length && (this.source[i] === " " || this.source[i] === "	")) i++;
      let nl = 0;
      if (this.source.startsWith("\r\n", i)) nl = 2;
      else if (this.source[i] === "\n") nl = 1;
      if (leadingOk && nl) return { start: ls, end: i + nl, full: true };
      return { start: el.start, end: el.end, full: false };
    }
    insertChildEdits(parent, index, nodeXml) {
      const parentIndent = this.indentAt(parent.start) ?? "";
      const eol = this.eol;
      const kids = parent.children;
      if (parent.selfClosing) {
        let ws = parent.openEnd - 2;
        while (ws > parent.nameEnd && /\s/.test(this.source[ws - 1])) ws--;
        const childIndent = parentIndent + this.indentUnit();
        return [{
          start: ws,
          end: parent.openEnd,
          text: `>${eol}${childIndent}${nodeXml}${eol}${parentIndent}</${parent.name}>`
        }];
      }
      if (kids.length === 0) {
        const childIndent = parentIndent + this.indentUnit();
        const between = this.source.slice(parent.openEnd, parent.closeStart);
        const text = `${eol}${childIndent}${nodeXml}${eol}${parentIndent}`;
        return [{ start: parent.openEnd, end: /^\s*$/.test(between) ? parent.closeStart : parent.openEnd, text: /^\s*$/.test(between) ? text : `${eol}${childIndent}${nodeXml}` }];
      }
      const ref = kids[index];
      if (ref) {
        const br2 = this.blockRange(ref);
        if (br2.full) return [{ start: br2.start, end: br2.start, text: `${this.indentAt(ref.start) ?? ""}${nodeXml}${eol}` }];
        return [{ start: ref.start, end: ref.start, text: nodeXml }];
      }
      const last = kids[kids.length - 1];
      const br = this.blockRange(last);
      if (br.full) return [{ start: br.end, end: br.end, text: `${this.indentAt(last.start) ?? ""}${nodeXml}${eol}` }];
      return [{ start: last.end, end: last.end, text: nodeXml }];
    }
    uniqueName(parent, base, tag) {
      const taken = new Set(
        parent.children.filter((c) => this.isXsd(c) && (tag === "*" || c.local === tag)).map((c) => this.attr(c, "name"))
      );
      if (!taken.has(base)) return base;
      for (let i = 2; ; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
    }
    // ------------------------------------------------------------ operations
    /** Change minOccurs / maxOccurs of an element or sequence/choice. Defaults ("1") are omitted. */
    setOccurs(id, min, max) {
      const el = this.get(id);
      const node = this.nodeFor(el);
      if (!node.caps.occurs) throw new XsdError("NOT_ALLOWED", "Occurrence cannot be changed on this node.");
      min = min.trim();
      max = max.trim();
      if (!/^\d+$/.test(min)) throw new XsdError("INVALID_OCCURS", "Minimum must be a whole number (0 or more).");
      if (max !== "unbounded" && !/^\d+$/.test(max)) throw new XsdError("INVALID_OCCURS", 'Maximum must be a whole number or "unbounded".');
      if (max !== "unbounded" && Number(max) < 1) throw new XsdError("INVALID_OCCURS", "Maximum must be 1 or more.");
      if (max !== "unbounded" && Number(max) < Number(min)) throw new XsdError("INVALID_OCCURS", "Maximum cannot be smaller than minimum.");
      const min0 = String(Number(min));
      if (el.parent && this.isXsd(el.parent, "all") && !(["0", "1"].includes(min0) && max === "1")) {
        throw new XsdError("INVALID_OCCURS", "Children of <all> can only be 0..1 or 1..1.");
      }
      const curMin = this.attr(el, "minOccurs") ?? "1";
      const curMax = this.attr(el, "maxOccurs") ?? "1";
      const changes = [];
      if (min0 !== String(Number(curMin))) changes.push(["minOccurs", min0 === "1" ? null : min0]);
      if (max !== curMax) changes.push(["maxOccurs", max === "1" ? null : max]);
      if (!changes.length) return { doc: this, message: "No change", warnings: [] };
      return this.commit(this.attrEdits(el, changes), `Set occurrence of "${this.nameOf(el)}" to ${min0}..${max === "unbounded" ? "*" : max}`);
    }
    /** Change use= of an attribute (optional is the default and is omitted). */
    setUse(id, use) {
      const el = this.get(id);
      if (!this.isXsd(el, "attribute") || !this.nodeFor(el).caps.remove) throw new XsdError("NOT_ALLOWED", 'Only attributes have a "use" setting.');
      const cur = this.attr(el, "use") ?? "optional";
      if (cur === use) return { doc: this, message: "No change", warnings: [] };
      return this.commit(this.attrEdits(el, [["use", use === "optional" ? null : use]]), `Set "${this.nameOf(el)}" to ${use}`);
    }
    findNameConflict(el, newName) {
      const parent = el.parent;
      if (!parent) return false;
      const space = this.spaceOf(el);
      return parent.children.some((c) => {
        if (c === el || !this.isXsd(c)) return false;
        if (this.attr(c, "name") !== newName) return false;
        return parent === this.root ? this.spaceOf(c) === space : c.local === el.local;
      });
    }
    renamePreview(id) {
      const el = this.get(id);
      return { references: this.collectRefs(el).length, isGlobal: el.parent === this.root };
    }
    rename(id, newName) {
      const el = this.get(id);
      const node = this.nodeFor(el);
      if (!node.caps.rename) throw new XsdError("NOT_ALLOWED", node.ref ? "This is a reference. Rename the element it points to instead." : "This node cannot be renamed.");
      newName = newName.trim();
      const nameAttr = el.attrs.find((a) => a.name === "name");
      if (newName === nameAttr.value) return { doc: this, message: "No change", warnings: [] };
      if (!isNCName(newName)) throw new XsdError("INVALID_NAME", `"${newName}" is not a valid XML name. Use letters, digits, "_", "-" or "." and do not start with a digit.`);
      if (this.findNameConflict(el, newName)) throw new XsdError("DUPLICATE_NAME", `"${newName}" already exists in this scope.`);
      const edits = [{ start: nameAttr.valueStart, end: nameAttr.valueEnd, text: escapeAttr(newName, nameAttr.quote) }];
      const hits = el.parent === this.root ? this.collectRefs(el) : [];
      for (const h2 of hits) {
        edits.push({ start: h2.tok.start, end: h2.tok.end, text: (h2.prefix ? `${h2.prefix}:` : "") + newName });
      }
      const warnings = el.parent === this.root ? ["References outside this file (other schemas, mappings, flow steps) are not updated."] : [];
      return this.commit(
        edits,
        `Renamed "${nameAttr.value}" to "${newName}"${hits.length ? ` (${hits.length} reference${hits.length === 1 ? "" : "s"} updated)` : ""}`,
        { warnings, referencesUpdated: hits.length }
      );
    }
    /** `typeQName` is written exactly as given (use builtinQName() for XSD built-ins). */
    setType(id, typeQName, opts = {}) {
      const el = this.get(id);
      const node = this.nodeFor(el);
      if (!node.caps.type) throw new XsdError("NOT_ALLOWED", "The type of this node cannot be changed (it has an inline type or is a reference).");
      typeQName = typeQName.trim();
      const r = resolveQName(el, typeQName);
      if (!r || !isNCName(r.local)) throw new XsdError("INVALID_TYPE", `"${typeQName}" is not a valid type name.`);
      if (r.prefix !== null && r.ns === null) throw new XsdError("INVALID_TYPE", `The prefix "${r.prefix}" is not declared in this schema.`);
      const warnings = [];
      let builtinLocal = null;
      if (r.ns === XSD_NS) {
        if (!BUILTIN_TYPES.has(r.local)) throw new XsdError("INVALID_TYPE", `"${r.local}" is not an XML Schema built-in type.`);
        builtinLocal = r.local;
      } else if ((r.ns ?? "") === this.targetNs) {
        if (!this.findGlobal("type", r.local)) throw new XsdError("INVALID_TYPE", `This schema does not define a type named "${r.local}".`);
      } else {
        warnings.push(`Type "${typeQName}" comes from another namespace; make sure it is imported.`);
      }
      const changes = [["type", typeQName]];
      if (builtinLocal) {
        for (const attrName of ["default", "fixed"]) {
          const v = this.attr(el, attrName);
          if (v !== void 0 && !isLexicallyValid(builtinLocal, v)) {
            if (opts.clearDefaultFixed) changes.push([attrName, null]);
            else warnings.push(`The ${attrName} value "${v}" is not valid for ${builtinLocal}. Clear it or change it.`);
          }
        }
      }
      return this.commit(this.attrEdits(el, changes), `Changed type of "${this.nameOf(el)}" to ${typeQName}`, { warnings });
    }
    containerForChildren(el) {
      if (el === this.root || COMPOSITORS.has(el.local)) return el;
      if (this.isXsd(el, "complexType")) return this.compositorOf(el) ?? null;
      if (this.isXsd(el, "element")) {
        const ct = this.anonType(el, "complexType");
        return ct ? this.compositorOf(ct) ?? null : null;
      }
      return null;
    }
    containerForAttrs(el) {
      let ct;
      if (this.isXsd(el, "complexType")) ct = el;
      else if (this.isXsd(el, "element")) ct = this.anonType(el, "complexType");
      return ct && !this.contentDerivation(ct) ? ct : null;
    }
    /**
     * Add a new element. `parentId` may be a sequence/choice/all, the schema root (adds a global
     * element), a complex type, or an element with an inline complex type. `index` is the position
     * among the container's child elements (default: append).
     */
    addElement(parentId, index, opts = {}) {
      const el = this.get(parentId);
      const container = this.containerForChildren(el);
      if (!container) throw new XsdError("NOT_ALLOWED", "Elements can only be added to a sequence, choice, all, or the schema itself.");
      if (container !== this.root && !this.nodeFor(container).caps.addChild) {
        throw new XsdError("NOT_ALLOWED", "This container is read-only.");
      }
      const name = opts.name ?? this.uniqueName(container, "NewElement", "element");
      if (!isNCName(name)) throw new XsdError("INVALID_NAME", `"${name}" is not a valid XML name.`);
      if (this.xsChildren(container).some((c) => c.local === "element" && this.attr(c, "name") === name)) {
        throw new XsdError("DUPLICATE_NAME", `"${name}" already exists in this scope.`);
      }
      const type = opts.type ?? this.builtinQName("string");
      const idx = Math.max(0, Math.min(index ?? container.children.length, container.children.length));
      const xml = `<${this.xsTag("element")} name="${escapeAttr(name, '"')}" type="${escapeAttr(type, '"')}"/>`;
      const res = this.commit(this.insertChildEdits(container, idx, xml), `Added element "${name}"`);
      res.newId = `${container.id}.${idx}`;
      return res;
    }
    addAttribute(containerId, opts = {}) {
      const el = this.get(containerId);
      const ct = this.containerForAttrs(el);
      if (!ct) throw new XsdError("NOT_ALLOWED", "Attributes can only be added to a complex type or an element with an inline complex type (without extension/restriction).");
      const name = opts.name ?? this.uniqueName(ct, "NewAttribute", "attribute");
      if (!isNCName(name)) throw new XsdError("INVALID_NAME", `"${name}" is not a valid XML name.`);
      if (this.xsChildren(ct).some((c) => c.local === "attribute" && this.attr(c, "name") === name)) {
        throw new XsdError("DUPLICATE_NAME", `"${name}" already exists in this scope.`);
      }
      const anyAttr = ct.children.findIndex((c) => this.isXsd(c, "anyAttribute"));
      const idx = anyAttr === -1 ? ct.children.length : anyAttr;
      const type = opts.type ?? this.builtinQName("string");
      const xml = `<${this.xsTag("attribute")} name="${escapeAttr(name, '"')}" type="${escapeAttr(type, '"')}"/>`;
      const res = this.commit(this.insertChildEdits(ct, idx, xml), `Added attribute "${name}"`);
      res.newId = `${ct.id}.${idx}`;
      return res;
    }
    removeNode(id) {
      const el = this.get(id);
      const node = this.nodeFor(el);
      if (!node.caps.remove) throw new XsdError("NOT_ALLOWED", "This node cannot be removed.");
      const refs = this.collectRefs(el);
      if (refs.length) {
        throw new XsdError("HAS_REFERENCES", `"${this.nameOf(el)}" is used by ${refs.length} reference${refs.length === 1 ? "" : "s"} (e.g. line ${this.lineAt(refs[0].attr.start)}). Remove or change those first.`);
      }
      const br = this.blockRange(el);
      return this.commit([{ start: br.start, end: br.end, text: "" }], `Removed ${el.local} "${this.nameOf(el)}"`);
    }
    moveClass(el) {
      if (el.parent === this.root) return GLOBAL_COMPONENTS.has(el.local) ? "global" : `fixed:${el.local}`;
      if (PARTICLE.has(el.local)) return "particle";
      if (ATTR_LIKE.has(el.local)) return "attr";
      return `fixed:${el.local}`;
    }
    moveNode(id, delta) {
      const el = this.get(id);
      if (!this.nodeFor(el).caps.move) throw new XsdError("NOT_ALLOWED", "This node cannot be moved.");
      const sibs = el.parent.children;
      const cls = this.moveClass(el);
      let i = sibs.indexOf(el) + delta;
      while (i >= 0 && i < sibs.length && (!this.isXsd(sibs[i]) || sibs[i].local === "annotation")) i += delta;
      if (i < 0 || i >= sibs.length || this.moveClass(sibs[i]) !== cls) return { doc: this, message: "No change", warnings: [] };
      const other = sibs[i];
      const [a, b] = delta < 0 ? [other, el] : [el, other];
      const ra = this.blockRange(a);
      const rb = this.blockRange(b);
      if (!ra.full || !rb.full) throw new XsdError("UNSUPPORTED_LAYOUT", 'These nodes share a line with other content. Use "Edit in XML" to reorder them.');
      const ta = this.source.slice(ra.start, ra.end);
      const tb = this.source.slice(rb.start, rb.end);
      const res = this.commit(
        [{ start: ra.start, end: ra.end, text: tb }, { start: rb.start, end: rb.end, text: ta }],
        `Moved "${this.nameOf(el)}" ${delta < 0 ? "up" : "down"}`
      );
      res.newId = other.id;
      return res;
    }
    duplicateNode(id) {
      const el = this.get(id);
      if (!this.nodeFor(el).caps.duplicate) throw new XsdError("NOT_ALLOWED", "This node cannot be duplicated.");
      const br = this.blockRange(el);
      if (!br.full) throw new XsdError("UNSUPPORTED_LAYOUT", 'This node shares a line with other content. Use "Edit in XML" to copy it.');
      const nameAttr = el.attrs.find((a) => a.name === "name");
      const base = `${nameAttr.value}Copy`;
      const taken = new Set(el.parent.children.map((c) => this.attr(c, "name")));
      let newName = base;
      for (let n = 2; taken.has(newName); n++) newName = `${base}${n}`;
      const copy = this.source.slice(el.start, nameAttr.valueStart) + escapeAttr(newName, nameAttr.quote) + this.source.slice(nameAttr.valueEnd, el.end);
      const indent = this.indentAt(el.start) ?? "";
      const res = this.commit([{ start: br.end, end: br.end, text: `${indent}${copy}${this.eol}` }], `Duplicated "${nameAttr.value}" as "${newName}"`);
      res.newId = `${el.parent.id}.${el.parent.children.indexOf(el) + 1}`;
      return res;
    }
    /** Replace the whole document text (used by the "Edit in XML" escape hatch). */
    static fromText(text) {
      return _XsdDocument.parse(text);
    }
    nodeFor(el) {
      const ro = this.hasReadOnlyAncestor(el);
      return this.buildNode(el, ro, false, /* @__PURE__ */ new Set(), false);
    }
    hasReadOnlyAncestor(el) {
      for (let p = el.parent; p; p = p.parent) {
        if (!this.isXsd(p)) return true;
        if (["complexContent", "simpleContent", "simpleType", "group", "attributeGroup", "redefine"].includes(p.local) && p !== el) return true;
      }
      return false;
    }
  };

  // src/core/validate.ts
  function validate(doc) {
    const issues = [];
    const add = (level, el, message) => issues.push({ level, nodeId: el?.id, line: el ? doc.lineAt(el.start) : void 0, message });
    const usedTypes = /* @__PURE__ */ new Set();
    const globalNames = /* @__PURE__ */ new Map();
    for (const el of doc.allElements()) {
      if (!doc.isXsd(el)) continue;
      const name = doc.attr(el, "name");
      if (name !== void 0 && !isNCName(name)) add("error", el, `"${name}" is not a valid XML name.`);
      if (["element", "attribute"].includes(el.local) && doc.attr(el, "ref") !== void 0) {
        if (doc.attr(el, "type") !== void 0) add("error", el, `<${el.local}> cannot have both ref and type.`);
        if (name !== void 0) add("error", el, `<${el.local}> cannot have both ref and name.`);
      }
      const min = doc.attr(el, "minOccurs");
      const max = doc.attr(el, "maxOccurs");
      if (min !== void 0 && !/^\d+$/.test(min)) add("error", el, `minOccurs "${min}" is not a whole number.`);
      if (max !== void 0 && max !== "unbounded" && !/^\d+$/.test(max)) add("error", el, `maxOccurs "${max}" is not valid.`);
      if (min !== void 0 && max !== void 0 && /^\d+$/.test(min) && /^\d+$/.test(max) && Number(max) < Number(min)) {
        add("error", el, `maxOccurs (${max}) is smaller than minOccurs (${min}).`);
      }
      if (name !== void 0 && el.parent) {
        if (el.parent === doc.root) {
          const space = el.local === "complexType" || el.local === "simpleType" ? "type" : el.local;
          const key = `${space}:${name}`;
          if (globalNames.has(key)) add("error", el, `Duplicate global ${space} "${name}" (also at line ${globalNames.get(key)}).`);
          else globalNames.set(key, String(doc.lineAt(el.start)));
        } else if (["element", "attribute"].includes(el.local)) {
          const dup = el.parent.children.some((c) => c !== el && c.start < el.start && doc.isXsd(c, el.local) && doc.attr(c, "name") === name);
          if (dup) add("error", el, `Duplicate ${el.local} "${name}" in the same scope.`);
        }
      }
      const checks = [];
      if (el.local === "element") checks.push(["type", "type"], ["ref", "element"]);
      else if (el.local === "attribute") checks.push(["type", "type"], ["ref", "attribute"]);
      else if (el.local === "group") checks.push(["ref", "group"]);
      else if (el.local === "attributeGroup") checks.push(["ref", "attributeGroup"]);
      else if (el.local === "extension" || el.local === "restriction") checks.push(["base", "type"]);
      for (const [attr, space] of checks) {
        const v = doc.attr(el, attr);
        if (v === void 0) continue;
        const r = resolveQName(el, v);
        if (!r) {
          add("error", el, `${attr} is empty.`);
          continue;
        }
        if (r.prefix !== null && r.ns === null) {
          add("error", el, `Prefix "${r.prefix}" in ${attr}="${v}" is not declared.`);
          continue;
        }
        if (r.ns === XSD_NS) continue;
        if ((r.ns ?? "") === doc.targetNs) {
          const target = doc.findGlobal(space, r.local);
          if (!target) add("error", el, `${attr}="${v}" does not match any ${space === "type" ? "type" : space} in this schema.`);
          else if (space === "type") usedTypes.add(r.local);
        } else {
          add("warning", el, `${attr}="${v}" is from another namespace. Make sure it is imported.`);
        }
      }
    }
    for (const el of doc.root.children) {
      if ((el.local === "complexType" || el.local === "simpleType") && doc.isXsd(el)) {
        const n = doc.attr(el, "name");
        if (n && !usedTypes.has(n) && doc.findReferences(el.id).length === 0) {
          add("warning", el, `Type "${n}" is not used in this schema.`);
        }
      }
    }
    return issues;
  }
  var hasErrors = (issues) => issues.some((i) => i.level === "error");

  // src/ui/styles.ts
  var STYLES = `
:host { all: initial; }
* { box-sizing: border-box; }
.scrim {
  --ink: #1d2d3e; --muted: #5b6b7b; --line: #d9dee4; --surface: #ffffff; --wash: #f4f6f8;
  --accent: #0a6ed1; --accent-wash: #e3effb; --danger: #bb0000; --warn: #a35200; --ok: #107e3e;
  --lock: #8a97a5;
  position: fixed; inset: 0; z-index: 2147483000; background: rgba(13, 24, 36, .45);
  display: flex; align-items: center; justify-content: center;
  font: 14px/1.4 "72", "72full", Arial, Helvetica, sans-serif; color: var(--ink);
}
@media (prefers-color-scheme: dark) {
  .scrim {
    --ink: #e8edf2; --muted: #9eacba; --line: #3a4856; --surface: #1c2733; --wash: #243140;
    --accent: #6cb4ff; --accent-wash: #1c3550; --danger: #ff8a8a; --warn: #ffb15c; --ok: #5fd08a; --lock: #7d8b99;
  }
}
.win {
  width: min(1280px, 96vw); height: min(860px, 94vh); background: var(--surface);
  border: 1px solid var(--line); border-radius: 6px; display: grid;
  grid-template-rows: auto 1fr auto; overflow: hidden; box-shadow: 0 12px 40px rgba(0,0,0,.35);
}
.bar { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--line); background: var(--wash); flex-wrap: wrap; }
.bar h1 { font-size: 15px; margin: 0 8px 0 0; font-weight: 600; white-space: nowrap; max-width: 36ch; overflow: hidden; text-overflow: ellipsis; }
.bar .grow { flex: 1; }
.badge { font-size: 12px; color: var(--muted); border: 1px solid var(--line); border-radius: 10px; padding: 1px 8px; }
.badge.dirty { color: var(--warn); border-color: var(--warn); }
button, select, input, textarea { font: inherit; color: inherit; }
button {
  background: var(--surface); border: 1px solid var(--line); border-radius: 4px;
  padding: 4px 10px; cursor: pointer;
}
button:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
button.primary:hover:not(:disabled) { color: #fff; filter: brightness(1.08); }
button.danger:hover:not(:disabled) { border-color: var(--danger); color: var(--danger); }
button:disabled { opacity: .45; cursor: default; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
input[type=text], input[type=search], select, textarea {
  background: var(--surface); border: 1px solid var(--line); border-radius: 4px; padding: 4px 8px; min-width: 0;
}
input:disabled, select:disabled { background: var(--wash); color: var(--muted); }
.main { display: grid; grid-template-columns: minmax(300px, 1fr) 340px; min-height: 0; }
.tree { overflow: auto; padding: 6px 0; border-right: 1px solid var(--line); outline: none; }
.row {
  display: flex; align-items: center; gap: 6px; padding: 2px 10px 2px 0; cursor: default;
  white-space: nowrap; min-height: 26px;
}
.row:hover { background: var(--wash); }
.row[aria-selected=true] { background: var(--accent-wash); box-shadow: inset 3px 0 0 var(--accent); }
.twisty { width: 18px; text-align: center; color: var(--muted); user-select: none; cursor: pointer; flex: none; }
.kind { font-size: 11px; color: var(--muted); border: 1px solid var(--line); border-radius: 3px; padding: 0 4px; min-width: 24px; text-align: center; flex: none; }
.nm { font-weight: 600; }
.nm.ref { font-style: italic; font-weight: 500; }
.ty { color: var(--muted); }
.occ { color: var(--accent); font-variant-numeric: tabular-nums; }
.lock { color: var(--lock); font-size: 12px; }
.row.via .nm, .row.via .ty { opacity: .72; }
.row.bad { text-decoration: underline wavy var(--danger); text-underline-offset: 3px; }
.side { overflow: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
.side h2 { font-size: 14px; margin: 0; }
.field { display: grid; gap: 3px; }
.field label { color: var(--muted); font-size: 12px; }
.field .pair { display: flex; gap: 6px; align-items: center; }
.field .pair input { width: 5.5em; }
.note { font-size: 12px; color: var(--muted); border-left: 3px solid var(--line); padding: 2px 8px; }
.note.warn { border-color: var(--warn); color: var(--warn); }
.actions { display: flex; flex-wrap: wrap; gap: 6px; }
.empty { color: var(--muted); padding: 24px 16px; }
.bottom { border-top: 1px solid var(--line); height: 210px; display: grid; grid-template-rows: auto 1fr; min-height: 0; }
.tabs { display: flex; gap: 2px; padding: 0 8px; background: var(--wash); border-bottom: 1px solid var(--line); align-items: center; }
.tab { border: none; border-bottom: 2px solid transparent; border-radius: 0; background: none; padding: 6px 10px; }
.tab[aria-selected=true] { border-bottom-color: var(--accent); font-weight: 600; }
.pane { overflow: auto; padding: 8px 12px; font-size: 13px; min-height: 0; }
.pane pre { margin: 0; font: 12px/1.45 ui-monospace, "Cascadia Mono", Consolas, monospace; white-space: pre; }
.pane textarea { width: 100%; height: calc(100% - 34px); font: 12px/1.45 ui-monospace, Consolas, monospace; resize: none; white-space: pre; }
.issue { display: flex; gap: 8px; padding: 2px 0; cursor: pointer; }
.issue:hover { background: var(--wash); }
.issue .lv { width: 64px; flex: none; }
.issue.error .lv { color: var(--danger); } .issue.warning .lv { color: var(--warn); }
.ok { color: var(--ok); }
.toast { position: absolute; left: 50%; bottom: 232px; transform: translateX(-50%); max-width: 70ch; padding: 8px 14px; border-radius: 4px; background: var(--ink); color: var(--surface); font-size: 13px; }
.toast.error { background: var(--danger); color: #fff; }
.fatal { padding: 32px; max-width: 70ch; display: grid; gap: 12px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.fab {
  position: fixed; right: 92px; bottom: 18px; z-index: 2147482000; padding: 8px 14px; border-radius: 18px;
  background: #0a6ed1; color: #fff; border: none; box-shadow: 0 2px 10px rgba(0,0,0,.3);
  font: 14px "72", Arial, sans-serif; cursor: pointer;
}
@media (max-width: 800px) { .main { grid-template-columns: 1fr; } .side { border-top: 1px solid var(--line); } }
@media (prefers-reduced-motion: no-preference) { .toast { animation: pop .15s ease-out; } }
@keyframes pop { from { opacity: 0; transform: translate(-50%, 6px); } }
`;

  // src/ui/editor.ts
  var MAX_EDITABLE_BYTES = 5 * 1024 * 1024;
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props ?? {})) {
      if (v === void 0 || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k in el && k !== "list") el[k] = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of kids) if (c) el.append(c);
    return el;
  }
  var KIND_LABEL = {
    schema: "xsd",
    element: "el",
    attribute: "at",
    complexType: "ct",
    simpleType: "st",
    sequence: "seq",
    choice: "alt",
    all: "all",
    group: "grp",
    attributeGroup: "ag",
    import: "imp",
    include: "inc",
    redefine: "red",
    any: "any",
    anyAttribute: "any@",
    complexContent: "cc",
    simpleContent: "sc",
    other: "?"
  };
  var occLabel = (n) => n.min !== void 0 && n.max !== void 0 ? `[${n.min}..${n.max === "unbounded" ? "*" : n.max}]` : "";
  function mountEditor(host, opts) {
    const style = h("style");
    style.textContent = STYLES;
    const scrim = h("div", { class: "scrim", role: "dialog", "aria-modal": "true", "aria-label": `Schema editor: ${opts.title}` });
    host.append(style, scrim);
    const destroy = () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      scrim.remove();
      style.remove();
    };
    let readOnlyReason = opts.readOnlyReason;
    if (!readOnlyReason && new Blob([opts.text]).size > MAX_EDITABLE_BYTES) {
      readOnlyReason = "This file is larger than 5 MB, so it opens read-only.";
    }
    let original;
    try {
      original = XsdDocument.parse(opts.text);
    } catch (e) {
      const msg = e instanceof XmlSyntaxError || e instanceof XsdError ? e.message : String(e);
      scrim.append(h(
        "div",
        { class: "win" },
        h(
          "div",
          { class: "fatal" },
          h("h1", null, "This schema cannot be opened"),
          h("div", null, msg),
          h("div", { class: "note" }, "The file was not changed."),
          h("div", null, h("button", { onClick: () => {
            destroy();
            opts.onClose();
          } }, "Close"))
        )
      ));
      return { destroy };
    }
    let baseline = original;
    let history = [{ doc: original, selected: "r", message: "Opened" }];
    let pos = 0;
    let selected = "r";
    let query = "";
    let tab = "problems";
    let issues = validate(original);
    let toast = null;
    let toastTimer;
    let saving = false;
    let savedOnce = false;
    const expanded = /* @__PURE__ */ new Map();
    const cur = () => history[pos].doc;
    const dirty = () => cur().source !== baseline.source;
    const readOnly = () => !!readOnlyReason;
    const onBeforeUnload = (e) => {
      if (dirty()) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    const say = (text, error = false) => {
      toast = { text, error };
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => {
        toast = null;
        render();
      }, error ? 7e3 : 3500);
    };
    function push(doc, message, sel) {
      history = history.slice(0, pos + 1);
      const nextSel = sel ?? selected;
      selected = doc.byId.has(nextSel) ? nextSel : "r";
      history.push({ doc, selected, message });
      pos = history.length - 1;
      issues = validate(doc);
    }
    function run(fn) {
      if (readOnly()) return say(readOnlyReason, true);
      try {
        const r = fn(cur());
        if (r.doc !== cur()) {
          push(r.doc, r.message, r.newId);
          say([r.message, ...r.warnings].join(" \u2014 "));
        }
      } catch (e) {
        if (e instanceof XsdError || e instanceof XmlSyntaxError) say(e.message, true);
        else throw e;
      }
      render();
    }
    const undo = () => {
      if (pos > 0) {
        pos--;
        selected = history[pos].selected;
        issues = validate(cur());
        render();
      }
    };
    const redo = () => {
      if (pos < history.length - 1) {
        pos++;
        selected = history[pos].selected;
        issues = validate(cur());
        render();
      }
    };
    const revert = () => {
      if (dirty() && !confirm("Discard all unsaved changes?")) return;
      history = [{ doc: baseline, selected: "r", message: "Opened" }];
      pos = 0;
      selected = "r";
      issues = validate(baseline);
      render();
    };
    const close = () => {
      if (dirty() && !confirm("You have unsaved changes. Close without saving?")) return;
      destroy();
      opts.onClose();
    };
    async function save() {
      if (!opts.onSave || readOnly() || saving) return;
      issues = validate(cur());
      if (hasErrors(issues)) {
        tab = "problems";
        say("Fix the errors in the Problems tab before saving.", true);
        return render();
      }
      saving = true;
      render();
      try {
        await opts.onSave(cur().source);
        baseline = cur();
        savedOnce = true;
        say("Saved.");
      } catch (e) {
        say(`Save failed: ${e.message}`, true);
      }
      saving = false;
      render();
    }
    const flat = /* @__PURE__ */ new Map();
    function indexTree(n) {
      if (!flat.has(n.id)) flat.set(n.id, n);
      n.children.forEach(indexTree);
    }
    const matches = (n) => {
      const q = query.toLowerCase();
      return !q || [n.name, n.ref, n.type].some((s) => s?.toLowerCase().includes(q));
    };
    const visible = (n) => matches(n) || n.children.some(visible);
    const isExpanded = (key, n) => query ? true : expanded.get(key) ?? !n.children[0]?.viaRef;
    const issueNodes = () => new Set(issues.filter((i) => i.level === "error" && i.nodeId).map((i) => i.nodeId));
    function rows(n, level, key, out, bad, keys) {
      if (query && !visible(n)) return;
      const k = `${key}/${n.id}`;
      keys.push({ key: k, n });
      const open = isExpanded(k, n);
      const label = n.name ?? n.ref ?? (n.kind === "sequence" || n.kind === "choice" || n.kind === "all" ? `<${n.kind}>` : `<${n.kind}>`);
      const row = h(
        "div",
        {
          class: `row${n.viaRef ? " via" : ""}${bad.has(n.id) ? " bad" : ""}`,
          role: "treeitem",
          "aria-level": String(level + 1),
          "aria-selected": String(n.id === selected),
          "aria-expanded": n.children.length ? String(open) : null,
          "data-key": k,
          style: `padding-left:${6 + level * 18}px`,
          tabIndex: n.id === selected ? 0 : -1,
          onClick: () => {
            selected = n.id;
            render();
          }
        },
        h(
          "span",
          { class: "twisty", onClick: (e) => {
            e.stopPropagation();
            if (n.children.length) {
              expanded.set(k, !open);
              render();
            }
          } },
          n.children.length ? open ? "\u25BE" : "\u25B8" : ""
        ),
        h("span", { class: "kind", title: n.kind }, KIND_LABEL[n.kind] ?? "?"),
        h("span", { class: `nm${n.ref && !n.name ? " ref" : ""}` }, label),
        n.type && h("span", { class: "ty" }, n.kind === "complexContent" || n.kind === "simpleContent" ? `base ${n.type}` : `: ${n.type}`),
        n.kind === "attribute" && n.use === "required" && h("span", { class: "occ" }, "[required]"),
        occLabel(n) && h("span", { class: "occ" }, occLabel(n)),
        n.readOnlyReason && h("span", { class: "lock", title: n.readOnlyReason }, "\u{1F512} read-only")
      );
      out.push(row);
      if (open) n.children.forEach((c) => rows(c, level + 1, k, out, bad, keys));
    }
    function typeOptions(doc) {
      const dl = h("datalist", { id: "types" });
      for (const group of Object.values(BUILTIN_TYPE_GROUPS)) for (const t of group) dl.append(h("option", { value: doc.builtinQName(t) }));
      const prefixes = [...doc.root.scope.entries()].filter(([, uri]) => uri === doc.targetNs && doc.targetNs !== "");
      const tp = prefixes[0]?.[0];
      for (const c of doc.root.children) {
        if (doc.isXsd(c) && (c.local === "complexType" || c.local === "simpleType")) {
          const nm = doc.attr(c, "name");
          if (nm) dl.append(h("option", { value: tp ? `${tp}:${nm}` : nm }));
        }
      }
      return dl;
    }
    function sideContent(doc) {
      const n = flat.get(selected);
      if (!n) return h("div", { class: "empty" }, "Select a node to see its properties.");
      const dis = readOnly();
      const el = doc.get(n.id);
      const box = h("div", { class: "side" });
      box.append(h("h2", null, `${n.name ?? n.ref ?? n.kind} `, h("span", { class: "ty" }, `(${n.kind})`)));
      if (savedOnce && opts.afterSave) {
        box.append(h(
          "div",
          { class: "note warn" },
          opts.afterSave.message,
          opts.afterSave.action && h(
            "div",
            { style: "margin-top:6px" },
            h("button", { onClick: opts.afterSave.action }, opts.afterSave.actionLabel ?? "Reload page")
          )
        ));
      }
      if (readOnly()) box.append(h("div", { class: "note warn" }, readOnlyReason));
      else if (opts.notice) box.append(h("div", { class: "note" }, opts.notice));
      if (n.readOnlyReason) box.append(h("div", { class: "note" }, n.readOnlyReason));
      if (n.viaRef) {
        let g = el;
        while (g && g.parent !== doc.root) g = g.parent;
        const uses = g ? doc.findReferences(g.id).length : 0;
        box.append(h(
          "div",
          { class: "note warn" },
          `Shown from type "${g ? doc.nameOf(g) : "?"}". Changes here edit the type and affect ${uses} use${uses === 1 ? "" : "s"}.`
        ));
      }
      const nameIn = h("input", {
        type: "text",
        id: "f-name",
        value: n.name ?? "",
        disabled: dis || !n.caps.rename,
        spellcheck: false,
        onChange: (e) => {
          const val = e.target.value;
          const pv = cur().renamePreview(n.id);
          if (pv.isGlobal && pv.references > 0 && !confirm(`Renaming "${n.name}" updates ${pv.references} reference${pv.references === 1 ? "" : "s"} in this file.
References in other schemas, mappings or flow steps are NOT updated.

Continue?`)) {
            render();
            return;
          }
          run((d) => d.rename(n.id, val));
        }
      });
      box.append(h("div", { class: "field" }, h("label", { for: "f-name" }, "Name"), nameIn));
      if (n.kind === "element" || n.kind === "attribute") {
        const tIn = h("input", {
          type: "text",
          id: "f-type",
          value: n.type ?? "",
          list: "types",
          disabled: dis || !n.caps.type,
          spellcheck: false,
          placeholder: n.anonymousType ? `(inline ${n.anonymousType} type)` : "",
          onChange: (e) => run((d) => d.setType(n.id, e.target.value))
        });
        box.append(h("div", { class: "field" }, h("label", { for: "f-type" }, "Type"), tIn, typeOptions(doc)));
        if (n.hasDefault && n.caps.type) box.append(h("div", { class: "note" }, "This node has a default or fixed value. Check it still fits after a type change."));
        if (n.typeTargetId) {
          box.append(h("div", null, h("button", { onClick: () => {
            selected = n.typeTargetId;
            render();
          } }, "Go to type definition")));
        }
      }
      if (n.kind === "element" || n.kind === "sequence" || n.kind === "choice") {
        const mn = h("input", { type: "text", id: "f-min", value: n.min ?? "1", disabled: dis || !n.caps.occurs, "aria-label": "Minimum occurrences" });
        const mx = h("input", { type: "text", id: "f-max", value: n.max ?? "1", disabled: dis || !n.caps.occurs, "aria-label": "Maximum occurrences" });
        const apply = () => run((d) => d.setOccurs(n.id, mn.value, mx.value));
        mn.addEventListener("change", apply);
        mx.addEventListener("change", apply);
        const preset = h(
          "select",
          {
            disabled: dis || !n.caps.occurs,
            "aria-label": "Occurrence preset",
            onChange: (e) => {
              const v = e.target.value;
              if (v) {
                const [a, b] = v.split("|");
                run((d) => d.setOccurs(n.id, a, b));
              }
            }
          },
          h("option", { value: "" }, "Preset\u2026"),
          h("option", { value: "1|1" }, "1..1  required"),
          h("option", { value: "0|1" }, "0..1  optional"),
          h("option", { value: "1|unbounded" }, "1..*  at least one"),
          h("option", { value: "0|unbounded" }, "0..*  any number")
        );
        box.append(h(
          "div",
          { class: "field" },
          h("label", { for: "f-min" }, 'Occurrence (min .. max, "unbounded" for no limit)'),
          h("div", { class: "pair" }, mn, "..", mx, preset)
        ));
        if (!n.caps.occurs) box.append(h("div", { class: "note" }, n.isGlobal ? "Global elements have no occurrence." : "Occurrence cannot be changed here."));
      }
      if (n.kind === "attribute") {
        const useSel = h(
          "select",
          { id: "f-use", disabled: dis || !n.caps.remove, onChange: (e) => run((d) => d.setUse(n.id, e.target.value)) },
          ...["optional", "required", "prohibited"].map((u) => h("option", { value: u, selected: u === n.use }, u))
        );
        box.append(h("div", { class: "field" }, h("label", { for: "f-use" }, "Use"), useSel));
      }
      if (n.isGlobal && n.kind !== "schema") {
        const refs = doc.findReferences(n.id);
        if (refs.length) box.append(h("div", { class: "note" }, `Used ${refs.length} time${refs.length === 1 ? "" : "s"} in this file (line${refs.length === 1 ? "" : "s"} ${refs.slice(0, 6).map((r) => r.line).join(", ")}${refs.length > 6 ? "\u2026" : ""}).`));
      }
      const parent = el.parent;
      const idx = parent ? parent.children.indexOf(el) : -1;
      const acts = h(
        "div",
        { class: "actions" },
        h("button", { disabled: dis || !n.caps.addChild, onClick: () => run((d) => d.addElement(n.id)) }, n.kind === "schema" ? "Add global element" : "Add child element"),
        h("button", { disabled: dis || !(parent && n.kind === "element" && n.caps.remove), onClick: () => run((d) => d.addElement(parent.id, idx + 1)) }, "Add sibling"),
        h("button", { disabled: dis || !n.caps.addAttribute, onClick: () => run((d) => d.addAttribute(n.id)) }, "Add attribute"),
        h("button", { disabled: dis || !n.caps.duplicate, onClick: () => run((d) => d.duplicateNode(n.id)) }, "Duplicate"),
        h("button", { disabled: dis || !n.caps.move, onClick: () => run((d) => d.moveNode(n.id, -1)) }, "Move up"),
        h("button", { disabled: dis || !n.caps.move, onClick: () => run((d) => d.moveNode(n.id, 1)) }, "Move down"),
        h("button", { class: "danger", disabled: dis || !n.caps.remove, onClick: () => removeSelected() }, "Remove")
      );
      box.append(acts);
      return box;
    }
    function removeSelected() {
      const n = flat.get(selected);
      if (!n || !n.caps.remove || readOnly()) return;
      if (!confirm(`Remove "${n.name ?? n.ref ?? n.kind}" and everything inside it?`)) return;
      const parentId = cur().get(n.id).parent?.id;
      run((d) => d.removeNode(n.id));
      if (!cur().byId.has(selected) && parentId) selected = parentId;
    }
    function bottomPane(doc) {
      if (tab === "problems") {
        if (!issues.length) return h(
          "div",
          { class: "pane" },
          h("span", { class: "ok" }, "No problems found."),
          h("div", { class: "note" }, "This is a structural check, not a full XSD validation.")
        );
        return h("div", { class: "pane" }, ...issues.map((i) => h(
          "div",
          { class: `issue ${i.level}`, onClick: () => {
            if (i.nodeId && doc.byId.has(i.nodeId)) {
              selected = i.nodeId;
              render();
            }
          } },
          h("span", { class: "lv" }, i.level),
          h("span", null, `${i.line ? `Line ${i.line}: ` : ""}${i.message}`)
        )));
      }
      if (tab === "xml") {
        const n = selected && doc.byId.has(selected) ? doc.sourceOf(selected) : null;
        return h("div", { class: "pane" }, h("pre", null, n ? n.text : doc.source));
      }
      if (tab === "changes") {
        const items = history.slice(1, pos + 1).map((s) => s.message);
        return h("div", { class: "pane" }, items.length ? h("ol", null, ...items.map((m) => h("li", null, m))) : h("span", { class: "ty" }, "No changes yet."));
      }
      const ta = h("textarea", { spellcheck: false, readOnly: readOnly(), "aria-label": "Schema XML" });
      ta.value = doc.source;
      return h(
        "div",
        { class: "pane" },
        ta,
        h(
          "div",
          { class: "actions", style: "margin-top:6px" },
          h("button", { disabled: readOnly(), onClick: () => {
            try {
              const next = XsdDocument.fromText(ta.value);
              if (next.source !== doc.source) {
                push(next, "Edited XML directly");
                say("XML applied.");
              }
            } catch (e) {
              say(e.message, true);
            }
            render();
          } }, "Apply XML"),
          h("span", { class: "ty" }, "For constructs the visual editor shows as read-only.")
        )
      );
    }
    const win = h("div", { class: "win" });
    scrim.append(win);
    function render() {
      const doc = cur();
      flat.clear();
      const root = doc.tree();
      indexTree(root);
      if (!flat.has(selected)) selected = "r";
      const active = scrim.getRootNode().activeElement;
      const focusKey = active?.closest?.(".tree") ? active.getAttribute("data-key") : null;
      const treeScroll = win.querySelector(".tree")?.scrollTop ?? 0;
      const treeRows = [];
      const keys = [];
      rows(root, 0, "", treeRows, issueNodes(), keys);
      const errCount = issues.filter((i) => i.level === "error").length;
      const warnCount = issues.length - errCount;
      const toolbar = h(
        "div",
        { class: "bar" },
        h("h1", { title: opts.title }, opts.title),
        dirty() ? h("span", { class: "badge dirty" }, "Unsaved changes") : h("span", { class: "badge" }, readOnly() ? "Read-only" : "Saved"),
        h("span", { class: "grow" }),
        h("input", {
          type: "search",
          placeholder: "Filter by name or type",
          "aria-label": "Filter nodes",
          value: query,
          onInput: (e) => {
            query = e.target.value;
            render();
            const i = win.querySelector("input[type=search]");
            i.focus();
            i.setSelectionRange(query.length, query.length);
          }
        }),
        h("button", { disabled: pos === 0, onClick: undo, title: "Undo (Ctrl+Z)" }, "Undo"),
        h("button", { disabled: pos >= history.length - 1, onClick: redo, title: "Redo (Ctrl+Y)" }, "Redo"),
        h("button", { disabled: !dirty(), onClick: revert }, "Revert all"),
        h("button", { onClick: () => {
          issues = validate(cur());
          tab = "problems";
          render();
        } }, `Validate${issues.length ? ` (${errCount} errors, ${warnCount} warnings)` : ""}`),
        opts.onSave && h("button", { class: "primary", disabled: readOnly() || !dirty() || saving || errCount > 0, onClick: save, title: errCount ? "Fix errors before saving" : "Save (Ctrl+S)" }, saving ? "Saving\u2026" : "Save"),
        h("button", { onClick: close }, "Close")
      );
      const tree = h("div", {
        class: "tree",
        role: "tree",
        "aria-label": "Schema structure",
        tabIndex: -1,
        onKeydown: (e) => treeKey(e, keys)
      }, ...treeRows);
      if (!treeRows.length) tree.append(h("div", { class: "empty" }, "Nothing matches this filter."));
      const tabBtn = (id, label) => h("button", { class: "tab", role: "tab", "aria-selected": String(tab === id), onClick: () => {
        tab = id;
        render();
      } }, label);
      win.replaceChildren(
        toolbar,
        h("div", { class: "main" }, tree, sideContent(doc)),
        h(
          "div",
          { class: "bottom" },
          h(
            "div",
            { class: "tabs", role: "tablist" },
            tabBtn("problems", `Problems${issues.length ? ` (${issues.length})` : ""}`),
            tabBtn("xml", "XML"),
            tabBtn("changes", `Changes${pos ? ` (${pos})` : ""}`),
            tabBtn("raw", "Edit XML")
          ),
          bottomPane(doc)
        ),
        ...toast ? [h("div", { class: `toast${toast.error ? " error" : ""}`, role: "status" }, toast.text)] : []
      );
      const t = win.querySelector(".tree");
      if (t) t.scrollTop = treeScroll;
      if (focusKey) win.querySelector(`[data-key="${CSS.escape(focusKey)}"]`)?.focus();
    }
    function treeKey(e, keys) {
      const i = keys.findIndex((k) => k.n.id === selected);
      const n = flat.get(selected);
      const go = (j) => {
        if (keys[j]) {
          selected = keys[j].n.id;
          render();
          win.querySelector(`[data-key="${CSS.escape(keys[j].key)}"]`)?.focus();
        }
      };
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          go(Math.min(keys.length - 1, i + 1));
          break;
        case "ArrowUp":
          e.preventDefault();
          go(Math.max(0, i - 1));
          break;
        case "ArrowRight":
          if (n?.children.length) {
            expanded.set(keys[i].key, true);
            render();
          }
          break;
        case "ArrowLeft":
          if (n?.children.length) {
            expanded.set(keys[i].key, false);
            render();
          }
          break;
        case "Delete":
          e.preventDefault();
          removeSelected();
          break;
        case "F2":
          e.preventDefault();
          win.querySelector("#f-name")?.focus();
          break;
      }
    }
    scrim.addEventListener("keydown", (e) => {
      const k = e;
      const t = k.target;
      const typing = t.tagName === "TEXTAREA" || t.tagName === "INPUT" && t.type === "text";
      if (k.key === "Escape") {
        close();
        return;
      }
      if ((k.ctrlKey || k.metaKey) && k.key.toLowerCase() === "s") {
        k.preventDefault();
        void save();
      } else if ((k.ctrlKey || k.metaKey) && !typing && k.key.toLowerCase() === "z") {
        k.preventDefault();
        k.shiftKey ? redo() : undo();
      } else if ((k.ctrlKey || k.metaKey) && !typing && k.key.toLowerCase() === "y") {
        k.preventDefault();
        redo();
      }
    });
    for (const type of ["keydown", "keyup", "keypress"]) scrim.addEventListener(type, (e) => e.stopPropagation());
    render();
    return { destroy };
  }

  // src/extension/content.ts
  var HOST_ID = "xsd-schema-editor-host";
  var sap = new SapIntegrationSuiteAdapter();
  var local = new LocalFileAdapter();
  var shadow = null;
  var editorOpen = false;
  function getShadow() {
    if (shadow) return shadow;
    let host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement("div");
      host.id = HOST_ID;
      document.documentElement.append(host);
    }
    shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    return shadow;
  }
  async function openEditor(adapter, ref) {
    if (editorOpen) return;
    const root = getShadow();
    try {
      const res = await adapter.load(ref);
      editorOpen = true;
      mountEditor(root, {
        title: ref.label,
        text: res.text,
        readOnlyReason: res.readOnlyReason,
        notice: adapter === sap ? "Saving writes to the integration flow immediately." : void 0,
        afterSave: adapter === sap ? {
          message: "Saved to Integration Suite. Close this window and click OK in SAP's editor to return to the flow, as usual. Do not type in SAP's own text editor first: it still shows the old text.",
          actionLabel: "Reload page (optional)",
          action: () => {
            if (confirm("Reloading discards any unsaved changes to the integration flow itself. Continue?")) location.reload();
          }
        } : void 0,
        onSave: async (text) => {
          try {
            const out = await adapter.save(ref, text, res.version);
            res.version = out.version;
          } catch (e) {
            if (e instanceof ConflictError) {
              throw new Error("The resource changed on the server after you opened it. Nothing was overwritten. Copy your XML from the Edit XML tab, reload, and re-apply your changes.");
            }
            if (e instanceof NotEditableError) throw e;
            throw e;
          }
        },
        onClose: () => {
          editorOpen = false;
          refreshEntryPoint();
        }
      });
      removeFab();
    } catch (e) {
      editorOpen = false;
      console.warn("[xsd-editor] could not open:", e);
      alert(`Schema editor: ${e.message}`);
    }
  }
  function removeFab() {
    getShadow().querySelector(".fab")?.remove();
  }
  function refreshEntryPoint() {
    try {
      const root = getShadow();
      const ref = editorOpen ? null : sap.detect();
      const fab = root.querySelector(".fab");
      if (!ref) {
        fab?.remove();
        return;
      }
      if (fab) return;
      if (!root.querySelector("style[data-fab]")) {
        const st = document.createElement("style");
        st.dataset.fab = "1";
        st.textContent = STYLES;
        root.append(st);
      }
      const b = document.createElement("button");
      b.className = "fab";
      b.textContent = "Edit schema visually";
      b.addEventListener("click", () => void openEditor(sap, ref));
      root.append(b);
    } catch (e) {
      console.warn("[xsd-editor] entry point failed:", e);
    }
  }
  var ACTIVE = /integrationsuite/i.test(location.hostname);
  if (ACTIVE) {
    let timer;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(refreshEntryPoint, 300);
    };
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    window.addEventListener("popstate", schedule);
    window.addEventListener("hashchange", schedule);
    refreshEntryPoint();
    chrome.runtime.onMessage.addListener((msg, sender) => {
      if (sender.id !== chrome.runtime.id) return;
      if (msg?.type === "open-local-file") {
        void local.pick().then((ref) => ref && openEditor(local, ref));
      }
    });
  }
})();
