#!/usr/bin/env node
/**
 * Checks the .npmrc of every edge function that imports a private @digitalvirgo package, before
 * `supabase functions serve / deploy` fails with the misleading "npm package ... does not exist".
 *
 *   node scripts/npmrc-check.mjs [--functions <dir>]   (default: supabase/functions of this repo)
 *
 * For each function: .npmrc present, token accepted by the registry (`npm whoami`), package visible
 * and the version range of its deno.json published. Tokens are never printed. Exit code 1 on a problem.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Private packages of a deno.json: [{ name: '@digitalvirgo/x', range: '^1.2.0' }]. */
export function privatePackages(denoJsonText) {
  const imports = JSON.parse(denoJsonText).imports ?? {};
  const out = [];
  for (const target of Object.values(imports)) {
    const m = /^npm:(@digitalvirgo\/[^@/]+)(?:@([^/]+))?/.exec(String(target));
    if (m) out.push({ name: m[1], range: m[2] ?? 'latest' });
  }
  return out;
}

/** Problem text for an npm error output (null when not an auth / visibility error). */
export function explainNpmError(output) {
  if (/E401|Unable to authenticate|invalid.*token|token.*(expired|revoked)/i.test(output)) {
    return 'token rejected (E401): expired or revoked, create a new read token on npmjs.com';
  }
  if (/E403/.test(output)) return 'token without permission on the package (E403)';
  if (/E404/.test(output)) return 'package not visible with this token (E404): no access to @digitalvirgo, or the package does not exist';
  if (/ETARGET|No matching version/i.test(output)) return 'no published version matches the range';
  return null;
}

function npm(args, npmrc) {
  const res = spawnSync('npm', [...args, '--userconfig', npmrc], { encoding: 'utf-8' });
  return { ok: res.status === 0, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

/** Checks one function; returns the list of problems (empty = ok). */
export function checkFunction(dir) {
  const npmrc = path.join(dir, '.npmrc');
  const packages = privatePackages(fs.readFileSync(path.join(dir, 'deno.json'), 'utf-8'));
  if (!fs.existsSync(npmrc)) return ['.npmrc missing (gitignored: copy it with npm run local:npmrc -- --from <file>)'];

  const who = npm(['whoami'], npmrc);
  if (!who.ok) return [explainNpmError(who.out) ?? `npm whoami failed: ${who.out.trim().split('\n')[0]}`];

  const problems = [];
  for (const pkg of packages) {
    const view = npm(['view', `${pkg.name}@${pkg.range}`, 'version', '--json'], npmrc);
    if (!view.ok) problems.push(`${pkg.name}: ${explainNpmError(view.out) ?? view.out.trim().split('\n')[0]}`);
    // A range nothing satisfies answers 0 with an empty body.
    else if (!view.out.trim()) problems.push(`${pkg.name}@${pkg.range}: no published version matches the range`);
  }
  return problems;
}

export function main(argv) {
  const i = argv.indexOf('--functions');
  const functionsDir = path.resolve(i >= 0 ? argv[i + 1] : path.join(ROOT, 'supabase/functions'));
  const names = fs
    .readdirSync(functionsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(functionsDir, d.name, 'deno.json')))
    .map((d) => d.name)
    // Only npm: imports need the registry (e.g. dvlive maps its @digitalvirgo import to a local SDK).
    .filter((name) => privatePackages(fs.readFileSync(path.join(functionsDir, name, 'deno.json'), 'utf-8')).length > 0);

  let failed = 0;
  for (const name of names) {
    const problems = checkFunction(path.join(functionsDir, name));
    if (problems.length === 0) console.log(`ok    ${name}`);
    else {
      failed++;
      for (const p of problems) console.log(`FAIL  ${name}: ${p}`);
    }
  }
  if (names.length === 0) console.log('No function imports a private @digitalvirgo package.');
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
