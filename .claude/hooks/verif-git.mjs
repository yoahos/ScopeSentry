// Vérification au début d'une session Claude Code : poste, GitHub et serveur.
// Seule action automatique : une avance rapide (git merge --ff-only) sur un dépôt propre. Aucun commit, push ni déploiement.
// Copie versionnée dans chaque dépôt (.claude/hooks/) ; la copie de ~/.claude/hooks couvre les dossiers sans hook.
// Serveur : .claude/serveur.json du dépôt (lecture seule). Essai à la main : node .claude/hooks/verif-git.mjs
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const run = (cmd, args, cwd, timeout = 10_000) => new Promise((done) => {
  // entrée fermée : sinon « pct exec » peut rendre une sortie vide
  const child = execFile(cmd, args, { cwd, timeout, encoding: 'utf8', windowsHide: true, env: ENV }, (error, stdout) => done(error ? null : stdout.trim()));
  child.stdin.end();
});
const git = (dir, args, timeout) => run('git', args, dir, timeout);
const same = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

async function checkRepo(dir) {
  const fetched = (await git(dir, ['fetch', '--quiet', '--all'], 30_000)) !== null;
  const branch = await git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const status = await git(dir, ['status', '--porcelain']);
  const dirty = status ? status.split('\n').length : 0;
  const upstream = branch && (await git(dir, ['rev-parse', '--abbrev-ref', '@{upstream}']));
  const notes = [];
  if (!fetched) notes.push('GitHub injoignable : impossible de savoir s’il y a du nouveau.');
  if (status === null) notes.push('git status a échoué.');
  if (!branch) notes.push('Aucune branche active (HEAD détaché).');
  else if (!upstream) notes.push(`La branche ${branch} n’est pas suivie sur GitHub.`);
  let behind = 0;
  let ahead = 0;
  if (upstream) {
    [ahead, behind] = ((await git(dir, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])) ?? '0 0').split(/\s+/).map(Number);
    if (behind && !ahead && !dirty) {
      if ((await git(dir, ['merge', '--ff-only', '--quiet', '@{upstream}'], 30_000)) !== null) {
        notes.push(`git pull fait : ${behind} commit(s) récupéré(s). Relire CLAUDE.md et réinstaller les dépendances s’ils ont changé.`);
        behind = 0;
      } else notes.push('Le git pull automatique a échoué : à faire à la main.');
    } else if (behind) notes.push(`${behind} commit(s) à récupérer, non fait : ${ahead ? 'les deux côtés ont avancé' : 'des modifications locales existent'}.`);
    if (ahead) notes.push(`${ahead} commit(s) pas encore envoyé(s) sur GitHub.`);
  }
  if (dirty) notes.push(`${dirty} fichier(s) non commité(s).`);
  const others = Number((await git(dir, ['rev-list', '--count', '--branches', '--not', '--remotes'])) ?? 0) - ahead;
  if (others > 0) notes.push(`${others} commit(s) sur d’autres branches locales, absents de GitHub.`);
  const stash = await git(dir, ['stash', 'list']);
  if (stash) notes.push(`${stash.split('\n').length} remisage(s) (git stash) en attente.`);
  const clean = fetched && Boolean(upstream) && !behind && !ahead && !dirty && status !== null;
  return { branch, clean, notes, head: await git(dir, ['rev-parse', '--short', 'HEAD']) };
}

// Ce que sert un serveur. Les valeurs du fichier sont filtrées et la commande est fixe : rien d'autre ne peut être lancé.
// Empreinte d'un contenu sans les retours chariot : un envoi depuis Windows ne doit pas compter comme une différence.
const print = (buffer) => createHash('sha1').update(Buffer.from(buffer.filter((byte) => byte !== 13))).digest('hex');
const blob = (dir, id) => execFileSync('git', ['cat-file', 'blob', id], { cwd: dir, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
const ask = (args, input) => new Promise((done) => {
  const child = execFile('ssh', args, { timeout: 45_000, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => done(error ? null : stdout));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
});

// Serveur sans marqueur : ses fichiers sont comparés à ceux de ce poste, puis à l'historique Git.
async function compareFiles(dir, s, name) {
  const source = /^[A-Za-z0-9_./-]*$/.test(s.source ?? '') && !(s.source ?? '').includes('..') ? (s.source ?? '') : '';
  const listed = await git(dir, ['ls-files', '-s', '--', source || '.']);
  const files = new Map();
  for (const line of (listed ?? '').split('\n')) {
    const m = line.match(/^100\d+ ([0-9a-f]{40}) 0\t(.+)$/);
    if (!m) continue;
    const rel = source ? m[2].slice(source.length + 1) : m[2];
    if (!/(^|\/)(\.[^/]+|data|uploads|node_modules)\/|\.md$|(^|\/)\.(env|gitignore)/i.test(rel)) files.set(rel, { id: m[1], path: m[2] });
  }
  let remote = `bash -c 'cd ${s.chemin} || exit 3; while IFS= read -r f; do [ -f "$f" ] && printf "%s %s\\n" "$(tr -d "\\r" < "$f" | sha1sum | cut -c1-40)" "$f"; done; echo FIN'`;
  if (s.ct !== undefined) remote = `pct exec ${s.ct} -- ${remote}`;
  const out = await ask(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', s.ssh, remote], `${[...files.keys()].join('\n')}\n`);
  if (out === null || !out.includes('FIN')) return `Serveur ${name} : injoignable ou dossier absent, égalité non vérifiée.`;
  let common = 0;
  const differ = [];
  for (const line of out.split('\n')) {
    const file = files.get(line.slice(41));
    if (!file) continue;
    common++;
    if (print(blob(dir, file.id)) !== line.slice(0, 40)) differ.push({ ...file, served: line.slice(0, 40) });
  }
  if (!common) return `Serveur ${name} : aucun fichier commun avec ce dépôt, comparaison impossible.`;
  if (!differ.length) return `Serveur ${name} : ${common} fichier(s) du serveur identiques à ce poste.`;
  let older = 0;
  const unknown = [];
  for (const file of differ.slice(0, 40)) {
    const history = (await git(dir, ['log', '-n', '60', '--format=', '--raw', '--no-abbrev', '--', file.path])) ?? '';
    const ids = [...new Set([...history.matchAll(/^:\d+ \d+ [0-9a-f]{40} ([0-9a-f]{40})/gm)].map((m) => m[1]))].filter((id) => !/^0+$/.test(id));
    if (ids.some((id) => print(blob(dir, id)) === file.served)) older++;
    else unknown.push(file.path);
  }
  const parts = [`${common - differ.length}/${common} fichiers identiques`];
  if (older) parts.push(`${older} en version plus ancienne (serveur en retard, mise en ligne seulement sur demande)`);
  if (unknown.length) parts.push(`${unknown.length} introuvable(s) dans l’historique Git, à examiner avant toute mise en ligne (${unknown.slice(0, 3).join(', ')})`);
  if (differ.length > 40) parts.push(`${differ.length - 40} autres différences non analysées`);
  return `Serveur ${name} : ${parts.join(' ; ')}.`;
}

async function checkServer(root, s, clean) {
  // « dossier » : sous-dépôt auquel comparer, sous la racine du projet.
  const dir = /^[A-Za-z0-9_-]+$/.test(s.dossier ?? '') ? join(root, s.dossier) : root;
  if (s.dossier && (await git(dir, ['status', '--porcelain'])) !== '') clean = false;
  const name = String(s.nom ?? s.ssh ?? 'serveur').replace(/[^\p{L}\p{N} ._()-]/gu, '').slice(0, 60);
  if (s.type === 'aucun') return `Serveur ${name} : aucun marqueur de version, égalité non vérifiable. Comparer les fichiers avant toute mise en ligne et y écrire le commit déployé (fichier REVISION).`;
  const okHost = /^([a-z]+@)?[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s.ssh ?? '');
  const okPath = /^\/[A-Za-z0-9._/-]+$/.test(s.chemin ?? '');
  const okCt = s.ct === undefined || /^\d{1,6}$/.test(String(s.ct));
  if (!okHost || !okPath || !okCt || !['commit', 'lien', 'git', 'version', 'fichiers'].includes(s.type)) return `Serveur ${name} : réglage invalide dans .claude/serveur.json.`;
  if (s.type === 'fichiers') return compareFiles(dir, s, name);
  let remote = { commit: `cat ${s.chemin}`, version: `cat ${s.chemin}`, lien: `readlink -f ${s.chemin}`, git: `git -c safe.directory=* -C ${s.chemin} rev-parse HEAD` }[s.type];
  if (s.ct !== undefined) remote = `pct exec ${s.ct} -- ${remote}`;
  const out = await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', s.ssh, `${remote} 2>/dev/null || echo ABSENT`], dir, 15_000);
  if (out === 'ABSENT') return `Serveur ${name} : aucun marqueur de version. À la prochaine mise en ligne, écrire le commit déployé dans ${s.chemin}.`;
  if (out === null) return `Serveur ${name} : injoignable (VPN coupé ou clé absente sur ce poste), égalité non vérifiée.`;
  if (s.type === 'version') {
    const served = out.match(/^[0-9A-Za-z._-]{1,40}/)?.[0];
    const local = existsSync(join(dir, 'VERSION')) ? readFileSync(join(dir, 'VERSION'), 'utf8').trim() : '';
    if (!served || !local) return `Serveur ${name} : version illisible.`;
    return served === local ? `Serveur ${name} : même version (${served}).` : `Serveur ${name} : version ${served}, ce poste ${local}. Mise en ligne seulement sur demande.`;
  }
  const value = s.type === 'lien' ? out.split('/').pop() : (out.match(/commit=([0-9a-f]{7,40})/)?.[1] ?? out.trim());
  if (!/^[0-9a-f]{7,40}$/.test(value)) return `Serveur ${name} : commit déployé illisible.`;
  const dirtyDeploy = /dirty=yes/.test(out) ? ' Il a été mis en ligne avec des modifications non commitées.' : '';
  const short = value.slice(0, 8);
  const served = await git(dir, ['rev-parse', '--verify', '--quiet', `${value}^{commit}`]);
  if (!served) return `Serveur ${name} : sert ${short}, absent de ce dépôt. Chercher d’où il vient avant toute mise en ligne.${dirtyDeploy}`;
  if (served === (await git(dir, ['rev-parse', 'HEAD']))) return `Serveur ${name} : même commit (${short}).${clean ? '' : ' Le poste n’est cependant pas propre.'}${dirtyDeploy}`;
  if ((await git(dir, ['merge-base', '--is-ancestor', served, 'HEAD'])) !== null) {
    // Les commits qui ne touchent que .claude/ ne changent rien à ce que le serveur doit servir.
    const n = await git(dir, ['rev-list', '--count', `${served}..HEAD`, '--', '.', ':(exclude).claude']);
    if (n === '0') return `Serveur ${name} : à jour (${short}, seuls des réglages Claude ont été ajoutés depuis).${dirtyDeploy}`;
    return `Serveur ${name} : en retard de ${n} commit(s) (${short}). Continuer le développement, mise en ligne seulement sur demande.${dirtyDeploy}`;
  }
  return `Serveur ${name} : sert ${short}, sur une autre ligne que ce poste. À examiner avant toute mise en ligne.${dirtyDeploy}`;
}

async function checkServers(dir, clean) {
  const file = join(dir, '.claude', 'serveur.json');
  if (!existsSync(file)) return [];
  try {
    const list = JSON.parse(readFileSync(file, 'utf8')).serveurs ?? [];
    return await Promise.all(list.map((s) => checkServer(dir, s, clean)));
  } catch { return ['.claude/serveur.json illisible.']; }
}

function findRepos(dir, depth, out = []) {
  if (existsSync(join(dir, '.git'))) out.push(dir);
  if (!depth) return out;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isDirectory() && !e.name.startsWith('.') && !['node_modules', 'ARCHIVES', '_archive', '_journal'].includes(e.name)) findRepos(join(dir, e.name), depth - 1, out);
  }
  return out;
}

async function pool(items, size, fn) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) { const i = next++; results[i] = await fn(items[i]); }
  }));
  return results;
}

async function main() {
  const self = dirname(fileURLToPath(import.meta.url));
  const isGlobal = same(self, join(homedir(), '.claude', 'hooks'));
  const cwd = resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const top = await git(cwd, ['rev-parse', '--show-toplevel']);
  // --serveurs : seulement la comparaison avec les serveurs (projet qui synchronise déjà ses dépôts lui-même).
  if (process.argv.includes('--serveurs')) {
    const found = await checkServers(top ?? cwd, true);
    if (found.length) report(found);
    return;
  }
  // La copie globale se tait quand le dépôt ouvert à sa racine a déjà sa propre vérification.
  if (isGlobal && top && same(top, cwd)) {
    const settings = join(cwd, '.claude', 'settings.json');
    if (existsSync(settings) && /"SessionStart"/.test(readFileSync(settings, 'utf8'))) return;
  }
  const lines = [];
  if (top) {
    const repo = await checkRepo(top);
    lines.push(repo.clean && !repo.notes.length ? `OK : ce poste et GitHub au même commit (${repo.head}, branche ${repo.branch}), rien à commiter.` : repo.notes.join(' ') || 'À jour.');
    lines.push(...(await checkServers(top, repo.clean)));
  }
  // Dépôts voisins : sous-dépôts du projet, ou tout ce qui est sous un dossier sans dépôt.
  const projects = resolve(process.env.VERIF_GIT_RACINE || 'D:/_projet');
  const inside = !relative(projects, cwd).startsWith('..') && !/^[A-Za-z]:/.test(relative(projects, cwd));
  const scan = top ? top : inside ? cwd : same(cwd, homedir()) ? projects : null;
  if (scan && existsSync(scan)) {
    const repos = findRepos(scan, 4).filter((d) => !top || !same(d, top));
    const bad = (await pool(repos, 10, async (d) => ({ d, ...(await checkRepo(d)) }))).filter((r) => r.notes.length);
    if (repos.length) lines.push(`${repos.length} dépôt(s) vérifié(s) sous ${scan} : ${bad.length ? `${bad.length} à regarder.` : 'tous à jour.'}`);
    for (const r of bad) lines.push(`- ${relative(scan, r.d)} : ${r.notes.join(' ')}`);
  }
  if (lines.length) report(lines);
}

function report(lines) {
  const text = lines.join('\n');
  console.log(JSON.stringify({
    systemMessage: `Git : ${text}`,
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `Vérification Git au démarrage :\n${text}\nAvant de développer : si ce poste et GitHub diffèrent, rétablir l’égalité (commit, pull, push) en prévenant l’utilisateur. Un serveur en retard ne se met en ligne que sur sa demande.`,
    },
  }));
}

main().catch((error) => console.log(JSON.stringify({ systemMessage: `Git : vérification impossible (${error.message}).` })));
