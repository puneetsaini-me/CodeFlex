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
  /** The user is asking for files to change (not just for an answer). */
  wantsEdit: boolean;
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

const RE_ARCH = /\b((explain|describe|summari[sz]e|understand|walk me through|tell me about|overview of)\b[^?.]{0,30}\b(repo|repository|project|codebase|code base|app|application)|what (does|is) (this|the|my|our|the current|this current) (repo|repository|project|codebase|app|application)|what (the |this |my )?(current )?(repo|repository|project|codebase) (does|is)|architecture|architectural|overview|high[- ]level|structure of|how is (this|the) (repo|repository|project|codebase|code) (organi[sz]ed|structured|laid out)|explain (this|the) (repo|repository|project|codebase)|what does (this|the) (repo|repository|project|codebase) do|big picture)\b/i;
const RE_LOCATE = /^\W*(please\s+)?(where|find|locate|which (file|class|function|module)|show me|who (calls|uses)|what (calls|uses)|look for|search for|list (all )?(the )?(usages|references|callers))\b|\bwhere (is|are|do|does|can)\b/i;

// An imperative or a polite request: "add …", "could you please add …", "I would like you to add …", "we need to add …".
const VERBS = '(implement|add|create|build|write|support|fix|refactor|change|update|modify|remove|delete|rename|migrate|make|enable|disable|introduce|extend|convert|replace|optimi[sz]e|improve|integrate|wire|hook|allow|expose|generate|develop|port|move|extract|split|handle|validate|log|cache)';
const POLITE = "((please|pls|kindly|hey|hi|ok(ay)?|now|next|also|then|so|great|thanks)[,!.]?\\s+)*";
const ASK = "((can|could|would|will)\\s+(you|we)\\s+((please|also)\\s+)?)?";
const WANT = "((i\\s+(want|need|would like)|i'd like|we\\s+(want|need|should|have|would like)|let'?s|help me|go ahead and)(\\s+(you|us))?(\\s+to)?\\s+)?";
const RE_CHANGE = new RegExp(`^\\W*${POLITE}${ASK}${WANT}((please|also)\\s+)?${VERBS}\\b`, 'i');
const RE_CONFIRM = /^\W*((yes|yeah|sure|ok(ay)?)[,!.]?\s*)?(please\s+)?(do it|go ahead|proceed|(implement|apply|make) (it|that|this|those|the (plan|change|changes)))\b/i;
/** "find the bug and fix it", "explain why, then update the handler" */
const RE_THEN_EDIT = /\b(and|then)\s+((then|also|please)\s+)*(fix|add|implement|update|change|remove|refactor|create)\b/i;
/** Declarative requirements: "users should be able to…", "New feature: …", "we need an endpoint…". */
const RE_FEATURE = /^\W*(new\s+)?(feature|task|todo|enhancement|requirement|story|change request|bug)\s*[:\-]|\b(should|must|needs? to|has to|have to|ought to)\s+((now|also|then)\s+)?(be able to\s+)?(?!work\b|be fine\b|be ok|help\b|i\b|we\b)[a-z]{2,}|\b(i|we)('d)?\s+(want|need|would like|like)s?\s+(a|an|to|the|some|new|support|another)\b|\b(can|could)\s+(we|you)\s+(please\s+)?have\b|^\W*let\s+(users?|people|the\s+\w+)\s|^\W*when\s+(?!is\b|are\b|was\b|were\b|did\b|does\b|do\b)[^,?]{3,80},\s*(then\s+)?[a-z]+|\bmake\s+(it|the|sure)\b/i;
const RE_ASKING = /^\W*(what|why|how|where|which|who|is|are|was|were|does|do|did|has|have|should (i|we)|am|explain|describe|summari[sz]e|walk me|tell me|(can|could|would) you (please )?(explain|tell|describe|show|summari[sz]e)|when (is|are|was|were|did|does|do)\b)\b/i;
/** Looks like a change verb but only asks for an answer. */
const RE_ANSWER_ONLY = /\b(make sense|(want|need|like) to (understand|know|see|learn|figure out|check|find out|ask)|(write|give|create) (me )?(a |an )?(short |brief |quick )?(summary|explanation|overview|description))\b/i;
const RE_DEBUG = /\b(error|bug|fail(s|ed|ing|ure)?|exception|crash(es|ed)?|broken|not working|doesn'?t work|why (is|does|did|am)|stack ?trace|wrong|unexpected|regression)\b/i;
const RE_TEST = /\b(tests?|specs?|coverage|unit test|integration test|pytest|jest|vitest)\b/i;
const RE_CONFIG = /\b(config(uration)?|settings?|build|dependenc(y|ies)|package\.json|tsconfig|pom\.xml|cargo|docker|env(ironment)?|install|setup|script)\b/i;
/** Explicit overrides typed in the chat: /code forces an implementation, /ask a read-only answer. */
const RE_COMMAND = /^\s*\/(code|implement|fix|ask|explain)\b\s*/i;

function classify(text: string): { intent: Intent; wantsEdit: boolean } {
  const thenEdit = RE_THEN_EDIT.test(text);
  const answerOnly = RE_ANSWER_ONLY.test(text);
  const declarative = !answerOnly && !RE_ASKING.test(text) && RE_FEATURE.test(text);
  const edit = (intent: Intent) => ({ intent, wantsEdit: true });
  const answer = (intent: Intent) => ({ intent, wantsEdit: false });
  if (RE_ARCH.test(text) && (answerOnly || !RE_CHANGE.test(text))) return thenEdit ? edit('change') : answer('architecture');
  if (RE_LOCATE.test(text)) return thenEdit ? edit('change') : answer('locate');
  if (!answerOnly && (RE_CHANGE.test(text) || RE_CONFIRM.test(text))) return edit('change');
  if (RE_DEBUG.test(text)) return { intent: 'debug', wantsEdit: thenEdit || declarative };
  if (RE_TEST.test(text) && /\b(write|add|run|fix)\b/i.test(text)) return { intent: 'test', wantsEdit: /\b(write|add|fix)\b/i.test(text) && !RE_ASKING.test(text) };
  if (thenEdit) return edit('change');
  if (declarative) return edit('change');
  if (/\b(explain|describe|walk me through|how does|how do|what is|what does|summari[sz]e)\b/i.test(text)) return answer('explain');
  return answer('question');
}

export function analyzeQuery(raw: string): QueryAnalysis {
  const command = RE_COMMAND.exec(raw)?.[1]?.toLowerCase();
  const text = raw.replace(RE_COMMAND, '').trim() || raw.trim();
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

  let { intent, wantsEdit } = classify(text);
  if (command === 'ask' || command === 'explain') { intent = 'question'; wantsEdit = false; }
  else if (command) { intent = 'change'; wantsEdit = true; }

  return {
    raw: text, intent,
    identifiers: [...identifiers].slice(0, 8),
    files: [...files].slice(0, 5),
    keywords: keywords.slice(0, 12),
    concepts: [...concepts].slice(0, 8),
    mentionsTests: RE_TEST.test(text),
    wantsConfig: RE_CONFIG.test(text),
    wantsEdit,
  };
}
