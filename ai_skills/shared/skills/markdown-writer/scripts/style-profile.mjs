#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { resolveProfile } from './profile-resolver.mjs';

const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const presetPath = path.join(skillRoot, 'assets', 'style-presets.json');

function usage() {
  console.log(`Usage:
  node scripts/style-profile.mjs list
  node scripts/style-profile.mjs show <profile-id> [--language ko|en] [--frontmatter]
  node scripts/style-profile.mjs suggest --text <request-or-summary> [--language ko|en]
  node scripts/style-profile.mjs resolve <profile-id> --source <markdown-path> [--language ko|en] [--frontmatter]
  node scripts/style-profile.mjs validate
`);
}

function parseArgs(argv) {
  const args = [...argv];
  const command = args.shift() || '';
  const result = { command, id: '', language: 'en', text: '', source: '', frontmatter: false };
  if (command === 'show' || command === 'resolve') result.id = args.shift() || '';
  while (args.length) {
    const token = args.shift();
    if (token === '--language') result.language = String(args.shift() || 'en').toLowerCase();
    else if (token === '--text') result.text = args.shift() || '';
    else if (token === '--source') result.source = args.shift() || '';
    else if (token === '--frontmatter') result.frontmatter = true;
    else throw new Error(`Unknown option: ${token}`);
  }
  return result;
}

async function loadPresets() {
  return JSON.parse(await fs.readFile(presetPath, 'utf8'));
}

function resolvedFrontmatter(profile, language) {
  const frontmatter = { styleProfile: profile.id, ...profile.frontmatter };
  const font = frontmatter.appearanceFont;
  frontmatter.appearanceFont = typeof font === 'object' ? font[language] || font.en || Object.values(font)[0] : font;
  return frontmatter;
}

function yamlValue(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  return /^[A-Za-z0-9_.-]+$/.test(String(value)) ? String(value) : JSON.stringify(String(value));
}

function toFrontmatter(profile, language) {
  const values = resolvedFrontmatter(profile, language);
  return `---\n${Object.entries(values).map(([key, value]) => `${key}: ${yamlValue(value)}`).join('\n')}\n---`;
}

function scoreProfile(profile, text) {
  const normalized = String(text).toLowerCase();
  return profile.signals.reduce((score, signal) => score + (normalized.includes(String(signal).toLowerCase()) ? 1 : 0), 0);
}

function validate(data) {
  const ids = new Set();
  const errors = [];
  for (const profile of data.profiles || []) {
    if (!profile.id || ids.has(profile.id)) errors.push(`invalid or duplicate profile id: ${profile.id || '<missing>'}`);
    ids.add(profile.id);
    if (!profile.template || !profile.frontmatter || !Array.isArray(profile.signals)) errors.push(`incomplete profile: ${profile.id}`);
    if (!profile.signature?.id || !Array.isArray(profile.signature?.recommendedClasses)) errors.push(`missing profile signature: ${profile.id}`);
  }
  if (!ids.has(data.defaultProfile)) errors.push(`unknown default profile: ${data.defaultProfile}`);
  return errors;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const data = await loadPresets();
  const errors = validate(data);
  if (errors.length) throw new Error(errors.join('\n'));

  if (options.command === 'validate') {
    await Promise.all(data.profiles.map((profile) => fs.access(path.join(skillRoot, profile.template))));
    console.log(`Valid style profiles: ${data.profiles.length}`);
    return;
  }
  if (options.command === 'list') {
    console.log(data.profiles.map(({ id, label, useWhen }) => `${id}\t${label}\t${useWhen}`).join('\n'));
    return;
  }
  if (options.command === 'show') {
    const profile = data.profiles.find((candidate) => candidate.id === options.id);
    if (!profile) throw new Error(`Unknown profile: ${options.id}`);
    console.log(options.frontmatter ? toFrontmatter(profile, options.language) : JSON.stringify({ ...profile, frontmatter: resolvedFrontmatter(profile, options.language) }, null, 2));
    return;
  }
  if (options.command === 'suggest') {
    if (!options.text) throw new Error('suggest requires --text');
    const ranked = data.profiles
      .map((profile) => ({ id: profile.id, label: profile.label, score: scoreProfile(profile, options.text), useWhen: profile.useWhen }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const candidates = ranked[0].score > 0 ? ranked.slice(0, 3) : ranked.filter((item) => item.id === data.defaultProfile);
    console.log(JSON.stringify({ note: 'Candidate ranking only; choose from the full style brief.', candidates }, null, 2));
    return;
  }
  if (options.command === 'resolve') {
    if (!options.source) throw new Error('resolve requires --source');
    const profile = data.profiles.find((candidate) => candidate.id === options.id);
    if (!profile) throw new Error(`Unknown profile: ${options.id}`);
    const source = await fs.readFile(path.resolve(options.source), 'utf8');
    const resolved = resolveProfile(profile, { language: options.language, source });
    console.log(options.frontmatter
      ? `---\n${Object.entries(resolved.frontmatter).map(([key, value]) => `${key}: ${yamlValue(value)}`).join('\n')}\n---`
      : JSON.stringify(resolved, null, 2));
    return;
  }
  usage();
  process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.stack || String(error));
  process.exit(1);
});
