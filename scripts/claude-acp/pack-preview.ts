import { packAcpPreview, runAcpPreviewPack } from '../lib/pack-acp-preview';

export function packClaudeAcpPreview(input: Parameters<typeof packAcpPreview>[1]) {
  return packAcpPreview('claude-acp', input);
}

if (import.meta.main) runAcpPreviewPack('claude-acp');
