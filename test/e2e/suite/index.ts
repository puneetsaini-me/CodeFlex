import path from 'node:path';
import Mocha from 'mocha';

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'tdd', color: true, timeout: 90_000 });
  mocha.addFile(path.resolve(__dirname, 'extension.test.js'));
  return new Promise((resolve, reject) => {
    try { mocha.run((failures) => (failures ? reject(new Error(`${failures} e2e test(s) failed`)) : resolve())); } catch (e) { reject(e); }
  });
}
