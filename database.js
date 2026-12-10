const path = require('path');
const fs = require('fs');

const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const USE_POSTGRES = Boolean(DATABASE_URL);

function nowTimestamp() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeRefKey(ref) {
  return String(ref || '').trim().replace(/\s+/g, ' ').toUpperCase();
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// ============================================================================
// POSTGRESQL BACKEND (Persistent Cloud Storage - Render / Neon / Supabase)
// ============================================================================
function createPostgresStore(connectionString) {
  const { Pool } = require('pg');

  let ssl = { rejectUnauthorized: false };
  try {
    const parsed = new URL(connectionString);
    const host = (parsed.hostname || '').toLowerCase();
    const sslMode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
    if (sslMode === 'disable' || host === 'localhost' || host === '127.0.0.1' || !host.includes('.')) {
      ssl = false;
    }
  } catch {
    // Keep default SSL settings
  }

  const pool = new Pool({
    connectionString,
    ssl,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000
  });

  async function bumpDataVersion(client) {
    const version = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await client.query(
      `INSERT INTO app_meta (key, value) VALUES ('data_version', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [version]
    );
    return version;
  }

  async function init() {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cabinets (
        id SERIAL PRIMARY KEY,
        name TEXT UNIQUE NOT NULL
      );

      CREATE TABLE IF NOT EXISTS files (
        id SERIAL PRIMARY KEY,
        reference_no TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        farm_name TEXT DEFAULT '',
        district TEXT DEFAULT '',
        cabinet TEXT NOT NULL DEFAULT 'Cabinet A',
        shelf TEXT DEFAULT 'Shelf 1',
        status TEXT NOT NULL DEFAULT 'in_office',
        given_to TEXT,
        department TEXT DEFAULT '',
        date_given TEXT,
        expected_return_date TEXT,
        given_at_iso TEXT,
        location_comment TEXT,
        created_at TEXT,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS file_history (
        id SERIAL PRIMARY KEY,
        file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        action_type TEXT NOT NULL,
        person_name TEXT,
        cabinet TEXT,
        shelf TEXT,
        comment TEXT,
        timestamp TEXT
      );

      CREATE TABLE IF NOT EXISTS archived_files (
        id SERIAL PRIMARY KEY,
        original_id INTEGER,
        reference_no TEXT,
        name TEXT,
        farm_name TEXT,
        district TEXT,
        cabinet TEXT,
        shelf TEXT,
        status TEXT,
        given_to TEXT,
        department TEXT,
        date_given TEXT,
        expected_return_date TEXT,
        location_comment TEXT,
        history_json TEXT,
        archived_at TEXT,
        reason TEXT
      );

      ALTER TABLE files ADD COLUMN IF NOT EXISTS department TEXT DEFAULT '';
      ALTER TABLE files ADD COLUMN IF NOT EXISTS expected_return_date TEXT;
      ALTER TABLE files ADD COLUMN IF NOT EXISTS given_at_iso TEXT;

      ALTER TABLE archived_files ADD COLUMN IF NOT EXISTS given_to TEXT;
      ALTER TABLE archived_files ADD COLUMN IF NOT EXISTS department TEXT;
      ALTER TABLE archived_files ADD COLUMN IF NOT EXISTS date_given TEXT;
      ALTER TABLE archived_files ADD COLUMN IF NOT EXISTS expected_return_date TEXT;

      CREATE INDEX IF NOT EXISTS idx_files_ref ON files(reference_no);
      CREATE INDEX IF NOT EXISTS idx_files_name ON files(name);
      CREATE INDEX IF NOT EXISTS idx_files_farm ON files(farm_name);
      CREATE INDEX IF NOT EXISTS idx_files_district ON files(district);
      CREATE INDEX IF NOT EXISTS idx_files_status ON files(status);
      CREATE INDEX IF NOT EXISTS idx_files_given_to ON files(given_to);
      CREATE INDEX IF NOT EXISTS idx_history_file_id ON file_history(file_id);
    `);

    const defaultCabinets = ['Cabinet A', 'Cabinet B', 'Cabinet C', 'Cabinet D', 'Cabinet E', 'Cabinet F'];
    for (const cabName of defaultCabinets) {
      await pool.query(
        'INSERT INTO cabinets (name) VALUES ($1) ON CONFLICT (name) DO NOTHING',
        [cabName]
      );
    }

    await pool.query(
      `INSERT INTO app_meta (key, value) VALUES ('data_version', $1) ON CONFLICT (key) DO NOTHING`,
      [`${Date.now()}-init`]
    );

    console.log('Connected to persistent PostgreSQL database.');
  }

  async function getDataVersion() {
    const res = await pool.query("SELECT value FROM app_meta WHERE key = 'data_version'");
    return res.rows[0] ? res.rows[0].value : '';
  }

  async function getStats() {
    const today = todayIsoDate();
    const [countsRes, cabsRes, distsRes, holdersRes, peopleRes, dataVersion] = await Promise.all([
      pool.query(
        `SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'in_office')::int AS in_office,
          COUNT(*) FILTER (WHERE status = 'given_out')::int AS given_out,
          COUNT(*) FILTER (
            WHERE status = 'given_out'
              AND expected_return_date IS NOT NULL
              AND expected_return_date != ''
              AND expected_return_date < $1
          )::int AS overdue
        FROM files`,
        [today]
      ),
      pool.query(`
        SELECT DISTINCT name AS cabinet FROM (
          SELECT name FROM cabinets
          UNION
          SELECT cabinet AS name FROM files WHERE cabinet IS NOT NULL AND cabinet != ''
        ) t ORDER BY name ASC
      `),
      pool.query(
        "SELECT DISTINCT district FROM files WHERE district IS NOT NULL AND district != '' ORDER BY district ASC"
      ),
      pool.query(
        `SELECT given_to AS name, COUNT(*)::int AS count
         FROM files
         WHERE status = 'given_out' AND given_to IS NOT NULL AND TRIM(given_to) != ''
         GROUP BY given_to
         ORDER BY count DESC, given_to ASC`
      ),
      pool.query(
        `SELECT DISTINCT person_name AS name FROM (
          SELECT given_to AS person_name FROM files WHERE given_to IS NOT NULL AND TRIM(given_to) != ''
          UNION
          SELECT person_name FROM file_history
          WHERE action_type IN ('given_out', 'transferred', 'returned')
            AND person_name IS NOT NULL AND TRIM(person_name) != '' AND person_name != 'In Office'
        ) p ORDER BY person_name ASC`
      ),
      getDataVersion()
    ]);

    const row = countsRes.rows[0] || { total: 0, in_office: 0, given_out: 0, overdue: 0 };
    return {
      total: row.total,
      inOffice: row.in_office,
      givenOut: row.given_out,
      overdue: row.overdue,
      cabinets: cabsRes.rows.map(r => r.cabinet),
      districts: distsRes.rows.map(r => r.district),
      holders: holdersRes.rows,
      knownPeople: peopleRes.rows.map(r => r.name),
      dbType: 'postgres',
      persistent: true,
      dataVersion
    };
  }

  async function listFiles({ q, status, cabinet, district, holder, overdue } = {}) {
    let query = 'SELECT * FROM files WHERE 1=1';
    const params = [];

    if (q && q.trim()) {
      params.push(`%${q.trim()}%`);
      const p = `$${params.length}`;
      query += ` AND (
        reference_no ILIKE ${p} OR
        name ILIKE ${p} OR
        farm_name ILIKE ${p} OR
        district ILIKE ${p} OR
        given_to ILIKE ${p} OR
        department ILIKE ${p} OR
        cabinet ILIKE ${p} OR
        location_comment ILIKE ${p}
      )`;
    }

    if (status && status !== 'all') {
      params.push(status);
      query += ` AND status = $${params.length}`;
    }

    if (cabinet && cabinet !== 'all') {
      params.push(cabinet);
      query += ` AND cabinet = $${params.length}`;
    }

    if (district && district !== 'all') {
      params.push(district);
      query += ` AND district = $${params.length}`;
    }

    if (holder && holder !== 'all') {
      params.push(holder);
      query += ` AND status = 'given_out' AND given_to = $${params.length}`;
    }

    if (overdue === 'true' || overdue === true) {
      params.push(todayIsoDate());
      query += ` AND status = 'given_out' AND expected_return_date IS NOT NULL AND expected_return_date != '' AND expected_return_date < $${params.length}`;
    }

    query += ' ORDER BY updated_at DESC NULLS LAST, id DESC';
    const res = await pool.query(query, params);
    return res.rows;
  }

  async function getFileWithHistory(id) {
    const fileRes = await pool.query('SELECT * FROM files WHERE id = $1', [id]);
    const file = fileRes.rows[0];
    if (!file) return null;

    const histRes = await pool.query(
      'SELECT * FROM file_history WHERE file_id = $1 ORDER BY timestamp DESC, id DESC',
      [id]
    );
    return { file, history: histRes.rows };
  }

  async function createFile({ reference_no, name, farm_name, district, cabinet, shelf, location_comment }) {
    const ref = reference_no.trim().replace(/\s+/g, ' ');
    const dupRes = await pool.query(
      'SELECT id FROM files WHERE UPPER(TRIM(reference_no)) = UPPER(TRIM($1))',
      [ref]
    );
    if (dupRes.rows.length > 0) {
      throw createHttpError(400, `Reference Number "${ref}" already exists.`);
    }

    const cab = cabinet && cabinet.trim() ? cabinet.trim() : 'Cabinet A';
    const shf = shelf && shelf.trim() ? shelf.trim() : 'Shelf 1';
    const comment = location_comment && location_comment.trim()
      ? location_comment.trim()
      : `Stored in ${cab}, ${shf}`;
    const now = nowTimestamp();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const insRes = await client.query(
        `INSERT INTO files (reference_no, name, farm_name, district, cabinet, shelf, status, location_comment, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'in_office', $7, $8, $8)
         RETURNING *`,
        [
          ref,
          name.trim(),
          farm_name ? farm_name.trim() : '',
          district ? district.trim().toUpperCase() : '',
          cab,
          shf,
          comment,
          now
        ]
      );
      const file = insRes.rows[0];

      await client.query(
        `INSERT INTO file_history (file_id, action_type, cabinet, shelf, comment, timestamp)
         VALUES ($1, 'created', $2, $3, $4, $5)`,
        [file.id, cab, shf, `File registered into registry. Location: ${cab}, ${shf}`, now]
      );
      await bumpDataVersion(client);
      await client.query('COMMIT');
      return file;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function giveFile(fileId, { given_to, department, date_given, expected_return_date, comment }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const fileRes = await client.query('SELECT * FROM files WHERE id = $1', [fileId]);
      const file = fileRes.rows[0];
      if (!file) {
        await client.query('ROLLBACK');
        throw createHttpError(404, 'File not found');
      }

      const recipient = given_to.trim();
      const dept = department && department.trim() ? department.trim() : '';
      const timeGiven = date_given && date_given.trim() ? date_given.trim() : new Date().toLocaleString();
      const expReturn = expected_return_date && expected_return_date.trim() ? expected_return_date.trim() : null;
      const givenIso = new Date().toISOString();
      const deptSuffix = dept ? ` (${dept})` : '';
      const dueSuffix = expReturn ? ` • Expected return: ${expReturn}` : '';
      const note = comment && comment.trim()
        ? comment.trim()
        : `Given to ${recipient}${deptSuffix} on ${timeGiven}${dueSuffix}`;
      const now = nowTimestamp();

      const updRes = await client.query(
        `UPDATE files SET
          status = 'given_out',
          given_to = $1,
          department = $2,
          date_given = $3,
          expected_return_date = $4,
          given_at_iso = $5,
          location_comment = $6,
          updated_at = $7
         WHERE id = $8
         RETURNING *`,
        [recipient, dept, timeGiven, expReturn, givenIso, note, now, fileId]
      );

      await client.query(
        `INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
         VALUES ($1, 'given_out', $2, $3, $4, $5, $6)`,
        [fileId, recipient, file.cabinet, file.shelf, `${note}${dept && !note.includes(dept) ? ` [${dept}]` : ''}${expReturn && !note.includes(expReturn) ? ` [Due: ${expReturn}]` : ''}`, now]
      );

      await bumpDataVersion(client);
      await client.query('COMMIT');
      return updRes.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function updateCustody(fileId, { given_to, department, date_given, expected_return_date, comment }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const fileRes = await client.query('SELECT * FROM files WHERE id = $1', [fileId]);
      const file = fileRes.rows[0];
      if (!file) {
        await client.query('ROLLBACK');
        throw createHttpError(404, 'File not found');
      }

      const prevHolder = file.given_to || '';
      const recipient = given_to && given_to.trim() ? given_to.trim() : prevHolder;
      if (!recipient) {
        await client.query('ROLLBACK');
        throw createHttpError(400, 'Recipient name is required.');
      }

      const dept = department !== undefined ? String(department || '').trim() : (file.department || '');
      const timeGiven = date_given && date_given.trim() ? date_given.trim() : (file.date_given || new Date().toLocaleString());
      const expReturn = expected_return_date !== undefined
        ? (String(expected_return_date || '').trim() || null)
        : file.expected_return_date;
      const isTransfer = prevHolder && prevHolder.toLowerCase() !== recipient.toLowerCase();
      const givenIso = isTransfer ? new Date().toISOString() : (file.given_at_iso || new Date().toISOString());
      const defaultNote = isTransfer
        ? `Transferred from ${prevHolder} to ${recipient}${dept ? ` (${dept})` : ''}`
        : `Updated custody details for ${recipient}${dept ? ` (${dept})` : ''}`;
      const note = comment && comment.trim() ? comment.trim() : defaultNote;
      const now = nowTimestamp();

      const updRes = await client.query(
        `UPDATE files SET
          status = 'given_out',
          given_to = $1,
          department = $2,
          date_given = $3,
          expected_return_date = $4,
          given_at_iso = $5,
          location_comment = $6,
          updated_at = $7
         WHERE id = $8
         RETURNING *`,
        [recipient, dept, timeGiven, expReturn, givenIso, note, now, fileId]
      );

      await client.query(
        `INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          fileId,
          isTransfer ? 'transferred' : 'custody_updated',
          recipient,
          file.cabinet,
          file.shelf,
          isTransfer ? `Transferred from ${prevHolder} to ${recipient}. ${note}` : note,
          now
        ]
      );

      await bumpDataVersion(client);
      await client.query('COMMIT');
      return updRes.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function returnFile(fileId, { cabinet, shelf, comment }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const fileRes = await client.query('SELECT * FROM files WHERE id = $1', [fileId]);
      const file = fileRes.rows[0];
      if (!file) {
        await client.query('ROLLBACK');
        throw createHttpError(404, 'File not found');
      }

      const targetCab = cabinet && cabinet.trim() ? cabinet.trim() : file.cabinet;
      const targetShelf = shelf && shelf.trim() ? shelf.trim() : (file.shelf || 'Shelf 1');
      const prevHolder = file.given_to || 'Officer';
      const note = comment && comment.trim()
        ? comment.trim()
        : `Returned by ${prevHolder}. Placed in ${targetCab}, ${targetShelf}`;
      const now = nowTimestamp();

      const updRes = await client.query(
        `UPDATE files SET
          status = 'in_office',
          given_to = NULL,
          department = '',
          date_given = NULL,
          expected_return_date = NULL,
          given_at_iso = NULL,
          cabinet = $1,
          shelf = $2,
          location_comment = $3,
          updated_at = $4
         WHERE id = $5
         RETURNING *`,
        [targetCab, targetShelf, note, now, fileId]
      );

      await client.query(
        `INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
         VALUES ($1, 'returned', $2, $3, $4, $5, $6)`,
        [fileId, prevHolder, targetCab, targetShelf, note, now]
      );

      await bumpDataVersion(client);
      await client.query('COMMIT');
      return updRes.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function addComment(fileId, commentText) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const fileRes = await client.query('SELECT * FROM files WHERE id = $1', [fileId]);
      const file = fileRes.rows[0];
      if (!file) {
        await client.query('ROLLBACK');
        throw createHttpError(404, 'File not found');
      }

      const note = commentText.trim();
      const now = nowTimestamp();

      const updRes = await client.query(
        `UPDATE files SET location_comment = $1, updated_at = $2 WHERE id = $3 RETURNING *`,
        [note, now, fileId]
      );

      await client.query(
        `INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
         VALUES ($1, 'comment', $2, $3, $4, $5, $6)`,
        [fileId, file.given_to || 'In Office', file.cabinet, file.shelf, note, now]
      );

      await bumpDataVersion(client);
      await client.query('COMMIT');
      return updRes.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function upsertImportedRows(records) {
    const existingRes = await pool.query(
      'SELECT id, reference_no, name, farm_name, district, cabinet, shelf FROM files'
    );
    const existingMap = new Map();
    for (const row of existingRes.rows) {
      existingMap.set(normalizeRefKey(row.reference_no), row);
    }

    const toInsert = [];
    const toUpdate = [];
    let unchangedCount = 0;

    for (const rec of records) {
      const existing = existingMap.get(rec.refKey);
      if (existing) {
        const hasChanged =
          (existing.name || '') !== rec.name ||
          (existing.farm_name || '') !== rec.farm ||
          (existing.district || '') !== rec.district;
        if (hasChanged) {
          toUpdate.push({ existing, rec });
        } else {
          unchangedCount++;
        }
      } else {
        toInsert.push(rec);
      }
    }

    if (toInsert.length === 0 && toUpdate.length === 0) {
      return { created: 0, updated: 0, unchanged: unchangedCount, total: unchangedCount };
    }

    const now = nowTimestamp();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const CHUNK_SIZE = 200;
      for (let i = 0; i < toInsert.length; i += CHUNK_SIZE) {
        const chunk = toInsert.slice(i, i + CHUNK_SIZE);
        const values = [];
        const placeholders = [];
        chunk.forEach((rec, idx) => {
          const base = idx * 8;
          placeholders.push(
            `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, 'in_office', $${base + 7}, $${base + 8}, $${base + 8})`
          );
          values.push(
            rec.ref,
            rec.name,
            rec.farm,
            rec.district,
            rec.cabinet,
            rec.shelf,
            `Stored in ${rec.cabinet}, ${rec.shelf}`,
            now
          );
        });

        const insRes = await client.query(
          `INSERT INTO files (reference_no, name, farm_name, district, cabinet, shelf, status, location_comment, created_at, updated_at)
           VALUES ${placeholders.join(', ')}
           ON CONFLICT (reference_no) DO NOTHING
           RETURNING id, cabinet, shelf`,
          values
        );

        if (insRes.rows.length > 0) {
          const histValues = [];
          const histPlaceholders = [];
          insRes.rows.forEach((r, idx) => {
            const base = idx * 5;
            histPlaceholders.push(`($${base + 1}, 'created', $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`);
            histValues.push(r.id, r.cabinet, r.shelf, `Imported into ${r.cabinet}, ${r.shelf}`, now);
          });
          await client.query(
            `INSERT INTO file_history (file_id, action_type, cabinet, shelf, comment, timestamp)
             VALUES ${histPlaceholders.join(', ')}`,
            histValues
          );
        }
      }

      // NEVER overwrite custody columns (status, given_to, department, date_given, expected_return_date, cabinet, shelf, location_comment)
      for (const { existing, rec } of toUpdate) {
        await client.query(
          `UPDATE files SET name = $1, farm_name = $2, district = $3, updated_at = $4 WHERE id = $5`,
          [rec.name, rec.farm, rec.district, now, existing.id]
        );
        await client.query(
          `INSERT INTO file_history (file_id, action_type, cabinet, shelf, comment, timestamp)
           VALUES ($1, 'comment', $2, $3, $4, $5)`,
          [
            existing.id,
            existing.cabinet,
            existing.shelf,
            `Updated file details from spreadsheet sync: ${rec.name} / ${rec.farm || 'No Farm'} / ${rec.district || 'N/A'}`,
            now
          ]
        );
      }

      await bumpDataVersion(client);
      await client.query('COMMIT');
      return {
        created: toInsert.length,
        updated: toUpdate.length,
        unchanged: unchangedCount,
        total: toInsert.length + toUpdate.length + unchangedCount
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Protects custody data during Google Sheet sync:
   * 1. Never deletes files currently GIVEN OUT so physical custody is never lost.
   * 2. Skips bulk deletion if a corrupted/partial sheet download drops >50% of records.
   * 3. Archives removed in-office files with full custody & history snapshot.
   */
  async function removeRecordsMissingFromSheet(seenRefs) {
    if (!seenRefs || seenRefs.size === 0) {
      return { removed: 0, keptGivenOut: 0, skipped: true, warning: 'Spreadsheet returned 0 reference numbers; deletion skipped.' };
    }

    const allRes = await pool.query('SELECT * FROM files');
    const all = allRes.rows;
    const missing = all.filter(f => !seenRefs.has(normalizeRefKey(f.reference_no)));
    if (missing.length === 0) return { removed: 0, keptGivenOut: 0, skipped: false };

    if (all.length > 20 && seenRefs.size < all.length * 0.5) {
      return {
        removed: 0,
        keptGivenOut: 0,
        skipped: true,
        warning: `Safety guard: Sheet returned only ${seenRefs.size} rows vs ${all.length} in database; deletions skipped to protect data.`
      };
    }

    const toArchiveAndDelete = [];
    let keptGivenOut = 0;
    for (const f of missing) {
      if (f.status === 'given_out') {
        keptGivenOut++;
      } else {
        toArchiveAndDelete.push(f);
      }
    }

    if (toArchiveAndDelete.length === 0) {
      return { removed: 0, keptGivenOut, skipped: false };
    }

    const now = nowTimestamp();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const f of toArchiveAndDelete) {
        const histRes = await client.query('SELECT * FROM file_history WHERE file_id = $1 ORDER BY id', [f.id]);
        await client.query(
          `INSERT INTO archived_files (
             original_id, reference_no, name, farm_name, district, cabinet, shelf,
             status, given_to, department, date_given, expected_return_date,
             location_comment, history_json, archived_at, reason
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'Deleted from Google Sheet')`,
          [
            f.id, f.reference_no, f.name, f.farm_name, f.district, f.cabinet, f.shelf,
            f.status, f.given_to, f.department, f.date_given, f.expected_return_date,
            f.location_comment, JSON.stringify(histRes.rows), now
          ]
        );
        await client.query('DELETE FROM files WHERE id = $1', [f.id]);
      }
      await bumpDataVersion(client);
      await client.query('COMMIT');
      return { removed: toArchiveAndDelete.length, keptGivenOut, skipped: false };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function getAllFilesForExport(statusFilter) {
    if (statusFilter && statusFilter !== 'all') {
      const res = await pool.query('SELECT * FROM files WHERE status = $1 ORDER BY updated_at DESC, id ASC', [statusFilter]);
      return res.rows;
    }
    const res = await pool.query('SELECT * FROM files ORDER BY id ASC');
    return res.rows;
  }

  async function getFullBackup() {
    const [filesRes, histRes, archRes] = await Promise.all([
      pool.query('SELECT * FROM files ORDER BY id ASC'),
      pool.query('SELECT * FROM file_history ORDER BY id ASC'),
      pool.query('SELECT * FROM archived_files ORDER BY id ASC')
    ]);
    const givenOutFiles = filesRes.rows.filter(f => f.status === 'given_out');
    return {
      version: 2,
      exportedAt: new Date().toISOString(),
      dbType: 'postgres',
      summary: {
        totalFiles: filesRes.rows.length,
        givenOutFiles: givenOutFiles.length,
        historyEntries: histRes.rows.length
      },
      files: filesRes.rows,
      history: histRes.rows,
      archived: archRes.rows
    };
  }

  async function restoreBackup(backupData) {
    if (!backupData || !Array.isArray(backupData.files)) {
      throw createHttpError(400, 'Invalid backup file: missing files array.');
    }

    const oldIdToRef = new Map();
    for (const f of backupData.files) {
      if (f && f.id != null && f.reference_no) {
        oldIdToRef.set(String(f.id), normalizeRefKey(f.reference_no));
      }
    }

    const client = await pool.connect();
    let restoredGivenOut = 0;
    let restoredUpdated = 0;
    let restoredInserted = 0;
    let restoredHistory = 0;

    try {
      await client.query('BEGIN');
      const existingRes = await client.query('SELECT id, reference_no FROM files');
      const refToId = new Map();
      for (const row of existingRes.rows) {
        refToId.set(normalizeRefKey(row.reference_no), row.id);
      }

      const now = nowTimestamp();
      for (const f of backupData.files) {
        if (!f || !f.reference_no) continue;
        const ref = String(f.reference_no).trim().replace(/\s+/g, ' ');
        const refKey = normalizeRefKey(ref);
        const isGivenOut = f.status === 'given_out';
        const hasCustomNote = f.location_comment && !String(f.location_comment).startsWith('Stored in ');
        const hasNonDefaultCab = (f.cabinet && f.cabinet !== 'Cabinet A') || (f.shelf && f.shelf !== 'Shelf 1');
        const existingId = refToId.get(refKey);

        if (existingId) {
          if (isGivenOut || hasCustomNote || hasNonDefaultCab) {
            await client.query(
              `UPDATE files SET
                cabinet = $1,
                shelf = $2,
                status = $3,
                given_to = $4,
                department = $5,
                date_given = $6,
                expected_return_date = $7,
                given_at_iso = $8,
                location_comment = $9,
                updated_at = $10
               WHERE id = $11`,
              [
                f.cabinet || 'Cabinet A',
                f.shelf || 'Shelf 1',
                isGivenOut ? 'given_out' : 'in_office',
                isGivenOut ? (f.given_to || null) : null,
                isGivenOut ? (f.department || '') : '',
                isGivenOut ? (f.date_given || null) : null,
                isGivenOut ? (f.expected_return_date || null) : null,
                isGivenOut ? (f.given_at_iso || now) : null,
                f.location_comment || `Stored in ${f.cabinet || 'Cabinet A'}, ${f.shelf || 'Shelf 1'}`,
                f.updated_at || now,
                existingId
              ]
            );
            restoredUpdated++;
            if (isGivenOut) restoredGivenOut++;
          }
        } else {
          const ins = await client.query(
            `INSERT INTO files (
               reference_no, name, farm_name, district, cabinet, shelf, status,
               given_to, department, date_given, expected_return_date, given_at_iso,
               location_comment, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
             RETURNING id`,
            [
              ref,
              f.name || 'Unknown Name',
              f.farm_name || '',
              f.district || '',
              f.cabinet || 'Cabinet A',
              f.shelf || 'Shelf 1',
              isGivenOut ? 'given_out' : 'in_office',
              isGivenOut ? (f.given_to || null) : null,
              isGivenOut ? (f.department || '') : '',
              isGivenOut ? (f.date_given || null) : null,
              isGivenOut ? (f.expected_return_date || null) : null,
              isGivenOut ? (f.given_at_iso || now) : null,
              f.location_comment || `Stored in ${f.cabinet || 'Cabinet A'}, ${f.shelf || 'Shelf 1'}`,
              f.created_at || now,
              f.updated_at || now
            ]
          );
          refToId.set(refKey, ins.rows[0].id);
          restoredInserted++;
          if (isGivenOut) restoredGivenOut++;
        }
      }

      // Restore movement history entries (deduplicated)
      if (Array.isArray(backupData.history)) {
        const existingHistRes = await client.query('SELECT file_id, action_type, timestamp, comment FROM file_history');
        const histKeys = new Set(
          existingHistRes.rows.map(h => `${h.file_id}|${h.action_type}|${h.timestamp || ''}|${h.comment || ''}`)
        );

        for (const h of backupData.history) {
          if (!h) continue;
          const refKey = h.reference_no ? normalizeRefKey(h.reference_no) : oldIdToRef.get(String(h.file_id));
          if (!refKey) continue;
          const targetId = refToId.get(refKey);
          if (!targetId) continue;

          const sig = `${targetId}|${h.action_type}|${h.timestamp || ''}|${h.comment || ''}`;
          if (histKeys.has(sig)) continue;
          histKeys.add(sig);

          await client.query(
            `INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [targetId, h.action_type || 'comment', h.person_name || null, h.cabinet || null, h.shelf || null, h.comment || '', h.timestamp || now]
          );
          restoredHistory++;
        }
      }

      await bumpDataVersion(client);
      await client.query('COMMIT');
      return { restoredGivenOut, restoredUpdated, restoredInserted, restoredHistory };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    dbType: 'postgres',
    persistent: true,
    init,
    getDataVersion,
    getStats,
    listFiles,
    getFileWithHistory,
    createFile,
    giveFile,
    updateCustody,
    returnFile,
    addComment,
    upsertImportedRows,
    removeRecordsMissingFromSheet,
    getAllFilesForExport,
    getFullBackup,
    restoreBackup
  };
}

// ============================================================================
// SQLITE BACKEND (Local Desktop / Portable Fallback)
// ============================================================================
function createSqliteStore() {
  const Database = require('better-sqlite3');

  const dbDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const dbPath = process.env.DB_PATH || path.join(dbDir, 'registry.db');
  const seedDbPath = path.join(__dirname, 'data', 'registry.db');
  if (!fs.existsSync(dbPath) && fs.existsSync(seedDbPath) && path.resolve(dbPath) !== path.resolve(seedDbPath)) {
    try {
      fs.copyFileSync(seedDbPath, dbPath);
      console.log(`Initialized database from seed at ${dbPath}`);
    } catch (err) {
      console.warn(`Could not copy initial seed database: ${err.message}`);
    }
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  function ensureColumn(table, column, definition) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!cols.includes(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  function bumpDataVersion() {
    const version = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    db.prepare(
      `INSERT INTO app_meta (key, value) VALUES ('data_version', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(version);
    return version;
  }

  async function init() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cabinets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL
      );

      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        reference_no TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        farm_name TEXT,
        district TEXT,
        cabinet TEXT NOT NULL DEFAULT 'Cabinet A',
        shelf TEXT DEFAULT 'Shelf 1',
        status TEXT NOT NULL DEFAULT 'in_office',
        given_to TEXT,
        department TEXT DEFAULT '',
        date_given TEXT,
        expected_return_date TEXT,
        given_at_iso TEXT,
        location_comment TEXT,
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        updated_at TEXT DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS file_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        action_type TEXT NOT NULL,
        person_name TEXT,
        cabinet TEXT,
        shelf TEXT,
        comment TEXT,
        timestamp TEXT DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS archived_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        original_id INTEGER,
        reference_no TEXT,
        name TEXT,
        farm_name TEXT,
        district TEXT,
        cabinet TEXT,
        shelf TEXT,
        status TEXT,
        given_to TEXT,
        department TEXT,
        date_given TEXT,
        expected_return_date TEXT,
        location_comment TEXT,
        history_json TEXT,
        archived_at TEXT DEFAULT (datetime('now', 'localtime')),
        reason TEXT
      );
    `);

    ensureColumn('files', 'department', "TEXT DEFAULT ''");
    ensureColumn('files', 'expected_return_date', 'TEXT');
    ensureColumn('files', 'given_at_iso', 'TEXT');

    ensureColumn('archived_files', 'given_to', 'TEXT');
    ensureColumn('archived_files', 'department', 'TEXT');
    ensureColumn('archived_files', 'date_given', 'TEXT');
    ensureColumn('archived_files', 'expected_return_date', 'TEXT');

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_files_ref ON files(reference_no);
      CREATE INDEX IF NOT EXISTS idx_files_name ON files(name);
      CREATE INDEX IF NOT EXISTS idx_files_farm ON files(farm_name);
      CREATE INDEX IF NOT EXISTS idx_files_district ON files(district);
      CREATE INDEX IF NOT EXISTS idx_files_status ON files(status);
      CREATE INDEX IF NOT EXISTS idx_files_given_to ON files(given_to);
    `);

    const defaultCabinets = ['Cabinet A', 'Cabinet B', 'Cabinet C', 'Cabinet D', 'Cabinet E', 'Cabinet F'];
    const insertCab = db.prepare('INSERT OR IGNORE INTO cabinets (name) VALUES (?)');
    defaultCabinets.forEach(c => insertCab.run(c));

    db.prepare(
      `INSERT OR IGNORE INTO app_meta (key, value) VALUES ('data_version', ?)`
    ).run(`${Date.now()}-init`);

    console.log(`Connected to local SQLite database at ${dbPath}`);
  }

  async function getDataVersion() {
    const row = db.prepare("SELECT value FROM app_meta WHERE key = 'data_version'").get();
    return row ? row.value : '';
  }

  async function getStats() {
    const today = todayIsoDate();
    const total = db.prepare('SELECT COUNT(*) as count FROM files').get().count;
    const inOffice = db.prepare("SELECT COUNT(*) as count FROM files WHERE status = 'in_office'").get().count;
    const givenOut = db.prepare("SELECT COUNT(*) as count FROM files WHERE status = 'given_out'").get().count;
    const overdue = db.prepare(
      `SELECT COUNT(*) as count FROM files
       WHERE status = 'given_out'
         AND expected_return_date IS NOT NULL
         AND expected_return_date != ''
         AND expected_return_date < ?`
    ).get(today).count;

    const cabinets = db.prepare(`
      SELECT DISTINCT name AS cabinet FROM (
        SELECT name FROM cabinets
        UNION
        SELECT cabinet AS name FROM files WHERE cabinet IS NOT NULL AND cabinet != ''
      ) ORDER BY name ASC
    `).all().map(c => c.cabinet);

    const districts = db.prepare(
      "SELECT DISTINCT district FROM files WHERE district IS NOT NULL AND district != '' ORDER BY district ASC"
    ).all().map(d => d.district);

    const holders = db.prepare(
      `SELECT given_to AS name, COUNT(*) AS count
       FROM files
       WHERE status = 'given_out' AND given_to IS NOT NULL AND TRIM(given_to) != ''
       GROUP BY given_to
       ORDER BY count DESC, given_to ASC`
    ).all();

    const knownPeople = db.prepare(
      `SELECT DISTINCT person_name AS name FROM (
        SELECT given_to AS person_name FROM files WHERE given_to IS NOT NULL AND TRIM(given_to) != ''
        UNION
        SELECT person_name FROM file_history
        WHERE action_type IN ('given_out', 'transferred', 'returned')
          AND person_name IS NOT NULL AND TRIM(person_name) != '' AND person_name != 'In Office'
      ) ORDER BY person_name ASC`
    ).all().map(r => r.name);

    const dataVersion = await getDataVersion();

    return {
      total,
      inOffice,
      givenOut,
      overdue,
      cabinets,
      districts,
      holders,
      knownPeople,
      dbType: 'sqlite',
      persistent: !process.env.RENDER,
      dataVersion
    };
  }

  async function listFiles({ q, status, cabinet, district, holder, overdue } = {}) {
    let query = 'SELECT * FROM files WHERE 1=1';
    const params = [];

    if (q && q.trim()) {
      const term = `%${q.trim()}%`;
      query += ` AND (
        reference_no LIKE ? OR
        name LIKE ? OR
        farm_name LIKE ? OR
        district LIKE ? OR
        given_to LIKE ? OR
        department LIKE ? OR
        cabinet LIKE ? OR
        location_comment LIKE ?
      )`;
      params.push(term, term, term, term, term, term, term, term);
    }

    if (status && status !== 'all') {
      query += ' AND status = ?';
      params.push(status);
    }

    if (cabinet && cabinet !== 'all') {
      query += ' AND cabinet = ?';
      params.push(cabinet);
    }

    if (district && district !== 'all') {
      query += ' AND district = ?';
      params.push(district);
    }

    if (holder && holder !== 'all') {
      query += " AND status = 'given_out' AND given_to = ?";
      params.push(holder);
    }

    if (overdue === 'true' || overdue === true) {
      query += " AND status = 'given_out' AND expected_return_date IS NOT NULL AND expected_return_date != '' AND expected_return_date < ?";
      params.push(todayIsoDate());
    }

    query += ' ORDER BY updated_at DESC, id DESC';
    return db.prepare(query).all(...params);
  }

  async function getFileWithHistory(id) {
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(id);
    if (!file) return null;
    const history = db.prepare(
      'SELECT * FROM file_history WHERE file_id = ? ORDER BY timestamp DESC, id DESC'
    ).all(id);
    return { file, history };
  }

  async function createFile({ reference_no, name, farm_name, district, cabinet, shelf, location_comment }) {
    const ref = reference_no.trim().replace(/\s+/g, ' ');
    const existing = db.prepare('SELECT id FROM files WHERE UPPER(TRIM(reference_no)) = UPPER(TRIM(?))').get(ref);
    if (existing) {
      throw createHttpError(400, `Reference Number "${ref}" already exists.`);
    }

    const cab = cabinet && cabinet.trim() ? cabinet.trim() : 'Cabinet A';
    const shf = shelf && shelf.trim() ? shelf.trim() : 'Shelf 1';
    const comment = location_comment && location_comment.trim()
      ? location_comment.trim()
      : `Stored in ${cab}, ${shf}`;
    const now = nowTimestamp();

    const tx = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO files (reference_no, name, farm_name, district, cabinet, shelf, status, location_comment, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'in_office', ?, ?, ?)
      `).run(
        ref,
        name.trim(),
        farm_name ? farm_name.trim() : '',
        district ? district.trim().toUpperCase() : '',
        cab,
        shf,
        comment,
        now,
        now
      );
      const fileId = result.lastInsertRowid;
      db.prepare(`
        INSERT INTO file_history (file_id, action_type, cabinet, shelf, comment, timestamp)
        VALUES (?, 'created', ?, ?, ?, ?)
      `).run(fileId, cab, shf, `File registered into registry. Location: ${cab}, ${shf}`, now);
      bumpDataVersion();
      return fileId;
    });

    const fileId = tx();
    return db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
  }

  async function giveFile(fileId, { given_to, department, date_given, expected_return_date, comment }) {
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!file) throw createHttpError(404, 'File not found');

    const recipient = given_to.trim();
    const dept = department && department.trim() ? department.trim() : '';
    const timeGiven = date_given && date_given.trim() ? date_given.trim() : new Date().toLocaleString();
    const expReturn = expected_return_date && expected_return_date.trim() ? expected_return_date.trim() : null;
    const givenIso = new Date().toISOString();
    const deptSuffix = dept ? ` (${dept})` : '';
    const dueSuffix = expReturn ? ` • Expected return: ${expReturn}` : '';
    const note = comment && comment.trim()
      ? comment.trim()
      : `Given to ${recipient}${deptSuffix} on ${timeGiven}${dueSuffix}`;
    const now = nowTimestamp();

    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE files SET
          status = 'given_out',
          given_to = ?,
          department = ?,
          date_given = ?,
          expected_return_date = ?,
          given_at_iso = ?,
          location_comment = ?,
          updated_at = ?
        WHERE id = ?
      `).run(recipient, dept, timeGiven, expReturn, givenIso, note, now, fileId);

      db.prepare(`
        INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
        VALUES (?, 'given_out', ?, ?, ?, ?, ?)
      `).run(
        fileId,
        recipient,
        file.cabinet,
        file.shelf,
        `${note}${dept && !note.includes(dept) ? ` [${dept}]` : ''}${expReturn && !note.includes(expReturn) ? ` [Due: ${expReturn}]` : ''}`,
        now
      );

      bumpDataVersion();
    });

    tx();
    return db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
  }

  async function updateCustody(fileId, { given_to, department, date_given, expected_return_date, comment }) {
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!file) throw createHttpError(404, 'File not found');

    const prevHolder = file.given_to || '';
    const recipient = given_to && given_to.trim() ? given_to.trim() : prevHolder;
    if (!recipient) throw createHttpError(400, 'Recipient name is required.');

    const dept = department !== undefined ? String(department || '').trim() : (file.department || '');
    const timeGiven = date_given && date_given.trim() ? date_given.trim() : (file.date_given || new Date().toLocaleString());
    const expReturn = expected_return_date !== undefined
      ? (String(expected_return_date || '').trim() || null)
      : file.expected_return_date;
    const isTransfer = prevHolder && prevHolder.toLowerCase() !== recipient.toLowerCase();
    const givenIso = isTransfer ? new Date().toISOString() : (file.given_at_iso || new Date().toISOString());
    const defaultNote = isTransfer
      ? `Transferred from ${prevHolder} to ${recipient}${dept ? ` (${dept})` : ''}`
      : `Updated custody details for ${recipient}${dept ? ` (${dept})` : ''}`;
    const note = comment && comment.trim() ? comment.trim() : defaultNote;
    const now = nowTimestamp();

    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE files SET
          status = 'given_out',
          given_to = ?,
          department = ?,
          date_given = ?,
          expected_return_date = ?,
          given_at_iso = ?,
          location_comment = ?,
          updated_at = ?
        WHERE id = ?
      `).run(recipient, dept, timeGiven, expReturn, givenIso, note, now, fileId);

      db.prepare(`
        INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        fileId,
        isTransfer ? 'transferred' : 'custody_updated',
        recipient,
        file.cabinet,
        file.shelf,
        isTransfer ? `Transferred from ${prevHolder} to ${recipient}. ${note}` : note,
        now
      );

      bumpDataVersion();
    });

    tx();
    return db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
  }

  async function returnFile(fileId, { cabinet, shelf, comment }) {
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!file) throw createHttpError(404, 'File not found');

    const targetCab = cabinet && cabinet.trim() ? cabinet.trim() : file.cabinet;
    const targetShelf = shelf && shelf.trim() ? shelf.trim() : (file.shelf || 'Shelf 1');
    const prevHolder = file.given_to || 'Officer';
    const note = comment && comment.trim()
      ? comment.trim()
      : `Returned by ${prevHolder}. Placed in ${targetCab}, ${targetShelf}`;
    const now = nowTimestamp();

    const tx = db.transaction(() => {
      db.prepare(`
        UPDATE files SET
          status = 'in_office',
          given_to = NULL,
          department = '',
          date_given = NULL,
          expected_return_date = NULL,
          given_at_iso = NULL,
          cabinet = ?,
          shelf = ?,
          location_comment = ?,
          updated_at = ?
        WHERE id = ?
      `).run(targetCab, targetShelf, note, now, fileId);

      db.prepare(`
        INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
        VALUES (?, 'returned', ?, ?, ?, ?, ?)
      `).run(fileId, prevHolder, targetCab, targetShelf, note, now);

      bumpDataVersion();
    });

    tx();
    return db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
  }

  async function addComment(fileId, commentText) {
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
    if (!file) throw createHttpError(404, 'File not found');

    const note = commentText.trim();
    const now = nowTimestamp();

    const tx = db.transaction(() => {
      db.prepare('UPDATE files SET location_comment = ?, updated_at = ? WHERE id = ?').run(note, now, fileId);
      db.prepare(`
        INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
        VALUES (?, 'comment', ?, ?, ?, ?, ?)
      `).run(fileId, file.given_to || 'In Office', file.cabinet, file.shelf, note, now);
      bumpDataVersion();
    });

    tx();
    return db.prepare('SELECT * FROM files WHERE id = ?').get(fileId);
  }

  async function upsertImportedRows(records) {
    const existingRows = db.prepare('SELECT id, reference_no, name, farm_name, district, cabinet, shelf FROM files').all();
    const existingMap = new Map();
    for (const row of existingRows) {
      existingMap.set(normalizeRefKey(row.reference_no), row);
    }

    const insertStmt = db.prepare(`
      INSERT INTO files (reference_no, name, farm_name, district, cabinet, shelf, status, location_comment, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'in_office', ?, ?, ?)
    `);
    const updateStmt = db.prepare(`
      UPDATE files SET name = ?, farm_name = ?, district = ?, updated_at = ? WHERE id = ?
    `);
    const insertHist = db.prepare(`
      INSERT INTO file_history (file_id, action_type, cabinet, shelf, comment, timestamp)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    let createdCount = 0;
    let updatedCount = 0;
    let unchangedCount = 0;
    const now = nowTimestamp();

    const tx = db.transaction(() => {
      for (const rec of records) {
        const existing = existingMap.get(rec.refKey);
        if (existing) {
          const hasChanged =
            (existing.name || '') !== rec.name ||
            (existing.farm_name || '') !== rec.farm ||
            (existing.district || '') !== rec.district;
          if (hasChanged) {
            updateStmt.run(rec.name, rec.farm, rec.district, now, existing.id);
            insertHist.run(
              existing.id,
              'comment',
              existing.cabinet,
              existing.shelf,
              `Updated file details from spreadsheet sync: ${rec.name} / ${rec.farm || 'No Farm'} / ${rec.district || 'N/A'}`,
              now
            );
            updatedCount++;
          } else {
            unchangedCount++;
          }
        } else {
          const comment = `Stored in ${rec.cabinet}, ${rec.shelf}`;
          const res = insertStmt.run(rec.ref, rec.name, rec.farm, rec.district, rec.cabinet, rec.shelf, comment, now, now);
          insertHist.run(res.lastInsertRowid, 'created', rec.cabinet, rec.shelf, `Imported into ${rec.cabinet}, ${rec.shelf}`, now);
          createdCount++;
        }
      }
      if (createdCount > 0 || updatedCount > 0) {
        bumpDataVersion();
      }
    });

    tx();
    return {
      created: createdCount,
      updated: updatedCount,
      unchanged: unchangedCount,
      total: createdCount + updatedCount + unchangedCount
    };
  }

  async function removeRecordsMissingFromSheet(seenRefs) {
    if (!seenRefs || seenRefs.size === 0) {
      return { removed: 0, keptGivenOut: 0, skipped: true, warning: 'Spreadsheet returned 0 reference numbers; deletion skipped.' };
    }

    const all = db.prepare('SELECT * FROM files').all();
    const missing = all.filter(f => !seenRefs.has(normalizeRefKey(f.reference_no)));
    if (missing.length === 0) return { removed: 0, keptGivenOut: 0, skipped: false };

    if (all.length > 20 && seenRefs.size < all.length * 0.5) {
      return {
        removed: 0,
        keptGivenOut: 0,
        skipped: true,
        warning: `Safety guard: Sheet returned only ${seenRefs.size} rows vs ${all.length} in database; deletions skipped to protect data.`
      };
    }

    const toArchiveAndDelete = [];
    let keptGivenOut = 0;
    for (const f of missing) {
      if (f.status === 'given_out') {
        keptGivenOut++;
      } else {
        toArchiveAndDelete.push(f);
      }
    }

    if (toArchiveAndDelete.length === 0) {
      return { removed: 0, keptGivenOut, skipped: false };
    }

    const getHist = db.prepare('SELECT * FROM file_history WHERE file_id = ? ORDER BY id');
    const archive = db.prepare(`
      INSERT INTO archived_files (
        original_id, reference_no, name, farm_name, district, cabinet, shelf,
        status, given_to, department, date_given, expected_return_date,
        location_comment, history_json, archived_at, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Deleted from Google Sheet')
    `);
    const del = db.prepare('DELETE FROM files WHERE id = ?');
    const now = nowTimestamp();

    db.transaction(() => {
      for (const f of toArchiveAndDelete) {
        archive.run(
          f.id, f.reference_no, f.name, f.farm_name, f.district, f.cabinet, f.shelf,
          f.status, f.given_to, f.department, f.date_given, f.expected_return_date,
          f.location_comment, JSON.stringify(getHist.all(f.id)), now
        );
        del.run(f.id);
      }
      bumpDataVersion();
    })();

    return { removed: toArchiveAndDelete.length, keptGivenOut, skipped: false };
  }

  async function getAllFilesForExport(statusFilter) {
    if (statusFilter && statusFilter !== 'all') {
      return db.prepare('SELECT * FROM files WHERE status = ? ORDER BY updated_at DESC, id ASC').all(statusFilter);
    }
    return db.prepare('SELECT * FROM files ORDER BY id ASC').all();
  }

  async function getFullBackup() {
    const files = db.prepare('SELECT * FROM files ORDER BY id ASC').all();
    const history = db.prepare('SELECT * FROM file_history ORDER BY id ASC').all();
    const archived = db.prepare('SELECT * FROM archived_files ORDER BY id ASC').all();
    return {
      version: 2,
      exportedAt: new Date().toISOString(),
      dbType: 'sqlite',
      summary: {
        totalFiles: files.length,
        givenOutFiles: files.filter(f => f.status === 'given_out').length,
        historyEntries: history.length
      },
      files,
      history,
      archived
    };
  }

  async function restoreBackup(backupData) {
    if (!backupData || !Array.isArray(backupData.files)) {
      throw createHttpError(400, 'Invalid backup file: missing files array.');
    }

    const oldIdToRef = new Map();
    for (const f of backupData.files) {
      if (f && f.id != null && f.reference_no) {
        oldIdToRef.set(String(f.id), normalizeRefKey(f.reference_no));
      }
    }

    const existingRows = db.prepare('SELECT id, reference_no FROM files').all();
    const refToId = new Map();
    for (const row of existingRows) {
      refToId.set(normalizeRefKey(row.reference_no), row.id);
    }

    const updStmt = db.prepare(`
      UPDATE files SET
        cabinet = ?, shelf = ?, status = ?, given_to = ?, department = ?,
        date_given = ?, expected_return_date = ?, given_at_iso = ?,
        location_comment = ?, updated_at = ?
      WHERE id = ?
    `);
    const insStmt = db.prepare(`
      INSERT INTO files (
        reference_no, name, farm_name, district, cabinet, shelf, status,
        given_to, department, date_given, expected_return_date, given_at_iso,
        location_comment, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insHist = db.prepare(`
      INSERT INTO file_history (file_id, action_type, person_name, cabinet, shelf, comment, timestamp)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const now = nowTimestamp();
    let restoredGivenOut = 0;
    let restoredUpdated = 0;
    let restoredInserted = 0;
    let restoredHistory = 0;

    db.transaction(() => {
      for (const f of backupData.files) {
        if (!f || !f.reference_no) continue;
        const ref = String(f.reference_no).trim().replace(/\s+/g, ' ');
        const refKey = normalizeRefKey(ref);
        const isGivenOut = f.status === 'given_out';
        const hasCustomNote = f.location_comment && !String(f.location_comment).startsWith('Stored in ');
        const hasNonDefaultCab = (f.cabinet && f.cabinet !== 'Cabinet A') || (f.shelf && f.shelf !== 'Shelf 1');
        const existingId = refToId.get(refKey);

        if (existingId) {
          if (isGivenOut || hasCustomNote || hasNonDefaultCab) {
            updStmt.run(
              f.cabinet || 'Cabinet A',
              f.shelf || 'Shelf 1',
              isGivenOut ? 'given_out' : 'in_office',
              isGivenOut ? (f.given_to || null) : null,
              isGivenOut ? (f.department || '') : '',
              isGivenOut ? (f.date_given || null) : null,
              isGivenOut ? (f.expected_return_date || null) : null,
              isGivenOut ? (f.given_at_iso || now) : null,
              f.location_comment || `Stored in ${f.cabinet || 'Cabinet A'}, ${f.shelf || 'Shelf 1'}`,
              f.updated_at || now,
              existingId
            );
            restoredUpdated++;
            if (isGivenOut) restoredGivenOut++;
          }
        } else {
          const res = insStmt.run(
            ref,
            f.name || 'Unknown Name',
            f.farm_name || '',
            f.district || '',
            f.cabinet || 'Cabinet A',
            f.shelf || 'Shelf 1',
            isGivenOut ? 'given_out' : 'in_office',
            isGivenOut ? (f.given_to || null) : null,
            isGivenOut ? (f.department || '') : '',
            isGivenOut ? (f.date_given || null) : null,
            isGivenOut ? (f.expected_return_date || null) : null,
            isGivenOut ? (f.given_at_iso || now) : null,
            f.location_comment || `Stored in ${f.cabinet || 'Cabinet A'}, ${f.shelf || 'Shelf 1'}`,
            f.created_at || now,
            f.updated_at || now
          );
          refToId.set(refKey, res.lastInsertRowid);
          restoredInserted++;
          if (isGivenOut) restoredGivenOut++;
        }
      }

      if (Array.isArray(backupData.history)) {
        const existingHist = db.prepare('SELECT file_id, action_type, timestamp, comment FROM file_history').all();
        const histKeys = new Set(
          existingHist.map(h => `${h.file_id}|${h.action_type}|${h.timestamp || ''}|${h.comment || ''}`)
        );

        for (const h of backupData.history) {
          if (!h) continue;
          const refKey = h.reference_no ? normalizeRefKey(h.reference_no) : oldIdToRef.get(String(h.file_id));
          if (!refKey) continue;
          const targetId = refToId.get(refKey);
          if (!targetId) continue;

          const sig = `${targetId}|${h.action_type}|${h.timestamp || ''}|${h.comment || ''}`;
          if (histKeys.has(sig)) continue;
          histKeys.add(sig);

          insHist.run(
            targetId,
            h.action_type || 'comment',
            h.person_name || null,
            h.cabinet || null,
            h.shelf || null,
            h.comment || '',
            h.timestamp || now
          );
          restoredHistory++;
        }
      }

      bumpDataVersion();
    })();

    return { restoredGivenOut, restoredUpdated, restoredInserted, restoredHistory };
  }

  return {
    dbType: 'sqlite',
    persistent: !process.env.RENDER,
    init,
    getDataVersion,
    getStats,
    listFiles,
    getFileWithHistory,
    createFile,
    giveFile,
    updateCustody,
    returnFile,
    addComment,
    upsertImportedRows,
    removeRecordsMissingFromSheet,
    getAllFilesForExport,
    getFullBackup,
    restoreBackup
  };
}

const store = USE_POSTGRES ? createPostgresStore(DATABASE_URL) : createSqliteStore();
module.exports = store;
