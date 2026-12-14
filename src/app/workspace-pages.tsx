import { Activity, Blocks, BookOpen, Code2, GitFork, Layers3, Network, Plug, Send, TerminalSquare } from 'lucide-react';

export const workspacePages = [
  { id: 'workspace', label: 'Central de agentes', title: 'Central de agentes', description: '', Icon: TerminalSquare },
  { id: 'canvas', label: 'Canvas', title: 'Canvas', description: '', Icon: Network, layout: 'canvas' },
  { id: 'code', label: 'Código', title: 'Código', description: '', Icon: Code2, layout: 'editor' },
  { id: 'memory', label: 'Memórias', title: 'Memórias do projeto', description: 'Consulte notas, decisões e repasses de cada contexto.', Icon: BookOpen },
  { id: 'specs', label: 'Especificações', title: 'Especificações', description: 'Consulte os documentos OpenSpec agrupados por projeto.', Icon: Layers3 },
  { id: 'skills', label: 'Skills', title: 'Biblioteca de skills', description: 'Encontre uma skill para usar na próxima sessão.', Icon: Blocks },
  { id: 'workflows', label: 'Workflows', title: 'Workflows', description: 'Conecte etapas de skills e instruções aos eventos do chat.', Icon: GitFork },
  { id: 'mcp', label: 'MCP', title: 'Servidores MCP', description: 'Cadastre, teste e sincronize servidores MCP entre os provedores disponíveis.', Icon: Plug },
  { id: 'telegram', label: 'Telegram', title: 'Controle remoto via Telegram', description: 'Gerencie sessões e responda a aprovações pelo celular.', Icon: Send },
  { id: 'telemetry', label: 'Telemetria', title: 'Telemetria e armazenamento', description: 'Acompanhe recursos da máquina, uso por provedor e espaço em disco.', Icon: Activity },
] as const;

export type WorkspacePage = typeof workspacePages[number]['id'];
