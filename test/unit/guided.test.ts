import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { EDITOR_SYSTEM, PLANNER_SYSTEM } from '../../src/agent/guided/prompts';
import { agent, block, Call, project, read, replace, target } from './support/scripted';

const STORE = `'use strict';

const todos = [];
let nextId = 1;

function addTodo(title) {
  const todo = { id: nextId++, title, done: false };
  todos.push(todo);
  return todo;
}

function listTodos() {
  return todos.slice();
}

function completeTodo(id) {
  const todo = todos.find((t) => t.id === id);
  if (todo) todo.done = true;
  return !!todo;
}

module.exports = { addTodo, listTodos, completeTodo };
`;
const CLI = `'use strict';

const store = require('./store');

function run(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'add') return 'added ' + store.addTodo(rest.join(' ')).id;
  if (cmd === 'list') return store.listTodos().map((t) => t.title).join(',');
  if (cmd === 'done') return store.completeTodo(Number(rest[0])) ? 'ok' : 'not found';
  return 'usage: add|list|done';
}

module.exports = { run };
`;
const TEST = `const { test } = require('node:test');
const assert = require('node:assert');
const { run } = require('../src/cli');

test('add then list', () => {
  run(['add', 'milk']);
  assert.match(run(['list']), /milk/);
});
`;
const fixture = (extra: Record<string, string> = {}) => project({
  'package.json': JSON.stringify({ name: 'todo', scripts: { test: 'node --test' } }),
  'src/store.js': STORE, 'src/cli.js': CLI, 'test/cli.test.js': TEST, ...extra,
});

const PLAN = JSON.stringify({
  understanding: 'Add a clear command that removes completed todos.',
  steps: [
    { file: 'src/cli.js', action: 'modify', change: 'Add a "clear" command that returns "cleared N" using store.clearCompleted().', uses: ['src/store.js'] },
    { file: 'src/store.js', action: 'modify', change: 'Add clearCompleted() that removes done todos, returns the number removed, and export it.' },
  ],
});
const CLEAR_FN = `function clearCompleted() {
  const before = todos.length;
  for (let i = todos.length - 1; i >= 0; i--) if (todos[i].done) todos.splice(i, 1);
  return before - todos.length;
}`;
const STORE_GOOD = STORE.replace('module.exports = { addTodo, listTodos, completeTodo };', `${CLEAR_FN}\n\nmodule.exports = { addTodo, listTodos, completeTodo, clearCompleted };`);
const CLI_GOOD = CLI.replace("  return 'usage: add|list|done';", "  if (cmd === 'clear') return 'cleared ' + store.clearCompleted();\n  return 'usage: add|list|done';");

/** Runs the finished CLI the way a user would. */
const cli = (root: string, script: string) => execFileSync(process.execPath, ['-e', `const {run}=require('./src/cli'); ${script}`], { cwd: root, encoding: 'utf8' });

describe('guided implementation', () => {
  it('plans, orders the steps, rejects lazy or lossy edits, fixes syntax and verifies', async () => {
    const root = fixture();
    let storeTry = 0;
    const a = agent({
      root,
      model: (c: Call) => {
        if (c.system === PLANNER_SYSTEM) return `Here is the plan:\n\`\`\`json\n${PLAN}\n\`\`\``;
        expect(c.system).toBe(EDITOR_SYSTEM);
        if (c.user.includes('# Problems after the change')) return replace("  if (cmd === 'clear') return 'cleared ' + store.clearCompleted(;", "  if (cmd === 'clear') return 'cleared ' + store.clearCompleted();");
        if (target(c) === 'src/store.js') {
          storeTry++;
          if (storeTry === 1) return block(`// ... existing code ...\n${CLEAR_FN}`);
          if (storeTry === 2) return block(STORE_GOOD.replace(/function completeTodo[\s\S]*?\n}\n/, ''));
          return block(STORE_GOOD);
        }
        return block(CLI_GOOD.replace('store.clearCompleted();', 'store.clearCompleted(;'));
      },
    });
    const result = await a.run('Could you please add a clear command that removes completed todos?');

    expect(result.text).toContain('**Done.**');
    expect(result.text).toMatch(/tests: PASSED/);
    expect(read(root, 'src/store.js')).toBe(STORE_GOOD);
    expect(cli(root, "run(['add','a']); run(['done','1']); process.stdout.write(run(['clear']) + '|' + run(['list']))")).toBe('cleared 1|');
    // the dependency is edited first, whatever order the model listed
    const edits = a.events.filter((e) => e.type === 'toolStart' && e.name === 'edit_file').map((e: any) => e.args.path);
    expect(edits).toEqual(['src/store.js', 'src/cli.js']);
    // each rejection is explained to the model
    expect(a.calls[2].user).toContain('You left code out');
    expect(a.calls[3].user).toContain('removed completeTodo');
    // the second step is shown what the first one actually added
    expect(a.calls[4].user).toContain('# Code already added by earlier steps');
    expect(a.calls[4].user).toContain('function clearCompleted()');
    expect(result.changedFiles.sort()).toEqual(['src/cli.js', 'src/store.js']);
    expect(a.changes.list()).toHaveLength(2);
  });

  it('does not chase failures that existed before the change', async () => {
    const root = fixture({ 'test/usage.test.js': `const { test } = require('node:test');
const assert = require('node:assert');
const { run } = require('../src/cli');
test('usage lists every command', () => { assert.strictEqual(run(['help']), 'usage: add|list|done|clear'); });
` });
    const a = agent({
      root,
      model: (c) => {
        if (c.system === PLANNER_SYSTEM) return PLAN;
        return block(target(c) === 'src/store.js' ? STORE_GOOD : CLI_GOOD);
      },
    });
    // same number of failures before and after: reported, not "fixed" blindly
    const first = await a.run('Add a clear command that removes completed todos');
    expect(first.text).toContain('tests were already failing');
    expect(a.calls.some((c) => c.user.includes('# Problems after the change'))).toBe(false);
  });

  it('fixes a test that the change broke', async () => {
    const root = fixture();
    const broken = CLI_GOOD.replace("store.listTodos().map((t) => t.title).join(',')", "store.listTodos().length + ' todos'");
    const a = agent({
      root,
      model: (c) => {
        if (c.system === PLANNER_SYSTEM) return PLAN;
        if (c.user.includes('# Problems after the change')) return replace("if (cmd === 'list') return store.listTodos().length + ' todos';", "if (cmd === 'list') return store.listTodos().map((t) => t.title).join(',');", 'src/cli.js');
        return block(target(c) === 'src/store.js' ? STORE_GOOD : broken);
      },
    });
    const result = await a.run('Add a clear command that removes completed todos');
    expect(a.calls.find((c) => c.user.includes('# Problems after the change'))!.user).toContain('test, read only');
    expect(result.text).toContain('**Done.**');
    expect(read(root, 'src/cli.js')).toBe(CLI_GOOD);
  });

  it('edits a large file with SEARCH/REPLACE blocks', async () => {
    const filler = Array.from({ length: 60 }, (_, i) => `function helper${i}(x) {\n  return x + ${i};\n}`).join('\n\n');
    const big = `'use strict';\n\n${filler}\n\nfunction total(items) {\n  let sum = 0;\n  for (const item of items) {\n    sum += item.price;\n  }\n  return sum;\n}\n\nmodule.exports = { total };\n`;
    const root = project({ 'src/pricing.js': big });
    const a = agent({
      root,
      model: (c) => (c.system === PLANNER_SYSTEM
        ? JSON.stringify({ understanding: 'x', steps: [{ file: 'src/pricing.js', action: 'modify', change: 'total() must multiply price by item.quantity (default 1).' }] })
        // indentation flattened and a trailing space: typical small-model copying
        : replace('for (const item of items) {\nsum += item.price; \n}', 'for (const item of items) {\nsum += item.price * (item.quantity ?? 1);\n}')),
    });
    const result = await a.run('Make total support a quantity per item');
    expect(a.calls[1].user).toContain('SEARCH/REPLACE');
    expect(result.text).toContain('**Done.**');
    expect(read(root, 'src/pricing.js')).toContain('  for (const item of items) {\n    sum += item.price * (item.quantity ?? 1);\n  }');
    expect(read(root, 'src/pricing.js')).toContain('function helper59');
  });

  it('leaves the file untouched when every attempt fails', async () => {
    const root = fixture();
    const a = agent({ root, model: (c) => (c.system === PLANNER_SYSTEM ? PLAN : block('// rest of the file is unchanged')) });
    const result = await a.run('Add a clear command');
    expect(read(root, 'src/store.js')).toBe(STORE);
    expect(read(root, 'src/cli.js')).toBe(CLI);
    expect(result.text).toContain('No changes were made.');
    expect(result.text).toContain('skipped because src/store.js was not changed');
    expect(result.changedFiles).toEqual([]);
    expect(a.changes.list()).toEqual([]);
  });

  it('creates a new module first, then wires it in, keeping CRLF line endings', async () => {
    const root = fixture({ 'src/cli.js': CLI.replace(/\n/g, '\r\n') });
    const a = agent({
      root,
      model: (c) => {
        if (c.system === PLANNER_SYSTEM) {
          return JSON.stringify({ understanding: 'version command', steps: [
            { file: 'src/cli.js', action: 'modify', change: 'Add a "version" command using version() from ./util/version.', uses: ['src/util/version.js'] },
            { file: 'src/util/version.js', action: 'create', change: 'Export version() returning "1.0.0".' },
          ] });
        }
        if (target(c) === 'src/util/version.js') return block("'use strict';\n\nfunction version() {\n  return '1.0.0';\n}\n\nmodule.exports = { version };");
        return replace("const store = require('./store');", "const store = require('./store');\nconst { version } = require('./util/version');") + '\n' +
          replace("  return 'usage: add|list|done';", "  if (cmd === 'version') return version();\n  return 'usage: add|list|done';");
      },
    });
    const result = await a.run('Add a version command');
    expect(result.text).toContain('**Done.**');
    expect(cli(root, "process.stdout.write(run(['version']))")).toBe('1.0.0');
    expect(read(root, 'src/cli.js').split('\r\n').length).toBeGreaterThan(10);
    expect(read(root, 'src/cli.js').replace(/\r\n/g, '')).not.toContain('\n');
    // the new file's code is shown to the step that imports it
    expect(a.calls[2].user).toContain('function version()');
    expect(a.changes.list().map((c) => c.kind).sort()).toEqual(['created', 'modified']);
  });

  it('changes nothing when the plan is rejected', async () => {
    const root = fixture();
    const a = agent({ root, approve: false, model: () => PLAN });
    const result = await a.run('Add a clear command');
    expect(result.planRejected).toBe(true);
    expect(a.calls).toHaveLength(1);
    expect(read(root, 'src/store.js')).toBe(STORE);
  });

  it('falls back to the tool loop when no usable plan comes back', async () => {
    const root = fixture();
    const a = agent({ root, model: (c) => (c.system === PLANNER_SYSTEM ? 'I will add it!' : 'I could not do that.') });
    const result = await a.run('Add a clear command');
    expect(a.events.some((e) => e.type === 'status' && e.message.includes('Could not build a reliable plan'))).toBe(true);
    expect(result.text.length).toBeGreaterThan(0);
  });
});
