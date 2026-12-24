/** Small feature requests with hidden acceptance tests. Add your own: the closer to your real code, the better. */
export interface Task {
  id: string;
  request: string;
  files: Record<string, string>;
  /** Written only after the agent has finished, so it cannot code against it. */
  check: { file: string; code: string; command: string[] };
}

const PACKAGE = JSON.stringify({ name: 'eval', scripts: { test: 'node --test' } }, null, 2);
const js = (name: string, body: string) => ({
  file: `test/zz_${name}.test.js`,
  code: `const { test } = require('node:test');\nconst assert = require('node:assert');\n${body}\n`,
  command: ['node', '--test'],
});

export const TASKS: Task[] = [
  {
    id: 'todo-clear',
    request: 'Add a `clear` command to the CLI that removes all completed todos and returns a message with how many were removed.',
    files: {
      'package.json': PACKAGE,
      'src/store.js': `'use strict';\n\nconst todos = [];\nlet nextId = 1;\n\nfunction addTodo(title) {\n  const todo = { id: nextId++, title, done: false };\n  todos.push(todo);\n  return todo;\n}\n\nfunction listTodos() {\n  return todos.slice();\n}\n\nfunction completeTodo(id) {\n  const todo = todos.find((t) => t.id === id);\n  if (todo) todo.done = true;\n  return !!todo;\n}\n\nmodule.exports = { addTodo, listTodos, completeTodo };\n`,
      'src/cli.js': `'use strict';\n\nconst store = require('./store');\n\nfunction run(argv) {\n  const [cmd, ...rest] = argv;\n  if (cmd === 'add') return 'added ' + store.addTodo(rest.join(' ')).id;\n  if (cmd === 'list') return store.listTodos().map((t) => t.title).join(',');\n  if (cmd === 'done') return store.completeTodo(Number(rest[0])) ? 'ok' : 'not found';\n  return 'usage: add|list|done';\n}\n\nmodule.exports = { run };\n`,
      'test/cli.test.js': `const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { run } = require('../src/cli');\n\ntest('add then list', () => {\n  run(['add', 'milk']);\n  assert.match(run(['list']), /milk/);\n});\n`,
    },
    check: js('clear', `const { run } = require('../src/cli');
const store = require('../src/store');
test('clear removes only completed todos', () => {
  run(['add', 'a']); run(['add', 'b']);
  run(['done', String(store.listTodos().find((t) => t.title === 'a').id)]);
  assert.match(String(run(['clear'])), /1/);
  assert.deepStrictEqual(store.listTodos().map((t) => t.title), ['b']);
});`),
  },
  {
    id: 'fetch-retry',
    request: 'Add a `retries` option to fetchJson (default 0): when the request throws or the status is not ok, try again up to that many more times, then throw the last error.',
    files: {
      'package.json': PACKAGE,
      'src/http.js': `'use strict';\n\nasync function fetchJson(url, { fetchImpl = fetch } = {}) {\n  const res = await fetchImpl(url);\n  if (!res.ok) throw new Error(\`HTTP \${res.status}\`);\n  return res.json();\n}\n\nmodule.exports = { fetchJson };\n`,
      'test/http.test.js': `const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { fetchJson } = require('../src/http');\n\ntest('returns json', async () => {\n  const data = await fetchJson('u', { fetchImpl: async () => ({ ok: true, json: async () => 1 }) });\n  assert.strictEqual(data, 1);\n});\n`,
    },
    check: js('retry', `const { fetchJson } = require('../src/http');
test('retries then succeeds', async () => {
  let n = 0;
  const out = await fetchJson('u', { retries: 2, fetchImpl: async () => (++n < 3 ? { ok: false, status: 500 } : { ok: true, json: async () => n }) });
  assert.strictEqual(out, 3);
});
test('throws the last error', async () => {
  let n = 0;
  await assert.rejects(fetchJson('u', { retries: 1, fetchImpl: async () => { n++; throw new Error('down'); } }), /down/);
  assert.strictEqual(n, 2);
});
test('one attempt by default', async () => {
  let n = 0;
  await assert.rejects(fetchJson('u', { fetchImpl: async () => { n++; return { ok: false, status: 404 }; } }), /404/);
  assert.strictEqual(n, 1);
});`),
  },
  {
    id: 'new-module',
    request: 'Create a new module src/slugify.js exporting slugify(title) (lower case, words joined by hyphens, punctuation removed) and give every post created by createPost a `slug` property.',
    files: {
      'package.json': PACKAGE,
      'src/posts.js': `'use strict';\n\nconst posts = [];\n\nfunction createPost(title, body) {\n  const post = { id: posts.length + 1, title, body };\n  posts.push(post);\n  return post;\n}\n\nfunction findPost(id) {\n  return posts.find((p) => p.id === id);\n}\n\nmodule.exports = { createPost, findPost };\n`,
      'test/posts.test.js': `const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { createPost, findPost } = require('../src/posts');\n\ntest('create and find', () => {\n  const p = createPost('A', 'b');\n  assert.strictEqual(findPost(p.id), p);\n});\n`,
    },
    check: js('slug', `const { slugify } = require('../src/slugify');
const { createPost } = require('../src/posts');
test('slugify', () => assert.strictEqual(slugify('Hello, World!'), 'hello-world'));
test('posts get a slug', () => assert.strictEqual(createPost('My First Post', 'x').slug, 'my-first-post'));`),
  },
  {
    id: 'routes',
    request: "We need a GET /health endpoint that returns status 200 with the body { status: 'ok' }, and GET /users/:id that returns that user or a 404 if there is none.",
    files: {
      'package.json': PACKAGE,
      'src/router.js': `'use strict';\n\nconst users = [{ id: 1, name: 'Ada' }];\n\nfunction handle(method, path) {\n  if (method === 'GET' && path === '/users') return { status: 200, body: users };\n  return { status: 404, body: { error: 'not found' } };\n}\n\nmodule.exports = { handle };\n`,
      'test/router.test.js': `const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { handle } = require('../src/router');\n\ntest('lists users', () => assert.strictEqual(handle('GET', '/users').status, 200));\n`,
    },
    check: js('routes', `const { handle } = require('../src/router');
test('health', () => assert.deepStrictEqual(handle('GET', '/health'), { status: 200, body: { status: 'ok' } }));
test('one user', () => assert.strictEqual(handle('GET', '/users/1').body.name, 'Ada'));
test('missing user', () => assert.strictEqual(handle('GET', '/users/9').status, 404));`),
  },
  {
    id: 'find-the-file',
    request: 'Orders can have a discountPercent from 0 to 100. Apply it to the total in the order summary, and throw a RangeError if it is outside that range.',
    files: {
      'package.json': PACKAGE,
      'src/billing/calc.js': `'use strict';\n\nfunction computeOrderTotal(items) {\n  return items.reduce((sum, item) => sum + item.price * item.qty, 0);\n}\n\nmodule.exports = { computeOrderTotal };\n`,
      'src/api/orders.js': `'use strict';\n\nconst { computeOrderTotal } = require('../billing/calc');\n\nfunction summary(order) {\n  return { id: order.id, total: computeOrderTotal(order.items) };\n}\n\nmodule.exports = { summary };\n`,
      ...Object.fromEntries(['auth', 'mail', 'cache', 'search', 'upload', 'audit'].map((n) => [`src/${n}/index.js`, `'use strict';\n\nfunction ${n}Service(input) {\n  return { ${n}: input };\n}\n\nmodule.exports = { ${n}Service };\n`])),
      'test/orders.test.js': `const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { summary } = require('../src/api/orders');\n\ntest('total', () => assert.strictEqual(summary({ id: 1, items: [{ price: 2, qty: 3 }] }).total, 6));\n`,
    },
    check: js('discount', `const { summary } = require('../src/api/orders');
const items = [{ price: 10, qty: 2 }];
test('applies the discount', () => assert.strictEqual(summary({ items, discountPercent: 25 }).total, 15));
test('no discount', () => assert.strictEqual(summary({ items }).total, 20));
test('range', () => assert.throws(() => summary({ items, discountPercent: 150 }), RangeError));`),
  },
  {
    id: 'python-median',
    request: 'Add a median(values) function to stats.py that raises ValueError for an empty list.',
    files: {
      'stats.py': `def mean(values):\n    if not values:\n        raise ValueError("empty")\n    return sum(values) / len(values)\n`,
    },
    check: {
      file: 'check_median.py',
      code: `import unittest\nfrom stats import mean, median\n\nclass T(unittest.TestCase):\n    def test_median(self):\n        self.assertEqual(median([3, 1, 2]), 2)\n        self.assertEqual(median([4, 1, 2, 3]), 2.5)\n        self.assertEqual(mean([2, 4]), 3)\n        with self.assertRaises(ValueError):\n            median([])\n`,
      command: [process.platform === 'win32' ? 'python' : 'python3', '-m', 'unittest', 'check_median'],
    },
  },
];
