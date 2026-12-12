// Builds data/db.7z for a cabinet's REMED Serveur: the shared reference (SNOMED,
// medicines, forms, common templates…) with NO structure, account, patient or licence.
// A fresh install then shows the licence activation screen, and the cabinet's own
// data arrives from the online server.
//   bun scripts/make-fresh-db.ts <source.db> [work-dir]
// The source is copied with SQLite's online backup first: a running backend may keep writing to it.
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tenantTableKind } from '../../remed_web/backend/db/newDb/tenancy/tables';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = process.argv[2] && resolve(process.argv[2]);
if (!source || !existsSync(source)) throw new Error('Usage: bun scripts/make-fresh-db.ts <source.db> [work-dir]');
const work = resolve(process.argv[3] || join(root, '.fresh-db'));
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const copy = join(work, 'remed.db');
execFileSync('sqlite3', [source, `.backup '${copy}'`], { stdio: 'inherit' });

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
const db = new Database(copy);
db.exec('PRAGMA foreign_keys=OFF');
const tables = (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(t => t.name);
const columns = (table: string) => new Set((db.query(`PRAGMA table_info(${q(table)})`).all() as { name: string }[]).map(c => c.name));
// Technical tables to keep: migration bookkeeping and full-text indexes of the reference.
const KEEP_TECHNICAL = new Set([
  'migratedItems', 'migrationSessions', 'concepts_fts', 'nativeThemeAssetCleanups',
  // Computed once from the reference (SNOMED hierarchy, tenant columns): recomputing takes minutes.
  '_conceptHierarchyState', '_tenantSchemaState',
]);
// Install-wide configuration (feature references, version): not a cabinet's data.
const KEEP_TABLES = new Set(['remedConfigs']);
// Same rule as the structure mode of a paired device (centralSync/structureMode.ts):
// common prescription templates keep their medicines, intakes and tasks.
const COMMON_TEMPLATE_MEDICINES = `SELECT j.value FROM "ordonnanceTemplates" t, json_each(t."ordonnanceMedicines") j WHERE t."hospitalId" IS NULL AND json_valid(t."ordonnanceMedicines")`;
const templateChildren = (column: string) =>
  `SELECT k.value FROM "ordonnanceMedicines" m, json_each(m.${q(column)}) k WHERE json_valid(m.${q(column)}) AND m."patient" IS NULL AND m."ordonnance" IS NULL AND m."id" IN (${COMMON_TEMPLATE_MEDICINES})`;
const KEEP_STRUCTURE: Record<string, string> = {
  ordonnanceMedicines: `"patient" IS NULL AND "ordonnance" IS NULL AND "id" IN (${COMMON_TEMPLATE_MEDICINES})`,
  intakes: `"id" IN (${templateChildren('intakes')})`,
  tasks: `"patient" IS NULL AND "id" IN (${templateChildren('tasks')})`,
  examResultEvents: `"id" = 'examResultEvents:baseline-complete'`,
};
const report: Record<string, number> = {};
const remove = (table: string, keep?: string) => {
  const before = (db.query(`SELECT COUNT(*) n FROM ${q(table)}`).get() as { n: number }).n;
  db.exec(`DELETE FROM ${q(table)}${keep ? ` WHERE NOT (${keep})` : ''}`);
  const after = (db.query(`SELECT COUNT(*) n FROM ${q(table)}`).get() as { n: number }).n;
  if (before !== after) report[table] = before - after;
};
// Children first: the template rules read ordonnanceTemplates / ordonnanceMedicines.
const order = [...tables].sort((a, b) => Number(b === 'intakes' || b === 'tasks') - Number(a === 'intakes' || a === 'tasks'));
db.transaction(() => {
  for (const table of order) {
    if (/_fts_(data|idx|docsize|config|content)$/.test(table)) continue; // FTS shadow tables follow their table
    if (KEEP_TABLES.has(table)) continue;
    const kind = tenantTableKind(table);
    if (kind === 'platform') remove(table);
    else if (kind === 'structure') remove(table, KEEP_STRUCTURE[table]);
    else if (kind === 'shared') {
      if (columns(table).has('hospitalId')) remove(table, '"hospitalId" IS NULL');
    } else if (!KEEP_TECHNICAL.has(table)) {
      // Sync journal, tenant backfill state, receipts, sessions: recreated by the server.
      if (table === 'patients_fts') db.exec(`INSERT INTO ${q(table)}(${q(table)}) VALUES('delete-all')`);
      else remove(table);
    }
  }
})();
const left = (table: string) => tables.includes(table) ? (db.query(`SELECT COUNT(*) n FROM ${q(table)}`).get() as { n: number }).n : null;
console.log('Removed rows:', report);
console.log('Left:', { users: left('users'), hospitals: left('hospitals'), services: left('services'), patients: left('patients'), concepts: left('concepts'), medicines: left('medicines'), ordonnanceTemplates: left('ordonnanceTemplates') });
for (const table of ['users', 'hospitals', 'services', 'patients']) if (left(table)) throw new Error(`${table} is not empty`);
db.exec('VACUUM');
db.close();
console.log('Database:', (statSync(copy).size / 1e6).toFixed(0), 'MB');

const archive = join(root, 'data', 'db.7z');
// Outside data/: everything in data/ ships in the installer.
const previous = join(root, `.db-before-${new Date().toISOString().slice(0, 10)}.7z`);
mkdirSync(join(root, 'data'), { recursive: true });
if (existsSync(archive) && !existsSync(previous)) renameSync(archive, previous);
rmSync(archive, { force: true });
execFileSync('7zz', ['a', '-t7z', '-mx=7', archive, copy], { stdio: 'inherit' });
console.log(archive, (statSync(archive).size / 1e6).toFixed(0), 'MB');
