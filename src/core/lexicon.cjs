const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { atomicJSON } = require('./storage.cjs');
const SEED = [
  { word: 'WebAssembly', aliases: ['web assembly'], meaning: 'Portable binary instruction format for compiled code.', scope: 'project' },
  { word: 'Native AOT', aliases: ['native a o t'], meaning: 'Ahead-of-time compilation to a native executable.', scope: 'project' },
  { word: 'C#', aliases: ['c sharp', 'see sharp'], meaning: 'The C# programming language.', scope: 'general' },
  { word: '.NET', aliases: ['dot net'], meaning: 'The .NET development platform.', scope: 'general' },
  { word: 'NuGet', aliases: ['new get'], meaning: 'The .NET package manager.', scope: 'general' },
  { word: 'MSBuild', aliases: ['m s build'], meaning: 'The .NET build engine.', scope: 'general' },
  { word: 'OpenTelemetry', aliases: ['open telemetry'], meaning: 'Instrumentation and observability APIs.', scope: 'general' },
  { word: 'MCP', aliases: ['m c p'], meaning: 'Model Context Protocol.', scope: 'general' }
];
function normalizeScope(scope) {
  return scope && scope !== 'general' ? 'project' : 'general';
}
function applyLexicon(text, entries) {
  const replacements = entries.flatMap(e => e.aliases.map(alias => ({ alias, word: e.word }))).filter(e => e.alias && e.alias.toLowerCase() !== e.word.toLowerCase()).sort((a, b) => b.alias.length - a.alias.length);
  const changes = [];
  for (const { alias, word } of replacements) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'giu');
    text = text.replace(pattern, match => { changes.push({ from: match, to: word }); return word; });
  }
  return { text, changes };
}
class Lexicon {
  constructor(root) {
    this.file = path.join(root, 'lexicon.json');
    if (fs.existsSync(this.file)) {
      const loaded = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = {
        ...loaded,
        project: normalizeScope(loaded.project),
        entries: Array.isArray(loaded.entries) ? loaded.entries.map(e => ({ ...e, scope: normalizeScope(e.scope) })) : []
      };
    } else {
      this.data = { project: 'project', focusUntil: Date.now() + 2 * 86400000, entries: SEED.map(e => ({ ...e, id: randomUUID(), source: 'Starter vocabulary', createdAt: new Date().toISOString() })) };
    }
    this.save();
  }
  save() { atomicJSON(this.file, this.data); }
  currentProject() { return this.data.project === 'project' && this.data.focusUntil > Date.now() ? 'project' : 'general'; }
  snapshot() { return { ...this.data, activeProject: this.currentProject() }; }
  context() { const project = this.currentProject(); return { project, entries: this.data.entries.filter(e => e.scope === 'general' || e.scope === project) }; }
  setFocus(project) { if (!['project', 'general'].includes(project)) throw new Error('Choose a known project.'); this.data.project = project; this.data.focusUntil = project === 'project' ? Date.now() + 2 * 86400000 : 0; this.save(); return this.snapshot(); }
  add({ word, aliases = [], meaning = '', scope = this.currentProject(), source = 'Your correction' }) {
    word = String(word || '').trim().slice(0, 100);
    if (!word) throw new Error('Enter the correct spelling.');
    const entry = { id: randomUUID(), word, aliases: [...new Set(aliases.map(x => String(x).trim()).filter(Boolean))].slice(0, 10).map(x => x.slice(0, 100)), meaning: String(meaning).slice(0, 400), scope: scope === 'project' ? 'project' : 'general', source, createdAt: new Date().toISOString() };
    if (this.data.entries.length >= 100) throw new Error('Your lexicon is full. Remove unused entries before adding more.');
    const existing = this.data.entries.find(e => e.word === word && e.scope === entry.scope);
    if (existing) { existing.aliases = [...new Set([...existing.aliases, ...entry.aliases])]; existing.meaning = entry.meaning || existing.meaning; existing.source = source; } else this.data.entries.push(entry);
    this.save(); return existing || entry;
  }
  remove(id) { this.data.entries = this.data.entries.filter(e => e.id !== id); this.save(); }
}
function detectCorrection(before, after) {
  const a = before.trim().split(/\s+/), b = after.trim().split(/\s+/);
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const from = a.slice(start, endA).join(' ').replace(/[,;:!?]+$/, '');
  const to = b.slice(start, endB).join(' ').replace(/[,;:!?]+$/, '');
  if (!from || !to || from === to || endA - start > 4 || endB - start > 3 || from.length > 100 || to.length > 100) return null;
  if (!/[a-z][A-Z]|\.[A-Z]|[A-Z]{2,}|[\w][#_]/.test(to)) return null;
  return { from, to };
}
module.exports = { Lexicon, applyLexicon, detectCorrection, SEED };
