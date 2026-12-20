import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  db.exec(`CREATE TABLE audit (kind TEXT, id TEXT);
    CREATE TRIGGER m_i AFTER INSERT ON models BEGIN INSERT INTO audit VALUES ('insert', NEW.id); END;
    CREATE TRIGGER m_u AFTER UPDATE ON models BEGIN INSERT INTO audit VALUES ('update', NEW.id); END;
    CREATE TRIGGER m_d AFTER DELETE ON models BEGIN INSERT INTO audit VALUES ('delete', OLD.id); END;
    CREATE TRIGGER s_u AFTER UPDATE ON model_params BEGIN INSERT INTO audit VALUES ('schema update', NEW.model_id); END;
    CREATE TRIGGER s_d AFTER DELETE ON model_params BEGIN INSERT INTO audit VALUES ('schema delete', OLD.model_id); END;`);
  const prepare = (sql, args=[]) => ({ bind: (...values) => prepare(sql, values),
    all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => ({ meta: db.prepare(sql).run(...args) }) });
  const DB = { prepare, async batch(list) { db.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
  return { db, sync: () => worker.fetch(new Request('http://localhost/api/sync', { method:'POST' }), { DB }),
    expire: () => db.exec("UPDATE catalog_meta SET value=datetime('now','-3 hours') WHERE key IN ('refresh_lease','last_sync'); DELETE FROM audit;") };
}

test('refresh skips identical model and schema writes, applies targeted edits, and rejects partial catalogs', async t => {
  const f = fixture();
  let models = ['steady','change','retire'].map(name=>({name, endpoint:`/api/v1/${name}`}));
  let total = models.length;
  const paths = Object.fromEntries(models.map(({endpoint}) => [endpoint,{post:{requestBody:{content:{'application/json':{schema:{properties:{steps:{type:'integer'}}}}}}}}]));
  const upstream = t.mock.method(globalThis, 'fetch', async url => url.endsWith('/models') ? Response.json({total,models}) : Response.json({paths}));
  assert.equal((await f.sync()).status, 200);
  assert.equal((await f.sync()).status, 429);
  assert.equal(upstream.mock.callCount(), 2);
  f.expire();
  assert.equal((await f.sync()).status, 200);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM audit').get().n, 0);
  f.expire();
  models = models.slice(0,2);
  assert.equal((await f.sync()).status, 502);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM models').get().n, 3);
  total = models.length;
  models[1].cost = 0.5;
  paths[models[1].endpoint].post.requestBody.content['application/json'].schema.properties.steps.default = 10;
  const res = await f.sync();
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).changes, { inserted_models:0, updated_models:1, removed_models:1, changed_schemas:1, removed_schemas:1 });
  assert.deepEqual(f.db.prepare('SELECT kind,id FROM audit ORDER BY rowid').all().map(r => [r.kind,r.id]),
    [['update','change'],['schema update','change'],['schema delete','retire'],['delete','retire']]);
});
