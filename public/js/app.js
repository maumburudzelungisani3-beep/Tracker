/**
 * Registry Office File Tracker - Simple Client Logic
 * Displays ONLY: REFERENCE NUMBER, NAME, FARM NAME, DISTRICT, LOCATION & WHO WAS GIVEN THE FILE
 */

// Single canonical server origin: every computer always reads & writes the exact same live server
try { localStorage.removeItem('TRACKER_API_BASE'); } catch (e) {}

function apiUrl(endpoint) {
  if (!endpoint.startsWith('/')) endpoint = '/' + endpoint;
  return endpoint;
}

const state = {
  files: [],
  cabinets: ['Cabinet A', 'Cabinet B', 'Cabinet C', 'Cabinet D', 'Cabinet E'],
  districts: [],
  holders: [],
  knownPeople: [],
  activeFilter: 'all', // 'all', 'in_office', 'given_out'
  activeCabinet: 'all',
  activeDistrict: 'all',
  activeHolder: 'all',
  overdueOnly: false,
  searchQuery: ''
};

document.addEventListener('DOMContentLoaded', () => {
  initApp();
});

async function initApp() {
  setupEventListeners();
  await loadStats();
  await loadFiles();
  startAutoRefresh();
}

// ----------------------------------------------------
// LIVE SINGLE-STATE AUTO-REFRESH:
// Keeps every computer 100% identical to the single shared database
// and live Google Sheet (checks every 6 seconds).
// ----------------------------------------------------
let lastSeenVersion = null;
let lastSeenChangeAt = null;

async function checkSyncStatus() {
  try {
    const res = await fetch(apiUrl('/api/sync/status'), { cache: 'no-store' });
    const data = await res.json();
    if (!data.success) return;
    const s = data.sync;

    const badge = document.getElementById('sync-status');
    if (badge) {
      const storageLabel = s.dbType === 'postgres' ? 'Cloud DB' : 'DB';
      if (s.lastError) {
        badge.textContent = '⚠️ Sheet sync error';
        badge.title = s.lastError;
        badge.style.color = '#fca5a5';
      } else if (s.lastSyncAt) {
        const t = new Date(s.lastSyncAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        badge.textContent = `🟢 ${storageLabel} · Live Sheet · ${t}`;
        badge.title = `Single shared ${storageLabel}. Google Sheet auto-checked every ${s.intervalSeconds || 30}s.`;
        badge.style.color = '#86efac';
      } else {
        badge.textContent = `⏳ ${storageLabel} · Syncing...`;
      }
    }

    const currentVersion = s.dataVersion || '';
    const currentChangeAt = s.lastChangeAt || '';

    if (lastSeenVersion === null) {
      lastSeenVersion = currentVersion;
      lastSeenChangeAt = currentChangeAt;
    } else if (
      (currentVersion && currentVersion !== lastSeenVersion) ||
      (currentChangeAt && currentChangeAt !== lastSeenChangeAt)
    ) {
      lastSeenVersion = currentVersion;
      lastSeenChangeAt = currentChangeAt;
      if (s.lastChangeSource === 'sheet' && s.lastResult) {
        const r = s.lastResult;
        showToast(`Google Sheet updated: ${r.created || 0} new, ${r.updated || 0} changed, ${r.removed || 0} removed`);
      } else {
        showToast('Records updated — synced with live database');
      }
      await loadStats();
      await loadFiles();
    }
  } catch (err) {
    // Server unreachable; try again on the next tick
  }
}

function startAutoRefresh() {
  checkSyncStatus();
  setInterval(checkSyncStatus, 6000);
}

function setupEventListeners() {
  // Real-time Instant Search
  const searchInput = document.getElementById('search-input');
  const clearBtn = document.getElementById('btn-clear-search');

  let debounceTimer;
  searchInput.addEventListener('input', (e) => {
    const val = e.target.value;
    clearBtn.style.display = val ? 'block' : 'none';
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      state.searchQuery = val.trim();
      loadFiles();
    }, 180);
  });

  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    state.searchQuery = '';
    clearBtn.style.display = 'none';
    loadFiles();
    searchInput.focus();
  });

  document.getElementById('btn-reset-search').addEventListener('click', () => {
    searchInput.value = '';
    state.searchQuery = '';
    clearBtn.style.display = 'none';
    state.activeCabinet = 'all';
    state.activeDistrict = 'all';
    state.activeHolder = 'all';
    state.overdueOnly = false;
    document.getElementById('filter-cabinet').value = 'all';
    document.getElementById('filter-district').value = 'all';
    const holderEl = document.getElementById('filter-holder');
    if (holderEl) holderEl.value = 'all';
    document.getElementById('btn-filter-overdue')?.classList.remove('active');
    setActiveFilter('all');
  });

  // Filter Cards (All, In Office, Given Out)
  document.querySelectorAll('.summary-card').forEach((card) => {
    card.addEventListener('click', () => {
      const filter = card.dataset.status;
      if (filter !== 'given_out') {
        state.activeHolder = 'all';
        state.overdueOnly = false;
        const holderEl = document.getElementById('filter-holder');
        if (holderEl) holderEl.value = 'all';
        document.getElementById('btn-filter-overdue')?.classList.remove('active');
      }
      setActiveFilter(filter);
    });
  });

  // Dropdown Filters
  document.getElementById('filter-cabinet').addEventListener('change', (e) => {
    state.activeCabinet = e.target.value;
    loadFiles();
  });

  document.getElementById('filter-district').addEventListener('change', (e) => {
    state.activeDistrict = e.target.value;
    loadFiles();
  });

  document.getElementById('filter-holder')?.addEventListener('change', (e) => {
    state.activeHolder = e.target.value;
    if (state.activeHolder !== 'all' && state.activeFilter !== 'given_out') {
      state.activeFilter = 'given_out';
      document.querySelectorAll('.summary-card').forEach((card) => {
        card.classList.toggle('active', card.dataset.status === 'given_out');
      });
    }
    loadFiles();
  });

  document.getElementById('btn-filter-overdue')?.addEventListener('click', (e) => {
    state.overdueOnly = !state.overdueOnly;
    e.currentTarget.classList.toggle('active', state.overdueOnly);
    if (state.overdueOnly && state.activeFilter !== 'given_out') {
      state.activeFilter = 'given_out';
      document.querySelectorAll('.summary-card').forEach((card) => {
        card.classList.toggle('active', card.dataset.status === 'given_out');
      });
    }
    loadFiles();
  });

  document.getElementById('btn-export-given-out')?.addEventListener('click', () => {
    window.location.href = apiUrl('/api/export/csv?status=given_out');
  });

  document.getElementById('btn-banner-backup')?.addEventListener('click', () => {
    window.location.href = apiUrl('/api/backup');
  });

  // Common function for instant 1-click live sync from Google Sheet
  const triggerLiveSync = async (btn) => {
    const origText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '🔄 Syncing...';
    }
    showToast('Checking Google Sheet for new, edited, or deleted rows...', 'info');

    try {
      const res = await fetch(apiUrl('/api/sync/now'), { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        showToast(`✅ ${data.message}`);
        lastSeenVersion = null;
        lastSeenChangeAt = null;
        await loadStats();
        await loadFiles();
        checkSyncStatus();
      } else {
        showToast(data.error || 'Sync failed', 'error');
      }
    } catch (err) {
      console.error('Online sync error:', err);
      showToast('Could not reach server to sync. Reloading local records...', 'info');
      await loadStats();
      await loadFiles();
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = origText;
      }
    }
  };

  document.getElementById('btn-refresh').addEventListener('click', (e) => {
    triggerLiveSync(e.currentTarget);
  });

  // Export CSV
  document.getElementById('btn-export-csv').addEventListener('click', () => {
    window.location.href = apiUrl('/api/export/csv');
  });

  // 1-Click Sync with Online Google Sheet / Excel
  const btnSyncOnline = document.getElementById('btn-sync-online');
  if (btnSyncOnline) {
    btnSyncOnline.addEventListener('click', () => {
      triggerLiveSync(btnSyncOnline);
    });
  }

  // Modal: Add File
  document.getElementById('btn-open-add-file').addEventListener('click', () => {
    populateCabinetDropdown('new-cabinet');
    openModal('modal-add-file');
    document.getElementById('new-ref').focus();
  });
  document.getElementById('btn-close-add-file').addEventListener('click', () => closeModal('modal-add-file'));
  document.getElementById('btn-cancel-add-file').addEventListener('click', () => closeModal('modal-add-file'));
  document.getElementById('form-add-file').addEventListener('submit', handleAddFileSubmit);

  // Modal: Give File
  document.getElementById('btn-close-give').addEventListener('click', () => closeModal('modal-give'));
  document.getElementById('btn-cancel-give').addEventListener('click', () => closeModal('modal-give'));
  document.getElementById('form-give').addEventListener('submit', handleGiveFileSubmit);

  // Modal: Return File
  document.getElementById('btn-close-return').addEventListener('click', () => closeModal('modal-return'));
  document.getElementById('btn-cancel-return').addEventListener('click', () => closeModal('modal-return'));
  document.getElementById('form-return').addEventListener('submit', handleReturnFileSubmit);

  // Modal: Add Location Comment
  document.getElementById('btn-close-comment').addEventListener('click', () => closeModal('modal-comment'));
  document.getElementById('btn-cancel-comment').addEventListener('click', () => closeModal('modal-comment'));
  document.getElementById('form-comment').addEventListener('submit', handleAddCommentSubmit);

  // Modal: History
  document.getElementById('btn-close-history').addEventListener('click', () => closeModal('modal-history'));
  document.getElementById('btn-cancel-history').addEventListener('click', () => closeModal('modal-history'));

  // Modal: Transfer / Edit Custody
  document.getElementById('btn-close-custody')?.addEventListener('click', () => closeModal('modal-custody'));
  document.getElementById('btn-cancel-custody')?.addEventListener('click', () => closeModal('modal-custody'));
  document.getElementById('form-custody')?.addEventListener('submit', handleCustodySubmit);

  // Modal: Backup & Restore
  document.getElementById('btn-open-backup')?.addEventListener('click', () => openModal('modal-backup'));
  document.getElementById('btn-close-backup')?.addEventListener('click', () => closeModal('modal-backup'));
  document.getElementById('btn-cancel-backup')?.addEventListener('click', () => closeModal('modal-backup'));
  document.getElementById('btn-download-json-backup')?.addEventListener('click', () => {
    window.location.href = apiUrl('/api/backup');
  });
  document.getElementById('btn-download-given-out-csv')?.addEventListener('click', () => {
    window.location.href = apiUrl('/api/export/csv?status=given_out');
  });
  const restoreFileInput = document.getElementById('restore-file-input');
  restoreFileInput?.addEventListener('change', () => {
    const file = restoreFileInput.files[0];
    const lbl = document.getElementById('restore-file-name');
    if (lbl) lbl.textContent = file ? `Selected: ${file.name}` : '';
  });
  document.getElementById('form-restore-backup')?.addEventListener('submit', handleRestoreBackupSubmit);

  // Modal: Import
  document.getElementById('btn-open-import').addEventListener('click', () => {
    populateCabinetDropdown('import-cabinet-select');
    openModal('modal-import');
  });
  document.getElementById('btn-close-import').addEventListener('click', () => closeModal('modal-import'));
  document.getElementById('btn-cancel-import').addEventListener('click', () => closeModal('modal-import'));

  const importFileInput = document.getElementById('import-file-input');
  importFileInput.addEventListener('change', () => {
    const file = importFileInput.files[0];
    document.getElementById('import-file-name').textContent = file ? `Selected: ${file.name}` : '';
  });

  document.getElementById('form-upload-spreadsheet').addEventListener('submit', handleImportUploadSubmit);
  document.getElementById('form-import-gsheet').addEventListener('submit', handleImportGSheetSubmit);

  // Close modals when clicking backdrop
  document.querySelectorAll('.modal-overlay').forEach((overlay) => {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        closeModal(overlay.id);
      }
    });
  });
}

function setActiveFilter(filter) {
  state.activeFilter = filter;
  document.querySelectorAll('.summary-card').forEach((card) => {
    card.classList.toggle('active', card.dataset.status === filter);
  });
  loadFiles();
}

// ----------------------------------------------------
// FETCH STATS & FILES
// ----------------------------------------------------
async function loadStats() {
  try {
    const res = await fetch(apiUrl('/api/stats'), { cache: 'no-store' });
    const data = await res.json();
    if (data.success) {
      const s = data.stats;
      document.getElementById('stat-total').textContent = Number(s.total).toLocaleString();
      document.getElementById('stat-in-office').textContent = Number(s.inOffice).toLocaleString();
      document.getElementById('stat-given-out').textContent = Number(s.givenOut).toLocaleString();

      // Ephemeral storage alert banner (hidden when Cloud PostgreSQL is active)
      const alertBanner = document.getElementById('storage-alert-banner');
      if (alertBanner) {
        alertBanner.style.display = s.persistent === false ? 'flex' : 'none';
      }

      // Overdue indicator & button
      const overdueCount = Number(s.overdue || 0);
      const givenHint = document.getElementById('stat-given-out-hint');
      if (givenHint) {
        givenHint.innerHTML = overdueCount > 0
          ? `<span style="color:#dc2626; font-weight:700;">⚠️ ${overdueCount} overdue return${overdueCount === 1 ? '' : 's'}</span>`
          : 'Currently out of the office';
      }
      const overdueBtn = document.getElementById('btn-filter-overdue');
      const overdueBtnCount = document.getElementById('overdue-btn-count');
      if (overdueBtn && overdueBtnCount) {
        overdueBtnCount.textContent = overdueCount;
        overdueBtn.style.display = overdueCount > 0 ? 'inline-flex' : 'none';
      }

      if (s.cabinets && s.cabinets.length) {
        state.cabinets = s.cabinets;
      }
      if (s.districts) {
        state.districts = s.districts;
      }
      state.holders = s.holders || [];
      state.knownPeople = s.knownPeople || [];

      populateFilterDropdowns();
      populateKnownPeopleList();

      // Show Holder filter & Export Given Out button whenever files are given out
      const showGivenTools = Number(s.givenOut) > 0 || state.activeFilter === 'given_out';
      const holderWrap = document.getElementById('filter-holder-wrap');
      const exportGivenBtn = document.getElementById('btn-export-given-out');
      if (holderWrap) holderWrap.style.display = showGivenTools && state.holders.length > 0 ? 'flex' : 'none';
      if (exportGivenBtn) exportGivenBtn.style.display = showGivenTools ? 'inline-flex' : 'none';
    }
  } catch (err) {
    console.error('Failed to load stats:', err);
  }
}

function populateKnownPeopleList() {
  const dl = document.getElementById('known-people-list');
  if (!dl) return;
  dl.innerHTML = '';
  state.knownPeople.forEach((person) => {
    const opt = document.createElement('option');
    opt.value = person;
    dl.appendChild(opt);
  });
}

function populateFilterDropdowns() {
  const cabSelect = document.getElementById('filter-cabinet');
  const distSelect = document.getElementById('filter-district');
  const holderSelect = document.getElementById('filter-holder');

  const currentCab = cabSelect.value;
  const currentDist = distSelect.value;
  const currentHolder = holderSelect ? holderSelect.value : 'all';

  cabSelect.innerHTML = '<option value="all">All Cabinets</option>';
  distSelect.innerHTML = '<option value="all">All Districts</option>';

  state.cabinets.forEach((cab) => {
    const opt = document.createElement('option');
    opt.value = cab;
    opt.textContent = cab;
    cabSelect.appendChild(opt);
  });

  state.districts.forEach((dist) => {
    if (!dist) return;
    const opt = document.createElement('option');
    opt.value = dist;
    opt.textContent = dist;
    distSelect.appendChild(opt);
  });

  if (holderSelect) {
    holderSelect.innerHTML = '<option value="all">All Officers</option>';
    state.holders.forEach((h) => {
      const opt = document.createElement('option');
      opt.value = h.name;
      opt.textContent = `${h.name} (${h.count})`;
      holderSelect.appendChild(opt);
    });
    if (currentHolder && [...holderSelect.options].some(o => o.value === currentHolder)) {
      holderSelect.value = currentHolder;
    } else {
      holderSelect.value = 'all';
      state.activeHolder = 'all';
    }
  }

  if (currentCab) cabSelect.value = currentCab;
  if (currentDist) distSelect.value = currentDist;
}

function populateCabinetDropdown(selectId) {
  const el = document.getElementById(selectId);
  if (!el) return;
  el.innerHTML = '';
  state.cabinets.forEach((cab) => {
    const opt = document.createElement('option');
    opt.value = cab;
    opt.textContent = cab;
    el.appendChild(opt);
  });
}

let currentFetchSeq = 0;
let lastQuerySignature = '';
async function loadFiles(resetLimit = false) {
  const seq = ++currentFetchSeq;
  const querySignature = `${state.searchQuery}|${state.activeFilter}|${state.activeCabinet}|${state.activeDistrict}|${state.activeHolder}|${state.overdueOnly}`;
  if (querySignature !== lastQuerySignature || resetLimit) {
    displayLimit = 150;
    lastQuerySignature = querySignature;
  }

  try {
    let url = apiUrl(`/api/files?status=${encodeURIComponent(state.activeFilter)}`);
    if (state.searchQuery) {
      url += `&q=${encodeURIComponent(state.searchQuery)}`;
    }
    if (state.activeCabinet !== 'all') {
      url += `&cabinet=${encodeURIComponent(state.activeCabinet)}`;
    }
    if (state.activeDistrict !== 'all') {
      url += `&district=${encodeURIComponent(state.activeDistrict)}`;
    }
    if (state.activeHolder && state.activeHolder !== 'all') {
      url += `&holder=${encodeURIComponent(state.activeHolder)}`;
    }
    if (state.overdueOnly) {
      url += '&overdue=true';
    }

    const res = await fetch(url, { cache: 'no-store' });
    const data = await res.json();
    if (seq !== currentFetchSeq) return;
    if (data.success) {
      state.files = data.files;
      renderFilesTable();
    }
  } catch (err) {
    if (seq !== currentFetchSeq) return;
    console.error('Failed to load files:', err);
  }
}

// ----------------------------------------------------
// RENDER FILES TABLE (ONLY 4 DETAILS + LOCATION & CUSTODY)
// ----------------------------------------------------
let displayLimit = 150;

function renderFilesTable() {
  const tbody = document.getElementById('files-table-body');
  const emptyState = document.getElementById('table-empty-state');
  const countSummary = document.getElementById('results-count-text');

  tbody.innerHTML = '';

  if (state.files.length === 0) {
    countSummary.textContent = 'Showing 0 file records';
    emptyState.style.display = 'block';
    return;
  }
  emptyState.style.display = 'none';

  const visibleFiles = state.files.slice(0, displayLimit);

  if (state.files.length > displayLimit) {
    countSummary.textContent = `Showing ${visibleFiles.length.toLocaleString()} of ${state.files.length.toLocaleString()} file records`;
  } else {
    countSummary.textContent = `Showing ${state.files.length.toLocaleString()} file record${state.files.length === 1 ? '' : 's'}`;
  }

  const fragment = document.createDocumentFragment();

  visibleFiles.forEach((file) => {
    const tr = document.createElement('tr');
    if (file.status === 'given_out') {
      tr.classList.add('is-given');
    }

    // Current location & custody display
    let locationBlock = '';
    let actionButtons = '';

    if (file.status === 'in_office') {
      locationBlock = `
        <div class="loc-status-block">
          <span class="status-badge in-office">🟢 In Office</span>
          <span class="loc-detail">📍 ${escapeHtml(file.cabinet)}, ${escapeHtml(file.shelf || 'Shelf 1')}</span>
          ${file.location_comment ? `
            <div class="loc-comment-box" title="${escapeHtml(file.location_comment)}">
              <span class="loc-comment-text">💬 ${escapeHtml(file.location_comment)}</span>
              <button class="btn-quick-comment btn-add-note" data-id="${file.id}">Edit</button>
            </div>
          ` : `
            <button class="btn-quick-comment btn-add-note" data-id="${file.id}" style="margin-top:2px;">+ Add Location Note</button>
          `}
        </div>
      `;

      actionButtons = `
        <button class="btn btn-primary btn-give" data-id="${file.id}" title="Give this file to an officer">
          📤 Give File
        </button>
        <button class="btn btn-secondary btn-history" data-id="${file.id}" title="View custody history">
          🕒 History
        </button>
      `;
    } else {
      const todayIso = new Date().toISOString().slice(0, 10);
      const isOverdue = Boolean(file.expected_return_date && file.expected_return_date < todayIso);
      if (isOverdue) tr.classList.add('is-overdue');

      let daysOutText = '';
      const rawDate = file.given_at_iso || file.date_given || file.updated_at;
      if (rawDate) {
        const parsed = new Date(rawDate);
        if (!Number.isNaN(parsed.getTime())) {
          const days = Math.max(0, Math.floor((Date.now() - parsed.getTime()) / 86400000));
          daysOutText = days === 0 ? 'Today' : (days === 1 ? '1 day out' : `${days} days out`);
        }
      }

      locationBlock = `
        <div class="loc-status-block">
          <div class="status-row-badges">
            <span class="status-badge given-out">🟠 Given Out</span>
            ${daysOutText ? `<span class="days-out-pill">⏱️ ${escapeHtml(daysOutText)}</span>` : ''}
            ${isOverdue ? `<span class="overdue-pill">⚠️ OVERDUE</span>` : ''}
          </div>
          <span class="loc-detail">
            👤 <strong>${escapeHtml(file.given_to || 'Officer')}</strong>
            ${file.department ? `<span class="dept-tag">${escapeHtml(file.department)}</span>` : ''}
          </span>
          ${file.date_given ? `<small style="color:#64748b; font-size:0.75rem;">Given: ${escapeHtml(file.date_given)}</small>` : ''}
          ${file.expected_return_date ? `<small style="color:${isOverdue ? '#dc2626' : '#64748b'}; font-weight:${isOverdue ? '700' : '500'}; font-size:0.75rem;">Due back: ${escapeHtml(file.expected_return_date)}</small>` : ''}
          ${file.location_comment ? `
            <div class="loc-comment-box" title="${escapeHtml(file.location_comment)}">
              <span class="loc-comment-text">💬 ${escapeHtml(file.location_comment)}</span>
              <button class="btn-quick-comment btn-add-note" data-id="${file.id}">Edit</button>
            </div>
          ` : `
            <button class="btn-quick-comment btn-add-note" data-id="${file.id}" style="margin-top:2px;">+ Add Location Note</button>
          `}
        </div>
      `;

      actionButtons = `
        <button class="btn btn-success btn-return" data-id="${file.id}" title="Return file into cabinet">
          📥 Return
        </button>
        <button class="btn btn-secondary btn-transfer" data-id="${file.id}" title="Transfer to another officer or edit custody details">
          🔄 Transfer
        </button>
        <button class="btn btn-secondary btn-history" data-id="${file.id}" title="View custody history">
          🕒 History
        </button>
      `;
    }

    tr.innerHTML = `
      <td>
        <span class="ref-pill">${escapeHtml(file.reference_no)}</span>
      </td>
      <td>
        <span class="name-cell">${escapeHtml(file.name)}</span>
      </td>
      <td>
        <span class="farm-cell">${escapeHtml(file.farm_name || '-')}</span>
      </td>
      <td>
        <span class="district-pill">${escapeHtml(file.district || '-')}</span>
      </td>
      <td>
        ${locationBlock}
      </td>
      <td>
        <div class="action-buttons-wrap">
          ${actionButtons}
        </div>
      </td>
    `;

    fragment.appendChild(tr);
  });

  tbody.appendChild(fragment);

  // If there are more files, show "Load More" and "Show All" buttons
  if (state.files.length > visibleFiles.length) {
    const moreTr = document.createElement('tr');
    moreTr.innerHTML = `
      <td colspan="6" style="text-align:center; padding:1.2rem; background:#f8fafc;">
        <button id="btn-load-more" class="btn btn-secondary" style="font-size:0.85rem; padding:0.5rem 1.2rem; margin-right: 0.6rem;">
          ⬇️ Show More (+150 records)
        </button>
        <button id="btn-load-all" class="btn btn-secondary" style="font-size:0.85rem; padding:0.5rem 1.2rem;">
          📑 Show All (${state.files.length.toLocaleString()} records)
        </button>
      </td>
    `;
    tbody.appendChild(moreTr);
    document.getElementById('btn-load-more')?.addEventListener('click', () => {
      displayLimit += 150;
      renderFilesTable();
    });
    document.getElementById('btn-load-all')?.addEventListener('click', () => {
      displayLimit = state.files.length;
      renderFilesTable();
    });
  }

  // Attach button events
  tbody.querySelectorAll('.btn-give').forEach(btn => {
    btn.addEventListener('click', () => openGiveModal(btn.dataset.id));
  });

  tbody.querySelectorAll('.btn-return').forEach(btn => {
    btn.addEventListener('click', () => openReturnModal(btn.dataset.id));
  });

  tbody.querySelectorAll('.btn-transfer').forEach(btn => {
    btn.addEventListener('click', () => openCustodyModal(btn.dataset.id));
  });

  tbody.querySelectorAll('.btn-add-note').forEach(btn => {
    btn.addEventListener('click', () => openCommentModal(btn.dataset.id));
  });

  tbody.querySelectorAll('.btn-history').forEach(btn => {
    btn.addEventListener('click', () => openHistoryModal(btn.dataset.id));
  });
}

// ----------------------------------------------------
// GIVE FILE WORKFLOW
// ----------------------------------------------------
function openGiveModal(fileId) {
  const file = state.files.find(f => f.id == fileId);
  if (!file) return;

  document.getElementById('give-file-id').value = file.id;
  document.getElementById('give-display-ref').textContent = file.reference_no;
  document.getElementById('give-display-name').textContent = file.name;
  document.getElementById('give-display-farm').textContent = `${file.farm_name || 'No Farm'} • District: ${file.district || 'N/A'}`;

  document.getElementById('give-person').value = '';
  const deptEl = document.getElementById('give-department');
  if (deptEl) deptEl.value = '';
  document.getElementById('give-date').value = new Date().toLocaleString();
  const dueEl = document.getElementById('give-expected-return');
  if (dueEl) dueEl.value = '';
  document.getElementById('give-comment').value = '';

  openModal('modal-give');
  setTimeout(() => document.getElementById('give-person').focus(), 50);
}

async function handleGiveFileSubmit(e) {
  e.preventDefault();
  const fileId = document.getElementById('give-file-id').value;
  const given_to = document.getElementById('give-person').value.trim();
  const department = document.getElementById('give-department')?.value.trim() || '';
  const date_given = document.getElementById('give-date').value.trim();
  const expected_return_date = document.getElementById('give-expected-return')?.value.trim() || '';
  const comment = document.getElementById('give-comment').value.trim();

  if (!given_to) return;

  try {
    const res = await fetch(apiUrl(`/api/files/${fileId}/give`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ given_to, department, date_given, expected_return_date, comment })
    });
    const data = await res.json();
    if (data.success) {
      showToast(`File given to ${given_to}`);
      closeModal('modal-give');
      lastSeenVersion = null;
      await loadStats();
      await loadFiles();
      checkSyncStatus();
    } else {
      showToast(data.error || 'Failed to update file', 'error');
    }
  } catch (err) {
    console.error('Give file error:', err);
    showToast('Failed to process request', 'error');
  }
}

// ----------------------------------------------------
// TRANSFER / EDIT CUSTODY WORKFLOW
// ----------------------------------------------------
function openCustodyModal(fileId) {
  const file = state.files.find(f => f.id == fileId);
  if (!file) return;

  document.getElementById('custody-file-id').value = file.id;
  document.getElementById('custody-display-ref').textContent = file.reference_no;
  document.getElementById('custody-display-name').textContent = file.name;
  document.getElementById('custody-display-current').textContent =
    `Currently with: ${file.given_to || 'Officer'}${file.department ? ` (${file.department})` : ''}`;

  document.getElementById('custody-person').value = file.given_to || '';
  document.getElementById('custody-department').value = file.department || '';
  document.getElementById('custody-date').value = file.date_given || new Date().toLocaleString();
  document.getElementById('custody-expected-return').value = file.expected_return_date || '';
  document.getElementById('custody-comment').value = file.location_comment || '';

  openModal('modal-custody');
  setTimeout(() => document.getElementById('custody-person').focus(), 50);
}

async function handleCustodySubmit(e) {
  e.preventDefault();
  const fileId = document.getElementById('custody-file-id').value;
  const given_to = document.getElementById('custody-person').value.trim();
  const department = document.getElementById('custody-department').value.trim();
  const date_given = document.getElementById('custody-date').value.trim();
  const expected_return_date = document.getElementById('custody-expected-return').value.trim();
  const comment = document.getElementById('custody-comment').value.trim();

  if (!given_to) return;

  try {
    const res = await fetch(apiUrl(`/api/files/${fileId}/custody`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ given_to, department, date_given, expected_return_date, comment })
    });
    const data = await res.json();
    if (data.success) {
      showToast(data.message || `Custody updated for ${given_to}`);
      closeModal('modal-custody');
      lastSeenVersion = null;
      await loadStats();
      await loadFiles();
      checkSyncStatus();
    } else {
      showToast(data.error || 'Failed to update custody', 'error');
    }
  } catch (err) {
    console.error('Custody update error:', err);
    showToast('Failed to update custody', 'error');
  }
}

async function handleRestoreBackupSubmit(e) {
  e.preventDefault();
  const fileInput = document.getElementById('restore-file-input');
  if (!fileInput || !fileInput.files.length) {
    showToast('Please select a .json backup file first', 'error');
    return;
  }

  const btn = document.getElementById('btn-start-restore');
  btn.disabled = true;
  btn.textContent = 'Restoring backup...';

  try {
    const formData = new FormData();
    formData.append('backup', fileInput.files[0]);
    const res = await fetch(apiUrl('/api/backup/restore'), {
      method: 'POST',
      body: formData
    });
    const data = await res.json();
    if (data.success) {
      showToast(`✅ ${data.message}`);
      closeModal('modal-backup');
      fileInput.value = '';
      const lbl = document.getElementById('restore-file-name');
      if (lbl) lbl.textContent = '';
      lastSeenVersion = null;
      await loadStats();
      await loadFiles();
      checkSyncStatus();
    } else {
      showToast(data.error || 'Restore failed', 'error');
    }
  } catch (err) {
    console.error('Backup restore error:', err);
    showToast('Error restoring backup file', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Restore Custody Backup';
  }
}

// ----------------------------------------------------
// RETURN FILE WORKFLOW
// ----------------------------------------------------
function openReturnModal(fileId) {
  const file = state.files.find(f => f.id == fileId);
  if (!file) return;

  document.getElementById('return-file-id').value = file.id;
  document.getElementById('return-display-ref').textContent = file.reference_no;
  document.getElementById('return-display-name').textContent = file.name;
  document.getElementById('return-display-holder').textContent = `Currently with: ${file.given_to || 'Officer'}`;

  populateCabinetDropdown('return-cabinet');
  document.getElementById('return-cabinet').value = file.cabinet || 'Cabinet A';
  document.getElementById('return-shelf').value = file.shelf || 'Shelf 1';
  document.getElementById('return-comment').value = `Returned by ${file.given_to || 'Officer'}`;

  openModal('modal-return');
}

async function handleReturnFileSubmit(e) {
  e.preventDefault();
  const fileId = document.getElementById('return-file-id').value;
  const cabinet = document.getElementById('return-cabinet').value;
  const shelf = document.getElementById('return-shelf').value.trim();
  const comment = document.getElementById('return-comment').value.trim();

  try {
    const res = await fetch(apiUrl(`/api/files/${fileId}/return`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cabinet, shelf, comment })
    });
    const data = await res.json();
    if (data.success) {
      showToast(`File returned to ${cabinet}, ${shelf}`);
      closeModal('modal-return');
      lastSeenVersion = null;
      await loadStats();
      await loadFiles();
      checkSyncStatus();
    } else {
      showToast(data.error || 'Failed to return file', 'error');
    }
  } catch (err) {
    console.error('Return file error:', err);
    showToast('Failed to return file', 'error');
  }
}

// ----------------------------------------------------
// LOCATION COMMENT WORKFLOW
// ----------------------------------------------------
function openCommentModal(fileId) {
  const file = state.files.find(f => f.id == fileId);
  if (!file) return;

  document.getElementById('comment-file-id').value = file.id;
  document.getElementById('comment-display-ref').textContent = file.reference_no;
  document.getElementById('comment-display-name').textContent = file.name;

  if (file.status === 'in_office') {
    document.getElementById('comment-display-current-loc').textContent = `Location: ${file.cabinet}, ${file.shelf || 'Shelf 1'}`;
  } else {
    document.getElementById('comment-display-current-loc').textContent = `Currently With: ${file.given_to}`;
  }

  document.getElementById('input-comment-text').value = file.location_comment || '';

  openModal('modal-comment');
  setTimeout(() => document.getElementById('input-comment-text').focus(), 50);
}

async function handleAddCommentSubmit(e) {
  e.preventDefault();
  const fileId = document.getElementById('comment-file-id').value;
  const comment = document.getElementById('input-comment-text').value.trim();

  if (!comment) return;

  try {
    const res = await fetch(apiUrl(`/api/files/${fileId}/comment`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ comment })
    });
    const data = await res.json();
    if (data.success) {
      showToast('Location note saved');
      closeModal('modal-comment');
      lastSeenVersion = null;
      await loadFiles();
      checkSyncStatus();
    } else {
      showToast(data.error || 'Failed to save note', 'error');
    }
  } catch (err) {
    console.error('Comment error:', err);
    showToast('Failed to save comment', 'error');
  }
}

// ----------------------------------------------------
// FILE HISTORY WORKFLOW
// ----------------------------------------------------
async function openHistoryModal(fileId) {
  try {
    const res = await fetch(apiUrl(`/api/files/${fileId}`), { cache: 'no-store' });
    const data = await res.json();
    if (!data.success) {
      showToast('Could not load history', 'error');
      return;
    }

    const { file, history } = data;
    document.getElementById('history-file-title').textContent = `${file.reference_no} • ${file.name} (${file.farm_name || 'N/A'})`;

    const container = document.getElementById('history-list-container');
    if (!history || history.length === 0) {
      container.innerHTML = '<p style="color:#64748b; text-align:center; padding:1.5rem;">No movement history recorded.</p>';
    } else {
      const actionLabels = {
        created: '✨ File Registered',
        given_out: '📤 Given Out',
        transferred: '🔄 Transferred Custody',
        custody_updated: '✏️ Custody Updated',
        returned: '📥 Returned to Cabinet',
        comment: '💬 Location Note'
      };

      const actionIcons = {
        given_out: '📤',
        transferred: '🔄',
        custody_updated: '✏️',
        returned: '📥',
        created: '✨',
        comment: '💬'
      };

      container.innerHTML = history.map(h => `
        <div class="history-item">
          <div class="history-icon">${actionIcons[h.action_type] || '💬'}</div>
          <div class="history-body">
            <div class="history-head">
              <span class="history-action">${actionLabels[h.action_type] || h.action_type}</span>
              <span class="history-time">${escapeHtml(h.timestamp)}</span>
            </div>
            ${h.person_name ? `<div style="font-weight:600; color:#0f172a; margin-bottom:2px;">Person / Officer: ${escapeHtml(h.person_name)}</div>` : ''}
            <div class="history-comment">${escapeHtml(h.comment || '')}</div>
          </div>
        </div>
      `).join('');
    }

    openModal('modal-history');
  } catch (err) {
    console.error('History error:', err);
    showToast('Error loading history', 'error');
  }
}

// ----------------------------------------------------
// ADD NEW FILE WORKFLOW
// ----------------------------------------------------
async function handleAddFileSubmit(e) {
  e.preventDefault();
  const reference_no = document.getElementById('new-ref').value.trim();
  const name = document.getElementById('new-name').value.trim();
  const farm_name = document.getElementById('new-farm').value.trim();
  const district = document.getElementById('new-district').value.trim();
  const cabinet = document.getElementById('new-cabinet').value;
  const shelf = document.getElementById('new-shelf').value.trim();
  const location_comment = document.getElementById('new-comment').value.trim();

  try {
    const res = await fetch(apiUrl('/api/files'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reference_no, name, farm_name, district, cabinet, shelf, location_comment })
    });
    const data = await res.json();
    if (data.success) {
      showToast(`File ${reference_no} added!`);
      closeModal('modal-add-file');
      document.getElementById('form-add-file').reset();
      lastSeenVersion = null;
      await loadStats();
      await loadFiles();
      checkSyncStatus();
    } else {
      showToast(data.error || 'Failed to add file', 'error');
    }
  } catch (err) {
    console.error('Add file error:', err);
    showToast('Failed to create file', 'error');
  }
}

// ----------------------------------------------------
// IMPORT SPREADSHEET (EXCEL / CSV / GOOGLE SHEETS)
// ----------------------------------------------------
async function handleImportUploadSubmit(e) {
  e.preventDefault();
  const fileInput = document.getElementById('import-file-input');
  if (!fileInput.files.length) {
    showToast('Please choose an Excel (.xlsx) or CSV file first', 'error');
    return;
  }

  const cabinet = document.getElementById('import-cabinet-select').value;
  const shelf = document.getElementById('import-shelf-select').value;

  const formData = new FormData();
  formData.append('spreadsheet', fileInput.files[0]);
  formData.append('cabinet', cabinet);
  formData.append('shelf', shelf);

  const btn = document.getElementById('btn-start-import');
  btn.disabled = true;
  btn.textContent = 'Importing records...';

  try {
    const res = await fetch(apiUrl('/api/import/file'), {
      method: 'POST',
      body: formData
    });
    const data = await res.json();
    if (data.success) {
      showToast(data.message);
      closeModal('modal-import');
      fileInput.value = '';
      document.getElementById('import-file-name').textContent = '';
      lastSeenVersion = null;
      await loadStats();
      await loadFiles();
      checkSyncStatus();
    } else {
      showToast(data.error || 'Import failed', 'error');
    }
  } catch (err) {
    console.error('Import upload error:', err);
    showToast('Error uploading file', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Upload & Import Records';
  }
}

async function handleImportGSheetSubmit(e) {
  e.preventDefault();
  const url = document.getElementById('gsheet-link').value.trim();
  const cabinet = document.getElementById('import-cabinet-select').value;
  const shelf = document.getElementById('import-shelf-select').value;

  const btn = document.getElementById('btn-fetch-gsheet');
  btn.disabled = true;
  btn.textContent = 'Connecting to Google Sheets...';

  try {
    const res = await fetch(apiUrl('/api/import/googlesheet'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, cabinet, shelf })
    });
    const data = await res.json();
    if (data.success) {
      showToast(data.message);
      closeModal('modal-import');
      lastSeenVersion = null;
      await loadStats();
      await loadFiles();
      checkSyncStatus();
    } else {
      showToast(data.error || 'Google Sheet import failed', 'error');
      alert('⚠️ Google Sheet Access Blocked:\n\n' + data.error + '\n\nEasiest Solution: Open your Google Sheet, click File > Download > Microsoft Excel (.xlsx), then use the "Upload & Import Records" option in this modal!');
    }
  } catch (err) {
    console.error('Google sheet import error:', err);
    showToast('Error fetching sheet', 'error');
    alert('Could not connect to Google Sheet. Please check your internet connection or download the file as Excel (.xlsx) and upload it directly.');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Import from Google Sheets Link';
  }
}

// ----------------------------------------------------
// UI HELPERS
// ----------------------------------------------------
function openModal(id) {
  const el = document.getElementById(id);
  if (el) el.style.display = 'flex';
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.style.display = 'none';
}

function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `
    <span>${type === 'success' ? '✓' : '⚠️'}</span>
    <span>${escapeHtml(message)}</span>
  `;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(6px)';
    toast.style.transition = 'all 180ms ease';
    setTimeout(() => toast.remove(), 200);
  }, 2800);
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
