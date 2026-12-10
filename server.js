const express = require('express');
const path = require('path');
const multer = require('multer');
const xlsx = require('xlsx');
const db = require('./database');

const upload = multer({ storage: multer.memoryStorage() });
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '25mb' }));

// Enable CORS and disable caching on all API routes so every computer always sees live shared state
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  maxAge: 0
}));

// ----------------------------------------------------
// SHARED SYNC & STATE TRACKER
// ----------------------------------------------------
const DEFAULT_SHEET_URL = process.env.GOOGLE_SHEET_URL ||
  'https://docs.google.com/spreadsheets/d/13QbRWQVWniHiy5vFuBtxxCPdoRTxmgz9p_GgIgE4qT4/edit?gid=1844098827#gid=1844098827';
const SYNC_INTERVAL_SECONDS = Math.max(10, Number(process.env.SYNC_INTERVAL_SECONDS) || 30);

const syncState = {
  enabled: true,
  intervalSeconds: SYNC_INTERVAL_SECONDS,
  sheetUrl: DEFAULT_SHEET_URL,
  running: false,
  dbType: db.dbType,
  persistent: db.persistent,
  lastSyncAt: null,       // ISO time of last successful sheet sync
  lastChangeAt: null,     // ISO time of last change (sheet sync OR custody update)
  lastChangeSource: null, // 'sheet' | 'custody'
  lastResult: null,
  lastError: null
};

function markCustodyChanged() {
  syncState.lastChangeAt = new Date().toISOString();
  syncState.lastChangeSource = 'custody';
}

// ----------------------------------------------------
// 0. HEALTH CHECK & BACKUP
// ----------------------------------------------------
app.get('/api/health', async (req, res) => {
  try {
    const stats = await db.getStats();
    res.json({
      status: 'ok',
      dbType: stats.dbType,
      persistent: stats.persistent,
      totalFiles: stats.total,
      givenOut: stats.givenOut,
      dataVersion: stats.dataVersion
    });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

app.get('/api/backup', async (req, res) => {
  try {
    const backup = await db.getFullBackup();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=registry_backup_${new Date().toISOString().slice(0, 10)}.json`
    );
    res.send(JSON.stringify(backup, null, 2));
  } catch (err) {
    console.error('Backup error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/backup/restore', upload.single('backup'), async (req, res) => {
  try {
    let payload = null;
    if (req.file) {
      payload = JSON.parse(req.file.buffer.toString('utf8'));
    } else if (req.body && Array.isArray(req.body.files)) {
      payload = req.body;
    } else {
      return res.status(400).json({ success: false, error: 'Please select a valid .json backup file.' });
    }

    const result = await db.restoreBackup(payload);
    markCustodyChanged();

    res.json({
      success: true,
      message: `Backup restored: ${result.restoredGivenOut} given-out file(s), ${result.restoredUpdated} updated, ${result.restoredInserted} added, ${result.restoredHistory} history record(s).`,
      result
    });
  } catch (err) {
    console.error('Restore error:', err);
    res.status(err.status || 400).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 1. DASHBOARD STATS
// ----------------------------------------------------
app.get('/api/stats', async (req, res) => {
  try {
    const stats = await db.getStats();
    res.json({ success: true, stats });
  } catch (err) {
    console.error('Error fetching stats:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 2. SEARCH & LIST FILES
// ----------------------------------------------------
app.get('/api/files', async (req, res) => {
  try {
    const { q, status, cabinet, district, holder, overdue } = req.query;
    const files = await db.listFiles({ q, status, cabinet, district, holder, overdue });
    res.json({ success: true, files });
  } catch (err) {
    console.error('Error fetching files:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 3. FILE DETAILS & MOVEMENT HISTORY
// ----------------------------------------------------
app.get('/api/files/:id', async (req, res) => {
  try {
    const data = await db.getFileWithHistory(req.params.id);
    if (!data) {
      return res.status(404).json({ success: false, error: 'File not found' });
    }
    res.json({ success: true, file: data.file, history: data.history });
  } catch (err) {
    console.error('Error getting file:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 4. CREATE NEW FILE
// ----------------------------------------------------
app.post('/api/files', async (req, res) => {
  try {
    const { reference_no, name, farm_name, district, cabinet, shelf, location_comment } = req.body;

    if (!reference_no || !reference_no.trim() || !name || !name.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Reference Number and Name are required.'
      });
    }

    const file = await db.createFile({
      reference_no,
      name,
      farm_name,
      district,
      cabinet,
      shelf,
      location_comment
    });

    markCustodyChanged();

    res.json({
      success: true,
      message: 'File registered successfully',
      file
    });
  } catch (err) {
    console.error('Error creating file:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 5. GIVE FILE TO WHOEVER WANTS IT
// ----------------------------------------------------
app.post('/api/files/:id/give', async (req, res) => {
  try {
    const { given_to, department, date_given, expected_return_date, comment } = req.body;
    if (!given_to || !given_to.trim()) {
      return res.status(400).json({ success: false, error: 'Recipient name (who took the file) is required.' });
    }

    const updated = await db.giveFile(req.params.id, {
      given_to,
      department,
      date_given,
      expected_return_date,
      comment
    });
    markCustodyChanged();

    res.json({
      success: true,
      message: `File given to ${given_to.trim()}`,
      file: updated
    });
  } catch (err) {
    console.error('Error giving file:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 5B. EDIT CUSTODY / TRANSFER GIVEN-OUT FILE
// ----------------------------------------------------
app.post('/api/files/:id/custody', async (req, res) => {
  try {
    const { given_to, department, date_given, expected_return_date, comment } = req.body;
    if (!given_to || !given_to.trim()) {
      return res.status(400).json({ success: false, error: 'Recipient name (who has the file) is required.' });
    }

    const updated = await db.updateCustody(req.params.id, {
      given_to,
      department,
      date_given,
      expected_return_date,
      comment
    });
    markCustodyChanged();

    res.json({
      success: true,
      message: `Custody updated: now with ${given_to.trim()}`,
      file: updated
    });
  } catch (err) {
    console.error('Error updating custody:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 6. RETURN FILE TO CABINET
// ----------------------------------------------------
app.post('/api/files/:id/return', async (req, res) => {
  try {
    const { cabinet, shelf, comment } = req.body;
    const updated = await db.returnFile(req.params.id, { cabinet, shelf, comment });
    markCustodyChanged();

    res.json({
      success: true,
      message: `File returned to ${updated.cabinet}, ${updated.shelf}`,
      file: updated
    });
  } catch (err) {
    console.error('Error returning file:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 7. ADD LOCATION COMMENT
// ----------------------------------------------------
app.post('/api/files/:id/comment', async (req, res) => {
  try {
    const { comment } = req.body;
    if (!comment || !comment.trim()) {
      return res.status(400).json({ success: false, error: 'Comment cannot be empty.' });
    }

    const updated = await db.addComment(req.params.id, comment);
    markCustodyChanged();

    res.json({
      success: true,
      message: 'Location comment recorded',
      file: updated
    });
  } catch (err) {
    console.error('Error adding comment:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// 8. SPREADSHEET IMPORTER (TRUE UPSERT & MULTI-TAB SUPPORT)
// ----------------------------------------------------

/**
 * Converts a sheet into an array of { reference_no, name, farm_name, district } objects.
 * Handles BOTH sheets with header rows AND headerless sheets (positional columns).
 */
function sheetToNormalizedRows(sheet) {
  if (!sheet || !sheet['!ref']) return [];

  const headerRows = xlsx.utils.sheet_to_json(sheet);
  const headerPatterns = [
    /ref/i, /deed/i, /number/i, /no\.?$/i, /^id$/i,
    /name/i, /beneficiary/i, /owner/i, /farm/i, /property/i, /district/i, /province/i
  ];

  if (headerRows.length > 0) {
    const keys = Object.keys(headerRows[0]);
    const headerLikeCount = keys.filter(k => headerPatterns.some(p => p.test(k))).length;
    if (headerLikeCount >= 2) {
      return headerRows;
    }
  }

  const arrayRows = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '' });
  const result = [];

  const farmKeywords = /\b(lot|plot|s\/d|farm|rem|stand|portion|estate|holding|scheme|block|subdivision)\b/i;
  let farmInB = 0;
  let farmInC = 0;
  const sampleCount = Math.min(arrayRows.length, 50);
  for (let i = 0; i < sampleCount; i++) {
    const b = String(arrayRows[i][1] || '');
    const c = String(arrayRows[i][2] || '');
    if (farmKeywords.test(b)) farmInB++;
    if (farmKeywords.test(c)) farmInC++;
  }

  const bIsFarm = farmInB >= farmInC;

  for (const row of arrayRows) {
    if (!Array.isArray(row)) continue;

    const a = row[0] != null ? String(row[0]).trim() : '';
    const b = row[1] != null ? String(row[1]).trim() : '';
    const c = row[2] != null ? String(row[2]).trim() : '';
    const d = row[3] != null ? String(row[3]).trim() : '';

    if (!a && !b && !c && !d) continue;

    result.push({
      'reference number': a,
      'farm name': bIsFarm ? b : c,
      'name': bIsFarm ? c : b,
      'district': d
    });
  }

  return result;
}

function normalizeRowsForImport(rows, targetCabinet = 'Cabinet A', targetShelf = 'Shelf 1') {
  const seenRefs = new Set();
  const normalizedRecords = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row || typeof row !== 'object') continue;

    const norm = {};
    for (const [k, v] of Object.entries(row)) {
      if (k && v !== undefined && v !== null) {
        const cleanKey = String(k).replace(/^\uFEFF/, '').trim().toLowerCase();
        norm[cleanKey] = typeof v === 'string' ? v.trim() : String(v);
      }
    }

    // 1. Reference Number
    let ref = norm['reference number'] || norm['reference no'] || norm['reference_no'] ||
              norm['ref number'] || norm['ref no'] || norm['id number'] || norm['id_number'] ||
              norm['ids'] || norm['id'] || norm['ref'] || norm['reference'] || norm['deed number'] ||
              norm['title deed'] || norm['title deed number'] || norm['title deed no'] ||
              norm['deed no'] || norm['deed'] || norm['td no'] || norm['td number'] ||
              norm['file number'] || norm['file no'] || norm['no'] || norm['no.'] || '';

    if (!ref) {
      for (const [k, v] of Object.entries(norm)) {
        if (k.includes('ref') || k.includes('deed') || k === 'id') {
          ref = v;
          break;
        }
      }
    }

    // 2. Name / Beneficiary
    let name = norm['name'] || norm['beneficiary name(s)'] || norm['beneficiary name'] ||
               norm['beneficiary'] || norm['owner'] || norm['farmer'] || norm['applicant'] ||
               norm['full name'] || norm['client name'] || norm['client'] || '';

    if (!name && norm['surname']) {
      name = `${norm['surname']} ${norm['initials'] || norm['first name'] || ''}`.trim();
    }

    if (!name) {
      for (const [k, v] of Object.entries(norm)) {
        if ((k.includes('beneficiary') || k.includes('name') || k.includes('client')) && !k.includes('farm')) {
          name = v;
          break;
        }
      }
    }

    // 3. Farm Name / Property
    let farm = norm['farm name'] || norm['farm_name'] || norm['farm'] ||
               norm['property'] || norm['property name'] || norm['scheme'] || norm['holding'] || norm['lot'] ||
               norm['stand no'] || norm['stand number'] || norm['stand'] || norm['plot no'] || norm['plot'] || '';

    if (!farm) {
      for (const [k, v] of Object.entries(norm)) {
        if (k.includes('farm') || k.includes('property') || k.includes('scheme') || k.includes('holding') || k.includes('stand') || k.includes('plot')) {
          farm = v;
          break;
        }
      }
    }

    // 4. District / Location
    let district = norm['district'] || norm['province'] || norm['region'] || norm['area'] || norm['location'] || '';
    if (!district) {
      for (const [k, v] of Object.entries(norm)) {
        if (k.includes('district') || k.includes('province') || k.includes('region')) {
          district = v;
          break;
        }
      }
    }

    // 5. Cabinet & Shelf
    const cab = norm['cabinet'] || norm['office cabinet'] || targetCabinet || 'Cabinet A';
    const shf = norm['shelf'] || norm['shelf number'] || norm['shelf no'] || targetShelf || 'Shelf 1';

    if (!name && !farm && !ref) continue;

    if (!ref) {
      ref = `REF-${String(i + 1).padStart(4, '0')}`;
    } else {
      ref = String(ref).trim().replace(/\s+/g, ' ');
    }

    const refKey = ref.toUpperCase();
    if (seenRefs.has(refKey)) continue;
    seenRefs.add(refKey);

    normalizedRecords.push({
      ref,
      refKey,
      name: name ? String(name).trim() : 'Unknown Name',
      farm: farm ? String(farm).trim() : '',
      district: district ? String(district).trim().toUpperCase() : '',
      cabinet: cab,
      shelf: shf
    });
  }

  return { records: normalizedRecords, seenRefs };
}

async function importSimpleRows(rows, targetCabinet = 'Cabinet A', targetShelf = 'Shelf 1') {
  const { records, seenRefs } = normalizeRowsForImport(rows, targetCabinet, targetShelf);
  const result = await db.upsertImportedRows(records);
  return { ...result, seenRefs };
}

// Upload file endpoint (supports multi-sheet / multi-tab Excel workbooks)
app.post('/api/import/file', upload.single('spreadsheet'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file uploaded.' });
    }

    const { cabinet, shelf } = req.body;
    const targetCab = cabinet || 'Cabinet A';
    const targetShelf = shelf || 'Shelf 1';

    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const allRows = [];
    const sheetsRead = [];

    for (const name of workbook.SheetNames) {
      const sheet = workbook.Sheets[name];
      if (!sheet) continue;
      const sheetRows = sheetToNormalizedRows(sheet);
      if (sheetRows && sheetRows.length > 0) {
        sheetsRead.push(`${name} (${sheetRows.length} rows)`);
        const sheetCab = name.toLowerCase().includes('cabinet') ? name : targetCab;
        for (const r of sheetRows) {
          if (r && typeof r === 'object') {
            if (!r['cabinet'] && !r['Cabinet']) r['cabinet'] = sheetCab;
            if (!r['shelf'] && !r['Shelf']) r['shelf'] = targetShelf;
            allRows.push(r);
          }
        }
      }
    }

    if (allRows.length === 0) {
      return res.status(400).json({ success: false, error: 'Spreadsheet contains no records or readable rows.' });
    }

    const result = await importSimpleRows(allRows, targetCab, targetShelf);
    if (result.created > 0 || result.updated > 0) {
      markCustodyChanged();
    }

    const msg = `Successfully processed ${allRows.length} records across ${sheetsRead.length} sheet tab(s)! (${result.updated} updated with new details, ${result.created} newly registered).`;

    res.json({
      success: true,
      message: msg,
      sheets: sheetsRead,
      count: result.total,
      updated: result.updated,
      created: result.created,
      unchanged: result.unchanged
    });
  } catch (err) {
    console.error('Import error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----------------------------------------------------
// GOOGLE SHEETS SYNC (shared by manual button + automatic background sync)
// ----------------------------------------------------
function syncError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

const PRIVATE_SHEET_MSG = 'Google Sheet is private/restricted. Please change sharing to "Anyone with the link can view", or click File > Download > Microsoft Excel (.xlsx) and upload it directly.';

function isLoginRedirect(resp) {
  return resp.status === 401 || resp.status === 403 ||
    resp.url.includes('accounts.google.com') || resp.url.includes('ServiceLogin');
}

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-cache, no-store, must-revalidate',
  'Pragma': 'no-cache',
  'Expires': '0'
};

async function fetchSheetRows(url, targetCab, targetShelf) {
  let allRows = [];
  let sheetsRead = [];

  const pubMatch = url.match(/\/d\/e\/([a-zA-Z0-9-_]+)/);
  if (pubMatch) {
    const response = await fetch(`https://docs.google.com/spreadsheets/d/e/${pubMatch[1]}/pub?output=csv&_t=${Date.now()}`, {
      headers: NO_CACHE_HEADERS,
      redirect: 'follow'
    });
    if (!response.ok) throw syncError(400, `Google Sheet returned status ${response.status}`);
    const csvText = await response.text();
    const workbook = xlsx.read(csvText.replace(/^\uFEFF/, ''), { type: 'string' });
    return { allRows: sheetToNormalizedRows(workbook.Sheets[workbook.SheetNames[0]]), sheetsRead: ['Published Sheet'] };
  }

  const match = url.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (!match) throw syncError(400, 'Invalid Google Sheets URL');
  const sheetId = match[1];

  // Step 1: full multi-tab workbook as .xlsx with cache-busting
  try {
    const xlsxResp = await fetch(`https://docs.google.com/spreadsheets/d/${sheetId}/export?format=xlsx&_t=${Date.now()}`, {
      headers: NO_CACHE_HEADERS,
      redirect: 'follow'
    });
    if (isLoginRedirect(xlsxResp)) throw syncError(403, PRIVATE_SHEET_MSG);
    if (xlsxResp.ok) {
      const buf = Buffer.from(await xlsxResp.arrayBuffer());
      const snippet = buf.slice(0, 100).toString();
      if (!snippet.includes('<!DOCTYPE html>') && !snippet.includes('<html')) {
        const workbook = xlsx.read(buf, { type: 'buffer' });
        for (const name of workbook.SheetNames) {
          const sheetRows = sheetToNormalizedRows(workbook.Sheets[name]);
          if (sheetRows.length > 0) {
            sheetsRead.push(name);
            const sheetCab = name.toLowerCase().includes('cabinet') ? name : targetCab;
            for (const r of sheetRows) {
              if (!r['cabinet'] && !r['Cabinet']) r['cabinet'] = sheetCab;
              if (!r['shelf'] && !r['Shelf']) r['shelf'] = targetShelf;
              allRows.push(r);
            }
          }
        }
      }
    }
  } catch (e) {
    if (e.status === 403) throw e;
    console.warn('XLSX export fetch failed, falling back to CSV export:', e.message);
  }

  if (allRows.length > 0) return { allRows, sheetsRead };

  // Step 2: fallback to single-tab CSV with cache-busting
  let gid = '0';
  const gidMatch = url.match(/gid=([0-9]+)/);
  if (gidMatch) gid = gidMatch[1];
  const csvResp = await fetch(`https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}&_t=${Date.now()}`, {
    headers: NO_CACHE_HEADERS,
    redirect: 'follow'
  });
  if (isLoginRedirect(csvResp)) throw syncError(403, PRIVATE_SHEET_MSG);
  if (!csvResp.ok) throw syncError(400, `Could not fetch Google Sheet (Status ${csvResp.status})`);
  const csvText = await csvResp.text();
  if (csvText.includes('<!DOCTYPE html>') || csvText.includes('<html')) throw syncError(403, PRIVATE_SHEET_MSG);
  const workbook = xlsx.read(csvText.replace(/^\uFEFF/, ''), { type: 'string' });
  return { allRows: sheetToNormalizedRows(workbook.Sheets[workbook.SheetNames[0]]), sheetsRead: [`Tab (gid=${gid})`] };
}

async function syncFromGoogleSheet(url, targetCab = 'Cabinet A', targetShelf = 'Shelf 1') {
  const { allRows, sheetsRead } = await fetchSheetRows(url, targetCab, targetShelf);
  if (allRows.length === 0) throw syncError(400, 'Spreadsheet contains no records or readable rows.');
  const { seenRefs, ...result } = await importSimpleRows(allRows, targetCab, targetShelf);
  const cleanup = await db.removeRecordsMissingFromSheet(seenRefs);
  return { ...result, ...cleanup, rows: allRows.length, sheets: sheetsRead };
}

async function runSync(url, cabinet, shelf, source) {
  if (syncState.running) throw syncError(409, 'A sync is already in progress. Please wait a moment.');
  syncState.running = true;
  try {
    const result = await syncFromGoogleSheet(url, cabinet, shelf);
    const now = new Date().toISOString();
    const changed = result.created > 0 || result.updated > 0 || result.removed > 0;
    syncState.lastSyncAt = now;
    if (changed) {
      syncState.lastChangeAt = now;
      syncState.lastChangeSource = 'sheet';
    }
    syncState.lastResult = result;
    syncState.lastError = result.warning || null;
    if (source === 'auto' && changed) {
      console.log(`[auto-sync] ${now}: ${result.created} new, ${result.updated} updated, ${result.removed} removed`);
    }
    return result;
  } catch (err) {
    syncState.lastError = err.message;
    throw err;
  } finally {
    syncState.running = false;
  }
}

// Manual sync / import from a Google Sheets link
app.post('/api/import/googlesheet', async (req, res) => {
  try {
    const { url, cabinet, shelf } = req.body;
    if (!url) return res.status(400).json({ success: false, error: 'URL is required' });

    const result = await runSync(url, cabinet || 'Cabinet A', shelf || 'Shelf 1', 'manual');
    res.json({
      success: true,
      message: `Synced ${result.rows} records from the sheet: ${result.created} new, ${result.updated} updated, ${result.removed} removed` +
        (result.keptGivenOut ? ` (${result.keptGivenOut} given-out file(s) protected from deletion)` : '') +
        (result.warning ? ` ⚠️ ${result.warning}` : '') + '.',
      sheets: result.sheets,
      count: result.total,
      updated: result.updated,
      created: result.created,
      unchanged: result.unchanged
    });
  } catch (err) {
    console.error('Google Sheets import error:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// Auto-sync status (polled by every open browser to keep all computers 100% in sync)
app.get('/api/sync/status', async (req, res) => {
  try {
    const dataVersion = await db.getDataVersion();
    res.json({
      success: true,
      sync: {
        ...syncState,
        dataVersion
      }
    });
  } catch (err) {
    res.json({ success: true, sync: syncState });
  }
});

// Explicit instant sync trigger
app.all('/api/sync/now', async (req, res) => {
  try {
    const url = (req.body && req.body.url) || req.query.url || syncState.sheetUrl;
    const result = await runSync(url, 'Cabinet A', 'Shelf 1', 'manual');
    res.json({
      success: true,
      message: `Directly synced with Google Sheet: ${result.total} total active records (${result.created} added, ${result.updated} updated, ${result.removed} removed).`,
      result
    });
  } catch (err) {
    console.error('Instant sync error:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

function startAutoSync() {
  const tick = () => {
    if (!syncState.enabled || syncState.running) return;
    runSync(syncState.sheetUrl, 'Cabinet A', 'Shelf 1', 'auto')
      .catch(err => console.warn('[auto-sync] failed:', err.message));
  };
  setTimeout(tick, 1000); // first sync immediately after startup
  setInterval(tick, syncState.intervalSeconds * 1000);
  console.log(`Auto-sync with Google Sheet enabled: every ${syncState.intervalSeconds} second(s)`);
}

// ----------------------------------------------------
// 9. EXPORT CSV (supports ?status=given_out for Given Out report)
// ----------------------------------------------------
app.get('/api/export/csv', async (req, res) => {
  try {
    const statusFilter = req.query.status || 'all';
    const files = await db.getAllFilesForExport(statusFilter);

    const headers = [
      'Reference Number',
      'Name',
      'Farm Name',
      'District',
      'Status',
      'Current Location / Custody',
      'Given To',
      'Department / Contact',
      'Date Given',
      'Expected Return Date',
      'Days Out',
      'Location Comment'
    ];

    const escapeCsv = (str) => {
      if (str === null || str === undefined) return '""';
      return `"${String(str).replace(/"/g, '""')}"`;
    };

    const calcDaysOut = (f) => {
      if (f.status !== 'given_out') return '';
      const raw = f.given_at_iso || f.date_given || f.updated_at;
      if (!raw) return '';
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return '';
      return String(Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000)));
    };

    const rows = files.map(f => [
      escapeCsv(f.reference_no),
      escapeCsv(f.name),
      escapeCsv(f.farm_name),
      escapeCsv(f.district),
      escapeCsv(f.status === 'in_office' ? 'In Office' : 'Given Out'),
      escapeCsv(f.status === 'in_office' ? `${f.cabinet}, ${f.shelf}` : `With ${f.given_to}`),
      escapeCsv(f.given_to || ''),
      escapeCsv(f.department || ''),
      escapeCsv(f.date_given || ''),
      escapeCsv(f.expected_return_date || ''),
      escapeCsv(calcDaysOut(f)),
      escapeCsv(f.location_comment || '')
    ].join(','));

    const csvContent = '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
    const prefix = statusFilter === 'given_out' ? 'given_out_files' : 'registry_files';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=${prefix}_${new Date().toISOString().slice(0, 10)}.csv`);
    res.send(csvContent);
  } catch (err) {
    console.error('CSV export error:', err);
    res.status(500).send('Error generating CSV');
  }
});

// Serve frontend SPA
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const HOST = process.env.HOST || '0.0.0.0';
if (require.main === module) {
  db.init()
    .then(() => {
      app.listen(PORT, HOST, () => {
        console.log(`Registry Office File Management Server running at http://${HOST}:${PORT} (storage: ${db.dbType})`);
        startAutoSync();
      });
    })
    .catch((err) => {
      console.error('Failed to initialize database:', err);
      process.exit(1);
    });
}

module.exports = { app, importSimpleRows, syncFromGoogleSheet };
