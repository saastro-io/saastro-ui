// Escribe dist/health.json con el commit construido: es lo que la office lee para dar una promoción por servida.
// El sha sale del checkout (git), nunca de GITHUB_SHA: en una promoción se publica `inputs.commit`, no el commit del despacho.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const gitSha = git('rev-parse', 'HEAD');
const sucio = git('status', '--porcelain');
writeFileSync(join('dist', 'health.json'), JSON.stringify({ gitSha, gitDirty: sucio !== '' }) + '\n');
console.log(`health.json: ${gitSha}${sucio ? ` (árbol sucio)\n${sucio}` : ''}`);
