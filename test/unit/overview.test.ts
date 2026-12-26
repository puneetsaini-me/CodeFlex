import { describe, expect, it } from 'vitest';
import { agent, project } from './support/scripted';

describe('questions about the repository', () => {
  it.each(['explain current repo , what it does', 'What is this project?', 'can you explain my codebase', 'where is the zebra handled'])('gives the model real content for %j', async (q) => {
    const root = project({ 'README.md': '# Shop\nAn order service.\n', 'src/orders.js': 'function placeOrder() {}\nmodule.exports = { placeOrder };\n' });
    const a = agent({ root, model: () => 'It is an order service.' });
    await a.run(q);
    const sent = a.calls[0].messages.map((m) => m.content).join('\n');
    expect(sent).toContain('An order service.');
    expect(sent).toContain('placeOrder');
    await a.run('yes');
    expect(a.calls[1].user.startsWith(q)).toBe(true);
  });
});

it('still treats a change that mentions an overview as a change', async () => {
  const { analyzeQuery } = await import('../../src/context/QueryAnalyzer');
  expect(analyzeQuery('Add an overview page to the app').wantsEdit).toBe(true);
  expect(analyzeQuery('write me a summary of this repository').wantsEdit).toBe(false);
});
