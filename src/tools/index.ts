import { ToolRegistry } from '../agent/ToolRegistry';
import { codeNavigationTools } from './CodeNavigationTools';
import { fileOperationTools } from './FileOperationTools';
import { repositoryTools } from './RepositoryTools';
import { terminalTools } from './TerminalTools';
import { testingTools } from './TestingTools';

export function createDefaultRegistry(): ToolRegistry {
  const r = new ToolRegistry();
  for (const t of [...repositoryTools, ...codeNavigationTools, ...fileOperationTools, ...terminalTools, ...testingTools]) r.register(t);
  return r;
}
