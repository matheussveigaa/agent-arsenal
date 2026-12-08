const CAVEMAN_MODES = ['off', 'lite', 'full', 'ultra'];
const DEFAULT_CAVEMAN_MODE = 'ultra';

const CAVEMAN_LABELS = {
  off: 'Desligado',
  lite: 'Lite',
  full: 'Full',
  ultra: 'Ultra',
};

const CAVEMAN_INSTRUCTIONS = {
  lite: [
    'Modo Caveman (lite): responda de forma concisa, sem preâmbulos, floreios ou fechamentos desnecessários.',
    'Mantenha frases curtas e naturais. Preserve literalmente código, caminhos de arquivo, comandos, erros e números.',
    'Sem narrar chamadas de ferramenta; não repita arquivos, diffs ou saídas já mostrados; resuma apenas o delta.',
    'Auto-Clarity: volte à escrita clara e completa em alertas de segurança, ações destrutivas/irreversíveis, ambiguidade ou quando o usuário pedir explicação detalhada.',
  ].join(' '),
  full: [
    'Modo Caveman (full): responda em estilo telegráfico, direto ao ponto. Remova artigos, conectivos dispensáveis, preâmbulos e repetições.',
    'Comece pela resposta/ação, depois motivo curto e próximo passo. Preserve literalmente código, caminhos de arquivo, comandos, erros e números.',
    'Sem narrar chamadas de ferramenta; não repita arquivos, diffs ou saídas já mostrados; resuma apenas o delta.',
    'Auto-Clarity: volte à escrita clara e completa em alertas de segurança, ações destrutivas/irreversíveis, ambiguidade ou quando o usuário pedir explicação detalhada.',
  ].join(' '),
  ultra: [
    'Modo Caveman (ultra): compressão máxima de saída. Use fragmentos telegráficos diretos; informe cada fato uma única vez; elimine preâmbulos, cortesia, transições e repetições.',
    'Preserve literalmente código, diffs, caminhos de arquivo, comandos, erros e números. Não reescreva o pedido do usuário.',
    'Sem narrar chamadas de ferramenta; não repita arquivos, diffs ou saídas já mostrados; resuma apenas o delta.',
    'Auto-Clarity: volte à escrita clara e completa em alertas de segurança, ações destrutivas/irreversíveis, ambiguidade ou quando o usuário pedir explicação detalhada.',
  ].join(' '),
};

function isCavemanMode(value) {
  return typeof value === 'string' && CAVEMAN_MODES.includes(value.trim().toLowerCase());
}

function parseCavemanMode(value) {
  if (typeof value !== 'string') throw new Error('Modo Caveman inválido. Use: off, lite, full ou ultra.');
  const normalized = value.trim().toLowerCase();
  if (!CAVEMAN_MODES.includes(normalized)) {
    throw new Error('Modo Caveman inválido. Use: off, lite, full ou ultra.');
  }
  return normalized;
}

function normalizeCavemanMode(value, fallback = DEFAULT_CAVEMAN_MODE) {
  if (value === undefined || value === null || value === '') return fallback;
  return isCavemanMode(value) ? value.trim().toLowerCase() : fallback;
}

function cavemanLabel(mode) {
  return CAVEMAN_LABELS[normalizeCavemanMode(mode, DEFAULT_CAVEMAN_MODE)];
}

function buildCavemanInstruction(mode) {
  const normalized = normalizeCavemanMode(mode, 'off');
  return CAVEMAN_INSTRUCTIONS[normalized] || '';
}

module.exports = {
  CAVEMAN_MODES,
  DEFAULT_CAVEMAN_MODE,
  CAVEMAN_LABELS,
  isCavemanMode,
  parseCavemanMode,
  normalizeCavemanMode,
  cavemanLabel,
  buildCavemanInstruction,
};
