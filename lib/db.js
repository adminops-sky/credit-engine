'use strict';
/*
 * طبقة الوصول لقاعدة البيانات: SQL Server للإنتاج، وSQLite للتجربة والاختبار.
 * الاستعلامات تُكتب بعلامات ? وتُحوَّل تلقائيًا إلى @p0, @p1 ... في SQL Server.
 * الواجهة: db.all(sql, params) / db.get(sql, params) / db.run(sql, params) / db.close()
 */
const fs = require('fs');
const path = require('path');

function splitBatches(text) {
  return text.split(/^\s*GO\s*$/mi).map((s) => s.trim()).filter(Boolean);
}

function schemaFile(kind) {
  return path.join(__dirname, '..', 'sql', kind === 'mssql' ? 'schema.sqlserver.sql' : 'schema.sqlite.sql');
}

async function openSqlite(env) {
  const { DatabaseSync } = require('node:sqlite');
  const file = env.SQLITE_PATH || path.join(__dirname, '..', 'data', 'credit.db');
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  const norm = (params) => (params || []).map((v) => (v === undefined ? null : v));
  return {
    kind: 'sqlite',
    async all(sql, params) { return raw.prepare(sql).all(...norm(params)).map((r) => ({ ...r })); },
    async get(sql, params) {
      const r = raw.prepare(sql).get(...norm(params));
      return r ? { ...r } : null;
    },
    async run(sql, params) {
      const r = raw.prepare(sql).run(...norm(params));
      return { changes: Number(r.changes) };
    },
    async exec(sql) { raw.exec(sql); },
    async close() { raw.close(); }
  };
}

async function openMssql(env) {
  let sql;
  try {
    sql = require('mssql');
  } catch (e) {
    throw new Error('حزمة mssql غير مثبتة. نفّذ: npm install');
  }
  const config = env.MSSQL_CONNECTION_STRING || {
    server: env.MSSQL_SERVER,
    port: env.MSSQL_PORT ? Number(env.MSSQL_PORT) : 1433,
    database: env.MSSQL_DATABASE,
    user: env.MSSQL_USER,
    password: env.MSSQL_PASSWORD,
    options: {
      encrypt: env.MSSQL_ENCRYPT !== 'false',
      trustServerCertificate: env.MSSQL_TRUST_CERT === 'true'
    },
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 }
  };
  if (typeof config === 'object' && (!config.server || !config.database)) {
    throw new Error('أكمل إعدادات MSSQL_SERVER وMSSQL_DATABASE في ملف البيئة.');
  }
  const pool = await new sql.ConnectionPool(config).connect();

  async function exec(text, params) {
    const req = pool.request();
    let i = 0;
    const q = text.replace(/\?/g, () => '@p' + (i++));
    (params || []).forEach((v, k) => {
      const name = 'p' + k;
      if (v === undefined || v === null) req.input(name, sql.NVarChar(sql.MAX), null);
      else if (typeof v === 'number') req.input(name, sql.Float, v);
      else if (typeof v === 'string') req.input(name, v.length <= 4000 ? sql.NVarChar(4000) : sql.NVarChar(sql.MAX), v);
      else req.input(name, v);
    });
    return req.query(q);
  }
  return {
    kind: 'mssql',
    async all(text, params) { return (await exec(text, params)).recordset || []; },
    async get(text, params) { const r = (await exec(text, params)).recordset || []; return r[0] || null; },
    async run(text, params) { const r = await exec(text, params); return { changes: (r.rowsAffected || [0])[0] || 0 }; },
    async exec(text) { await pool.request().batch(text); },
    async close() { await pool.close(); }
  };
}

async function openLibsql(env) {
  const { createClient } = require('@libsql/client');
  const client = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
  const norm = (params) => (params || []).map((v) => (v === undefined ? null : v));
  const rows = (r) => r.rows.map((row) => { const o = {}; r.columns.forEach((c, i) => { o[c] = row[i]; }); return o; });
  return {
    kind: 'sqlite', // نفس لهجة SQL ونفس ملف المخطط
    async all(sql, params) { return rows(await client.execute({ sql, args: norm(params) })); },
    async get(sql, params) { const r = rows(await client.execute({ sql, args: norm(params) })); return r[0] || null; },
    async run(sql, params) { const r = await client.execute({ sql, args: norm(params) }); return { changes: Number(r.rowsAffected) }; },
    async exec(sql) { await client.executeMultiple(sql); },
    async close() { client.close(); }
  };
}

async function open(env) {
  const kind = String(env.DB_KIND || 'sqlite').toLowerCase();
  const db = kind === 'mssql' ? await openMssql(env) : kind === 'libsql' ? await openLibsql(env) : await openSqlite(env);
  // SKIP_SCHEMA=true: المخطط أُنشئ يدويًا بحساب مدير قاعدة البيانات، فلا يحتاج حساب التطبيق صلاحية ALTER
  if (String(env.SKIP_SCHEMA || '') !== 'true') {
    for (const batch of splitBatches(fs.readFileSync(schemaFile(db.kind), 'utf8'))) {
      await db.exec(batch);
    }
    // ترقية قاعدة SQLite/Turso قائمة: عمود البنود المخصصة (SQL Server يُرقّى من ملف المخطط)
    if (db.kind === 'sqlite') {
      const cols = await db.all('PRAGMA table_info(applications)', []);
      if (cols.length && !cols.some((c) => c.name === 'extra_json')) await db.exec('ALTER TABLE applications ADD COLUMN extra_json TEXT');
    }
  }
  return db;
}

/* يهرّب أحرف LIKE الخاصة (% _ [ \) لاستخدامها مع ESCAPE '\' */
function likeEscape(s) {
  return String(s).replace(/[\\%_\[]/g, (c) => '\\' + c);
}

module.exports = { open, likeEscape, splitBatches };
