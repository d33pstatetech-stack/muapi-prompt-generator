// Legacy catalog tables use a single model ID and key/value sync metadata.
const MODEL_COLUMNS = ['name', 'description', 'category', 'family', 'group_of', 'cost', 'cost_currency',
  'dynamic_pricing', 'endpoint', 'estimate_endpoint', 'playground_url', 'llms_txt_url'];
const SCHEMA_PAGE = 200;

export const CATALOG_RETRY_SECONDS = 2 * 60 * 60;

export async function claimCatalogRefresh(DB) {
  const { meta } = await DB.prepare(`INSERT INTO catalog_meta (key, value)
    SELECT 'refresh_lease', datetime('now') WHERE NOT EXISTS (
      SELECT 1 FROM catalog_meta WHERE key = 'last_sync' AND datetime(value) > datetime('now', ?)
    ) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
    WHERE datetime(catalog_meta.value) <= datetime('now', '-30 minutes')`)
    .bind(`-${CATALOG_RETRY_SECONDS} seconds`).run();
  return meta.changes === 1;
}

export async function releaseCatalogRefresh(DB) {
  // A failed refresh can be retried. If D1 is blocked, the lease expires on its own.
  try { await DB.prepare("DELETE FROM catalog_meta WHERE key = 'refresh_lease'").run(); } catch { /* quota outage */ }
}

export async function writeCatalogDelta(DB, rows) {
  if (!rows.length || new Set(rows.map(r => r.id)).size !== rows.length) {
    throw new Error('Empty catalog or duplicate IDs; existing catalog kept.');
  }
  const { results: existing } = await DB.prepare(`SELECT id, ${MODEL_COLUMNS.join(', ')} FROM models`).all();
  const current = new Map(existing.map(r => [r.id, r]));
  const pending = new Map();
  const batches = [[]];
  const encoder = new TextEncoder();
  let bytes = 0;
  function add(sql, ...args) {
    const size = sql.length + encoder.encode(JSON.stringify(args)).length;
    let batch = batches.at(-1);
    if (batch.length && (batch.length >= 250 || bytes + size > 400_000)) {
      batch = [];
      batches.push(batch);
      bytes = 0;
    }
    batch.push(DB.prepare(sql).bind(...args));
    bytes += size;
  }

  const changes = { inserted_models: 0, updated_models: 0, removed_models: 0, changed_schemas: 0, removed_schemas: 0 };
  for (const row of rows) {
    const previous = current.get(row.id);
    current.delete(row.id);
    if (!previous) {
      add(`INSERT INTO models (id, ${MODEL_COLUMNS.join(', ')}) VALUES (?, ${MODEL_COLUMNS.map(() => '?').join(', ')})`, row.id, ...row.values);
      changes.inserted_models++;
    } else {
      const changed = MODEL_COLUMNS.flatMap((key, i) => previous[key] === row.values[i] ? [] : [[key, row.values[i]]]);
      if (changed.length) {
        add(`UPDATE models SET ${changed.map(([key]) => `${key} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`,
          ...changed.map(([, value]) => value), row.id);
        changes.updated_models++;
      }
    }
    if (row.schema) pending.set(row.id, [JSON.stringify(row.schema.params), JSON.stringify(row.schema.defaults)]);
  }

  const removedSchemas = [];
  const withParams = pending.size;
  const writeSchema = (id, [schema, defaults]) => {
    add(`INSERT INTO model_params (model_id, schema_json, defaults_json) VALUES (?, ?, ?)
      ON CONFLICT(model_id) DO UPDATE SET schema_json = excluded.schema_json,
        defaults_json = excluded.defaults_json, updated_at = datetime('now')`, id, schema, defaults);
    changes.changed_schemas++;
  };
  let cursor = '';
  let reads = 0;
  while (true) {
    const { results } = await DB.prepare(`SELECT model_id, schema_json, defaults_json FROM model_params
      WHERE model_id > ? ORDER BY model_id LIMIT ?`).bind(cursor, SCHEMA_PAGE).all();
    reads++;
    for (const row of results) {
      const next = pending.get(row.model_id);
      if (!next) removedSchemas.push(row.model_id);
      else if (row.schema_json !== next[0] || row.defaults_json !== next[1]) writeSchema(row.model_id, next);
      pending.delete(row.model_id);
    }
    if (results.length < SCHEMA_PAGE) break;
    cursor = results.at(-1).model_id;
  }
  for (const [id, next] of pending) writeSchema(id, next);

  // Apply changes first and prune solely by retired IDs, never by table reset.
  const remove = (table, column, ids) => {
    for (let i = 0; i < ids.length; i += 200) {
      add(`DELETE FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`, JSON.stringify(ids.slice(i, i + 200)));
    }
  };
  remove('model_params', 'model_id', removedSchemas);
  remove('models', 'id', [...current.keys()]);
  changes.removed_models = current.size;
  changes.removed_schemas = removedSchemas.length;
  add(`INSERT INTO catalog_meta (key, value) VALUES ('total_models', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now') WHERE value IS NOT excluded.value`, String(rows.length));
  add(`INSERT INTO catalog_meta (key, value) VALUES ('last_sync', datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`);
  if (reads + batches.length > 44) throw new Error('Catalog delta exceeds the D1 request budget; existing catalog kept.');
  for (const batch of batches) await DB.batch(batch);
  return { total: rows.length, with_params: withParams, added: rows.length - existing.length, previous: existing.length, changes };
}
