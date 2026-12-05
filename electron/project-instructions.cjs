const { readFile } = require('node:fs/promises');
const path = require('node:path');

async function readProjectInstructions(directory) {
  try {
    const text = await readFile(path.join(directory, 'AGENTS.md'), 'utf8');
    if (text.includes('\0')) throw new Error('AGENTS.md contém caracteres inválidos.');
    if (text.length > 12000) throw new Error('AGENTS.md excede o limite de 12.000 caracteres.');
    return text.trim();
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

module.exports = { readProjectInstructions };
