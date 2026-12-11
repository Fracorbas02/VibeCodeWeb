// tests/v9.skillwrite.test.js — v9 self-improvement : writeSkillFile (écriture SKILL.md par
// l'agent via l'outil MCP vcw_skill_write) : création, mise à jour, validations, anti-symlink, 0600.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { writeSkillFile, parseSkillMd, MAX_SKILL_CONTENT } from '../src/core/skillsmd.js';

function tmpSkills() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-skills-'));
  fs.mkdirSync(path.join(root, '.vibe', 'skills'), { recursive: true });
  return path.join(root, '.vibe', 'skills');
}

test('writeSkillFile crée <dir>/<name>/SKILL.md avec frontmatter, 0600', () => {
  const dir = tmpSkills();
  const r = writeSkillFile(dir, { name: 'deploiement', description: 'Proc de déploiement', content: '# Déploiement\n\nétapes…' });
  assert.equal(r.path, path.join(fs.realpathSync(dir), 'deploiement', 'SKILL.md'));
  assert.ok(r.bytes > 0);
  const st = fs.statSync(r.path);
  assert.equal(st.mode & 0o777, 0o600, 'SKILL.md en 0600');
  const doc = parseSkillMd(fs.readFileSync(r.path, 'utf8'));
  assert.equal(doc.name, 'deploiement');
  assert.equal(doc.description, 'Proc de déploiement');
  assert.ok(doc.body.includes('étapes'));
});

test('writeSkillFile met à jour (self-improvement) sans écraser le frontmatter à la main', () => {
  const dir = tmpSkills();
  writeSkillFile(dir, { name: 'debug', description: 'v1', content: 'v1' });
  writeSkillFile(dir, { name: 'debug', description: 'v2', content: 'v2\nplus de détails' });
  const doc = parseSkillMd(fs.readFileSync(path.join(dir, 'debug', 'SKILL.md'), 'utf8'));
  assert.equal(doc.description, 'v2');
  assert.ok(doc.body.includes('v2'));
  assert.ok(!doc.body.includes('v1'), 'ancien contenu remplacé');
});

test('writeSkillFile rejette name invalide / content trop long', () => {
  const dir = tmpSkills();
  assert.throws(() => writeSkillFile(dir, { name: '../escape', content: 'x' }), (e) => e.code === 'bad_request');
  assert.throws(() => writeSkillFile(dir, { name: 'X', content: 'x' }), (e) => e.code === 'bad_request');
  assert.throws(() => writeSkillFile(dir, { name: 'ok', content: 'x'.repeat(MAX_SKILL_CONTENT + 1) }), (e) => e.code === 'too_large');
});

test('writeSkillFile refuse un répertoire existant qui est un symlink hors racine', () => {
  const dir = tmpSkills();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vcw-outside-'));
  fs.symlinkSync(outside, path.join(dir, 'piege'), 'dir');
  assert.throws(() => writeSkillFile(dir, { name: 'piege', content: 'x' }), (e) => e.code === 'forbidden');
  assert.ok(!fs.existsSync(path.join(outside, 'SKILL.md')), 'rien écrit hors racine');
});
