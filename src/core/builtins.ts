export const BUILTIN_TYPE_GROUPS: Record<string, string[]> = {
  String: ['string', 'normalizedString', 'token', 'language', 'Name', 'NCName', 'ID', 'IDREF', 'anyURI', 'QName'],
  Numeric: [
    'decimal', 'integer', 'int', 'long', 'short', 'byte', 'nonNegativeInteger', 'positiveInteger',
    'nonPositiveInteger', 'negativeInteger', 'unsignedLong', 'unsignedInt', 'unsignedShort', 'unsignedByte',
    'float', 'double',
  ],
  'Date and time': ['date', 'dateTime', 'time', 'duration', 'gYear', 'gYearMonth', 'gMonth', 'gMonthDay', 'gDay'],
  Boolean: ['boolean'],
  Binary: ['base64Binary', 'hexBinary'],
  Other: ['anyType', 'anySimpleType'],
};

export const BUILTIN_TYPES: ReadonlySet<string> = new Set(Object.values(BUILTIN_TYPE_GROUPS).flat());

const LEXICAL: Record<string, RegExp> = {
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
  time: /^\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/,
};

/** Returns false only when we know the lexical form is invalid for the type. */
export function isLexicallyValid(builtinLocal: string, value: string): boolean {
  const re = LEXICAL[builtinLocal];
  return re ? re.test(value.trim()) : true;
}

const NCNAME = /^[\p{L}_][\p{L}\p{N}_.\-\u00B7]*$/u;
export function isNCName(s: string): boolean {
  return NCNAME.test(s);
}
