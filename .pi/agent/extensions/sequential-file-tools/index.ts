import { createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition, type ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function sequentialFileTools(pi: ExtensionAPI): void {
  const cwd = process.cwd();
  pi.registerTool({ ...createReadToolDefinition(cwd), executionMode: 'sequential' });
  pi.registerTool({ ...createEditToolDefinition(cwd), executionMode: 'sequential' });
  pi.registerTool({ ...createWriteToolDefinition(cwd), executionMode: 'sequential' });
}
