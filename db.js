const { Pool } = require('pg');
require('dotenv').config();

function createPoolConfig() {
  const useSsl = process.env.DATABASE_SSL !== 'false';
  const sslConfig = useSsl ? { rejectUnauthorized: false } : false;

  if (process.env.DATABASE_URL) {
    let connStr = process.env.DATABASE_URL;
    if (useSsl) {
      try {
        const u = new URL(connStr);
        if (u.searchParams.has('sslmode') && !u.searchParams.has('uselibpqcompat')) {
          u.searchParams.set('uselibpqcompat', 'true');
          connStr = u.toString();
        }
      } catch (_) {}
    }
    return {
      connectionString: connStr,
      ssl: sslConfig,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    };
  }

  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASS || '',
    database: process.env.DB_NAME || 'defaultdb',
    ssl: sslConfig,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000
  };
}

const pgPool = new Pool(createPoolConfig());

/**
 * Converts MySQL-style `?` placeholders (including `IN (?)` and bulk `VALUES ?`)
 * into PostgreSQL `$1, $2, ...` positional parameters while skipping string literals.
 */
function convertPlaceholders(sql, params = []) {
  if (!Array.isArray(params) || params.length === 0) {
    return { text: sql, values: params || [] };
  }

  let out = '';
  const values = [];
  let paramIdx = 0;
  let pgIdx = 1;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const prev = i > 0 ? sql[i - 1] : '';

    if (ch === "'" && !inDoubleQuote) {
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      if (prev !== '\\') {
        inSingleQuote = !inSingleQuote;
      }
      out += ch;
      continue;
    }

    if (ch === '"' && !inSingleQuote) {
      if (prev !== '\\') {
        inDoubleQuote = !inDoubleQuote;
      }
      out += ch;
      continue;
    }

    if (ch === '?' && !inSingleQuote && !inDoubleQuote) {
      const val = params[paramIdx++];
      const before = out.slice(-16).toUpperCase();
      const after = sql.slice(i + 1).trimStart();

      // Handle `IN (?)` with array parameter
      if (/IN\s*\(\s*$/.test(before) && after.startsWith(')') && Array.isArray(val)) {
        if (val.length === 0) {
          out += 'NULL';
        } else {
          const placeholders = val.map((item) => {
            values.push(item);
            return `$${pgIdx++}`;
          });
          out += placeholders.join(', ');
        }
        continue;
      }

      // Handle bulk `VALUES ?` with array of row arrays
      if (/VALUES\s+$/.test(before) && Array.isArray(val) && Array.isArray(val[0])) {
        const rowSqls = val.map((row) => {
          const rowPlaceholders = row.map((cell) => {
            values.push(cell);
            return `$${pgIdx++}`;
          });
          return `(${rowPlaceholders.join(', ')})`;
        });
        out += rowSqls.join(', ');
        continue;
      }

      values.push(val);
      out += `$${pgIdx++}`;
      continue;
    }

    out += ch;
  }

  return { text: out, values };
}

async function query(sql, params = []) {
  let effectiveSql = sql;
  if (/^\s*INSERT\s+INTO\s+direct_messages\b/i.test(effectiveSql) && !/\bRETURNING\b/i.test(effectiveSql)) {
    effectiveSql = `${effectiveSql} RETURNING id`;
  }
  const { text, values } = convertPlaceholders(effectiveSql, params);
  const result = await pgPool.query(text, values);
  const rows = Array.isArray(result.rows) ? result.rows : [];
  rows.affectedRows = result.rowCount || 0;
  if (rows.length > 0 && rows[0] && Object.prototype.hasOwnProperty.call(rows[0], 'id')) {
    rows.insertId = rows[0].id;
  }
  return [rows, result];
}

module.exports = {
  pool: {
    execute: query,
    query,
    end: () => pgPool.end(),
    _pgPool: pgPool
  },
  convertPlaceholders
};
