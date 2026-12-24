/**
 * Prompts for the guided pipeline. Each call has ONE job and carries everything it needs, because a 4B model is good at
 * a narrow, fully specified task and poor at deciding what to do next.
 */
import type { JsonSchema } from '../../types';

export const PLAN_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    understanding: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          action: { type: 'string', enum: ['modify', 'create'] },
          change: { type: 'string' },
          uses: { type: 'array', items: { type: 'string' } },
        },
        required: ['file', 'action', 'change'],
      },
    },
  },
  required: ['understanding', 'steps'],
};

export const PLANNER_SYSTEM =
  'You are a senior software engineer. You plan a code change for a developer who edits ONE file at a time and sees only your instruction for that file. You do not write code. Reply with JSON only.';

export function plannerPrompt(o: { task: string; facts: string; tree: string; files: string; previous?: string; errors?: string[] }): string {
  return [
    `# Task\n${o.task}`,
    o.previous ? `# Earlier in this conversation\n${o.previous}` : '',
    `# Project\n${o.facts}`,
    `# Files in the repository\n${o.tree}`,
    `# Relevant files\n${o.files}`,
    '# Reply\nJSON in this shape:\n{"understanding":"<the task in one sentence>","steps":[{"file":"<path>","action":"modify","change":"<instruction>","uses":["<other file this code calls>"]}]}\n\nRules:\n- 1 to 6 steps, one file per step. Only files that must change.\n- "action" is "modify" for an existing file (copy its path exactly from the list above) or "create" for a new file.\n- A file that defines something comes BEFORE the file that uses it.\n- "change" is complete on its own: name new functions with their parameters and return value, and say where to call them.\n- Add or change tests only if the task asks for tests. Do not add dependencies.',
    o.errors?.length ? `# Your previous plan was rejected\n${o.errors.map((e) => `- ${e}`).join('\n')}\nReply with a corrected plan.` : '',
  ].filter(Boolean).join('\n\n');
}

export const EDITOR_SYSTEM = [
  'You are a careful programmer editing exactly one file.',
  'Follow the style of the existing code (indentation, quotes, semicolons, naming, module system).',
  'Write complete, working code. Never write placeholders such as "...", "rest unchanged" or TODO.',
  'Reply with code blocks only, no explanation.',
].join('\n');

export type EditFormat = 'create' | 'whole' | 'blocks';

export const fenceFor = (file: string) => (/\.(md|mdx|markdown)$/i.test(file) ? '````' : '```');

const BLOCK_HELP = `Reply with one or more SEARCH/REPLACE blocks:
<<<<<<< SEARCH
lines copied exactly from the file
=======
the new lines
>>>>>>> REPLACE

To add code, SEARCH for the lines next to the insertion point and repeat them in REPLACE, for example:
<<<<<<< SEARCH
function exampleOne() {
  return 1;
}
=======
function exampleOne() {
  return 1;
}

function exampleTwo() {
  return 2;
}
>>>>>>> REPLACE

SEARCH must match the file exactly and only once (3 to 8 lines is best). Never put line numbers in a block. Use a separate block for each place, including imports and exports.`;

export interface EditPromptInput {
  task: string;
  plan: string;
  done: string;
  references: string;
  file: string;
  change: string;
  format: EditFormat;
  /** Whole file, or the relevant parts of a large one. Unused for new files. */
  view?: string;
  feedback?: string;
}

export function editPrompt(o: EditPromptInput): string {
  const fence = fenceFor(o.file);
  const parts = [`# Overall task\n${o.task}`, `# Plan\n${o.plan}`];
  if (o.done) parts.push(`# Code already added by earlier steps\n${o.done}`);
  if (o.references) parts.push(`# Other files (read only - do not edit)\n${o.references}`);
  if (o.format !== 'create') parts.push(`# File to edit: ${o.file}\n${fence}\n${o.view}\n${fence}`);
  parts.push(`# Your change to ${o.file}${o.format === 'create' ? ' (a new file)' : ''}\n${o.change}`);
  if (o.format === 'create') parts.push(`Reply with the complete content of ${o.file} in one ${fence} block.`);
  else if (o.format === 'whole') parts.push(`Reply with the COMPLETE new content of ${o.file} in one ${fence} block. Keep every existing function, import and export unless the change says to remove it.`);
  else parts.push(BLOCK_HELP);
  if (o.feedback) parts.push(`# Your previous attempt failed\n${o.feedback}\nFix that and reply again.`);
  return parts.join('\n\n');
}

export function repairPrompt(o: { task: string; problems: string; files: string; feedback?: string }): string {
  return [
    `# Overall task\n${o.task}`,
    `# Problems after the change\n${o.problems}`,
    `# Files\n${o.files}`,
    `Fix the problems. Change only what is needed, and do not delete or weaken tests to make them pass.\nPut a line "File: <path>" before each block.\n\n${BLOCK_HELP}`,
    o.feedback ? `# Your previous fix failed\n${o.feedback}` : '',
  ].filter(Boolean).join('\n\n');
}
