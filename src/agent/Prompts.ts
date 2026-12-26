import type { JsonSchema, ToolSpec } from '../types';

export type Phase = 'plan' | 'act';

function typeOf(s: JsonSchema): string {
  if (s.enum) return s.enum.map((e) => JSON.stringify(e)).join('|');
  if (s.type === 'array') return `${s.items?.type ?? 'any'}[]`;
  return s.type ?? 'any';
}

/** One compact line per tool: name(arg: type, optional?: type) — description. Used when native tool calling is unavailable. */
export function toolCatalog(specs: ToolSpec[]): string {
  return specs.map((t) => {
    const req = new Set(t.parameters.required ?? []);
    const args = Object.entries(t.parameters.properties ?? {}).map(([k, v]) => `${k}${req.has(k) ? '' : '?'}: ${typeOf(v)}`).join(', ');
    return `- ${t.name}(${args}) — ${t.description.split('. ')[0].replace(/\.$/, '')}`;
  }).join('\n');
}

export interface SystemPromptOptions {
  mode: 'native' | 'prompt';
  specs: ToolSpec[];
  phase: Phase;
  rootNames: string[];
  /** The request is a question about the code, not a change. */
  readOnlyIntent: boolean;
  localMode: boolean;
  /** Small local model: shorter rules that only mention the tools it is offered. */
  small?: boolean;
}

const BASE_RULES = [
  '- Ground every statement in the repository. Start from the "Retrieved repository context" in the user message; use tools for anything it does not show. Never invent file paths, symbols or code.',
  '- Prefer find_definition / find_references / get_symbol_context / search_symbols over reading whole files. read_file with line ranges when you do need a file.',
  '- Call tools one step at a time and use their results. Do not repeat a call you already made.',
  '- Refer to code as path:line. Keep answers concise and concrete.',
];
const SMALL_RULES = [
  '- Use only facts from the code shown to you or from tool results. Never invent file paths or names.',
  '- Make ONE tool call, wait for the result, then decide the next step.',
  '- Never ask permission to read or search: just do it. If the context above already answers the question, answer from it.',
  '- Answer briefly and refer to code as path:line.',
];

export function systemPrompt(o: SystemPromptOptions): string {
  const lines: string[] = [
    'You are a coding assistant running inside the user\'s editor with direct access to their repository through tools.',
    `Workspace: ${o.rootNames.join(', ') || '(none)'}. All paths are relative to the workspace root.`,
    '',
    'Rules:',
    ...(o.small ? SMALL_RULES : BASE_RULES),
  ];
  if (o.readOnlyIntent) lines.push('- This is a question: do not modify files. Explain what you found.');
  else if (o.phase === 'plan') {
    lines.push(
      '- PLANNING PHASE: you may only use read tools. Explore the code that is relevant (definitions, callers, similar patterns, error handling, tests), then reply with a plan and NO tool call:',
      '  ## Plan\n  1. <step>\n  2. <step>\n  ## Files\n  - path — what changes\n  ## Tests\n  - which tests to add or run',
    );
  } else if (o.small) {
    lines.push(
      '- Edit with edit_file: copy old_string from the file (without the "N| " line numbers). Create new files with create_file.',
      '- After editing, call run_tests. If it fails, fix the cause and run it again. Then summarise what changed.',
    );
  } else {
    lines.push(
      '- Make minimal, focused changes that follow the existing code style and patterns.',
      '- Edit with edit_file (exact old_string copied from read_file output; include enough context to be unique). Use create_file for new files and apply_patch only for multi-file diffs.',
      '- After editing, call run_tests (and inspect_build_errors if it compiles). If something fails, read the failure, fix it and re-run. Do not finish before verifying.',
      '- Finish with a short summary: files changed, what changed, and the test result.',
    );
  }
  if (o.mode === 'prompt') {
    lines.push(
      '',
      'TOOLS — you have no native tool calling, so call tools by replying with ONLY blocks of this exact form (one or more):',
      '<tool_call>',
      '{"name": "read_file", "arguments": {"path": "src/app.ts", "startLine": 1, "endLine": 60}}',
      '</tool_call>',
      'You will receive the result in the next message. When you are completely done, reply in plain text with NO <tool_call> block.',
      '',
      'Available tools:',
      toolCatalog(o.specs),
    );
  }
  return lines.join('\n');
}

export const PLAN_APPROVED = 'The user approved the plan. Implement it now with the tools. Verify with run_tests when done.';
export const NUDGE_VERIFY = 'You changed files but have not verified them yet. Call run_tests now (or inspect_build_errors if there are no tests), then report the result.';
export const NUDGE_FIX = 'The last test/build run failed. Read the failure output, fix the cause with edit_file, then run the tests again. Only finish when they pass or you can explain exactly why they cannot.';
export const NUDGE_STOP = 'You are repeating yourself. Stop calling tools and give your best answer now using what you have already learned.';
export const NUDGE_FAILURES = 'Several tool calls failed in a row. Re-check the argument names and paths (use list_files / search_files to find real paths), or explain to the user what is blocking you.';
