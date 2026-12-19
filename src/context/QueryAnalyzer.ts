export type Intent = 'architecture' | 'locate' | 'change' | 'debug' | 'test' | 'explain' | 'question';

export interface QueryAnalysis {
  raw: string;
  intent: Intent;
  /** Code identifiers mentioned (exact symbol candidates). */
  identifiers: string[];
  /** File paths mentioned. */
  files: string[];
  /** Plain keywords. */
  keywords: string[];
  /** Search terms (>= 4 chars, sqry's cost gate minimum) derived from keywords + concept expansion. */
  concepts: string[];
  mentionsTests: boolean;
  wantsConfig: boolean;
}

const STOP = new Set(('the a an and or but if then else for to of in on at by with from into over under about as is are was were be been being do does did can could should would will ' +
  'this that these those it its i you we they me my our your their what which who whom whose where when why how not no yes please help want need like make use using ' +
  'existing new feature implement implemented implementation add create build write support fix change update modify remove find show explain describe tell give get ' +
  'code repo repository project codebase file files function functions class classes method methods flow part parts thing things some any all each every there here ' +
  'let lets also just only very really able via per than too out up down same other another one two').split(/\s+/));

/** Domain concepts → search terms (each >= 4 chars). Keys are matched as prefixes of keywords. */
const CONCEPTS: Array<[RegExp, string[]]> = [
  [/^(authenticat|authoriz|auth|login|signin|credential|password)/, ['auth', 'login', 'session', 'token', 'credential', 'password']],
  [/^(session|cookie|jwt|oauth)/, ['session', 'token', 'cookie']],
  [/^(http|request|fetch|client|api|rest|endpoint)/, ['http', 'client', 'request', 'fetch']],
  [/^(retry|retries|backoff|resilien)/, ['retry', 'backoff', 'attempt']],
  [/^(error|exception|fail|crash)/, ['error', 'exception', 'throw']],
  [/^(databas|sql|query|queries|storage|persist|orm)/, ['database', 'query', 'storage', 'repository']],
  [/^(cach)/, ['cache', 'memo']],
  [/^(config|setting|environment|env)/, ['config', 'settings', 'options']],
  [/^(log|logging|logger|trace|telemetry)/, ['logger', 'logging', 'trace']],
  [/^(rout|controller|handler|middleware)/, ['route', 'handler', 'middleware', 'controller']],
  [/^(user|account|profile)/, ['user', 'account']],
  [/^(valid|schema|sanitiz)/, ['validate', 'schema']],
  [/^(payment|billing|invoice|checkout)/, ['payment', 'billing', 'invoice']],
  [/^(queue|job|worker|schedul|cron)/, ['queue', 'worker', 'schedule']],
  [/^(parse|parser|lexer|compil)/, ['parse', 'parser']],
];

const FILE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|java|kt|go|rs|c|h|cc|cpp|hpp|cs|rb|php|swift|json|ya?ml|toml|md|xml|gradle|sql|sh|html|css|vue|svelte)$/i;

const RE_ARCH = /\b(architecture|architectural|overview|high[- ]level|structure of|how is (this|the) (repo|repository|project|codebase|code) (organi[sz]ed|structured|laid out)|explain (this|the) (repo|repository|project|codebase)|what does (this|the) (repo|repository|project|codebase) do|big picture)\b/i;
const RE_LOCATE = /^\W*(please\s+)?(where|find|locate|which (file|class|function|module)|show me|who (calls|uses)|what (calls|uses)|look for|search for|list (all )?(the )?(usages|references|callers))\b|\bwhere (is|are|do|does|can)\b/i;
const RE_CHANGE = /^\W*(please\s+)?((can|could|would) you\s+)?((i (want|need) (you )?to|let'?s|help me( to)?)\s+)?(implement|add|create|build|write|support|fix|refactor|change|update|modify|remove|delete|rename|migrate|make|enable|introduce|extend|convert|replace|optimi[sz]e|improve|integrate|wire|hook)\b/i;
const RE_DEBUG = /\b(error|bug|fail(s|ed|ing|ure)?|exception|crash(es|ed)?|broken|not working|doesn'?t work|why (is|does|did|am)|stack ?trace|wrong|unexpected|regression)\b/i;
const RE_TEST = /\b(tests?|specs?|coverage|unit test|integration test|pytest|jest|vitest)\b/i;
const RE_CONFIG = /\b(config(uration)?|settings?|build|dependenc(y|ies)|package\.json|tsconfig|pom\.xml|cargo|docker|env(ironment)?|install|setup|script)\b/i;

export function analyzeQuery(raw: string): QueryAnalysis {
  const text = raw.trim();
  const identifiers = new Set<string>();
  const files = new Set<string>();

  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const tok = m[1].trim().replace(/\(\)$/, '');
    if (/[/\\]/.test(tok) || FILE_EXT.test(tok)) files.add(tok.replace(/^\.\//, ''));
    else if (/^[\w$.:]+$/.test(tok) && tok.length >= 2) identifiers.add(tok);
  }
  for (const m of text.matchAll(/[\w./\\-]+\.[A-Za-z]{1,5}\b/g)) {
    if (FILE_EXT.test(m[0]) && (m[0].includes('/') || /^[\w-]+\.[A-Za-z]+$/.test(m[0]))) files.add(m[0].replace(/^\.\//, ''));
  }
  for (const m of text.matchAll(/\b[A-Za-z_]\w*(?:(?:::|\.)[A-Za-z_]\w*)+\b/g)) {
    if (!FILE_EXT.test(m[0]) && !/^\d/.test(m[0])) identifiers.add(m[0]);
  }
  for (const re of [/\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+\b/g, /\b(?:[A-Z][a-z0-9]+){2,}\b/g, /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g]) {
    for (const m of text.matchAll(re)) if (m[0].length >= 4 && !STOP.has(m[0].toLowerCase())) identifiers.add(m[0]);
  }

  const keywords = [...new Set([...text.toLowerCase().matchAll(/[a-z][a-z0-9]{2,}/g)].map((m) => m[0]).filter((w) => !STOP.has(w)))];
  const concepts = new Set<string>();
  for (const k of keywords) {
    let expanded = false;
    for (const [re, terms] of CONCEPTS) if (re.test(k)) { terms.forEach((t) => concepts.add(t)); expanded = true; }
    if (!expanded && k.length >= 4) concepts.add(k);
  }

  let intent: Intent;
  if (RE_ARCH.test(text)) intent = 'architecture';
  else if (RE_LOCATE.test(text)) intent = 'locate';
  else if (RE_CHANGE.test(text)) intent = 'change';
  else if (RE_DEBUG.test(text)) intent = 'debug';
  else if (RE_TEST.test(text) && /\b(write|add|run|fix)\b/i.test(text)) intent = 'test';
  else if (/\b(explain|describe|walk me through|how does|how do|what is|what does|summari[sz]e)\b/i.test(text)) intent = 'explain';
  else intent = 'question';

  return {
    raw: text, intent,
    identifiers: [...identifiers].slice(0, 8),
    files: [...files].slice(0, 5),
    keywords: keywords.slice(0, 12),
    concepts: [...concepts].slice(0, 8),
    mentionsTests: RE_TEST.test(text),
    wantsConfig: RE_CONFIG.test(text),
  };
}
