import { getAccessToken, initializeAuthentication } from './auth.js';

const API_BASE = '/api/v1';
const LEGACY_DB_NAME = 'signal-atlas-db';
const LEGACY_DB_VERSION = 2;
const IMPORT_BATCH_SIZE = 500;

function openLegacyDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(LEGACY_DB_NAME, LEGACY_DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains('projects')) database.createObjectStore('projects', { keyPath: 'id' });
      if (!database.objectStoreNames.contains('files')) {
        const files = database.createObjectStore('files', { keyPath: 'id' });
        files.createIndex('projectId', 'projectId', { unique: false });
      }
      if (!database.objectStoreNames.contains('history')) database.createObjectStore('history', { keyPath: 'id' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getLegacyRecords(storeName) {
  const database = await openLegacyDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, 'readonly');
    const request = transaction.objectStore(storeName).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    transaction.oncomplete = () => database.close();
    transaction.onerror = () => reject(transaction.error);
  });
}

async function request(path, options = {}) {
  const accessToken = await getAccessToken();
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...options.headers,
    },
  });
  if (!response.ok) {
    let message = `Backend request failed (${response.status}).`;
    try {
      const error = await response.json();
      if (error.error) message = error.error;
    } catch {
      // Keep the HTTP status message when the server does not return JSON.
    }
    throw new Error(message);
  }
  return response;
}

async function requestJson(path, options) {
  const response = await request(path, options);
  return response.json();
}

export async function initializeBackendStorage() {
  const auth = await initializeAuthentication();
  if (auth.enabled) return;
  const migrationKey = 'pcm-backend-migration-v1';
  if (localStorage.getItem(migrationKey) === 'complete') return;
  const [projects, files, history] = await Promise.all([
    getLegacyRecords('projects'),
    getLegacyRecords('files'),
    getLegacyRecords('history'),
  ]);
  if (!projects.length && !files.length && !history.length) {
    localStorage.setItem(migrationKey, 'complete');
    return;
  }
  for (const project of projects) await saveRecord('projects', project);
  for (const file of files) await saveRecord('files', file);
  for (const entry of history) await saveRecord('history', entry);
  localStorage.setItem(migrationKey, 'complete');
}

export function getAll(storeName) {
  if (storeName === 'projects') return requestJson('/projects');
  if (storeName === 'files') return requestJson('/files');
  if (storeName === 'history') return requestJson('/history');
  throw new Error(`Unknown storage collection: ${storeName}`);
}

export async function saveRecord(storeName, record) {
  const id = encodeURIComponent(record.id);
  if (storeName === 'files') {
    const { records = [], ...metadata } = record;
    const saved = await requestJson(`/files/${id}`, {
      method: 'PUT',
      body: JSON.stringify(metadata),
    });
    try {
      for (let offset = 0; offset < records.length; offset += IMPORT_BATCH_SIZE) {
        await requestJson(`/files/${id}/records`, {
          method: 'POST',
          body: JSON.stringify({
            offset,
            replace: offset === 0,
            records: records.slice(offset, offset + IMPORT_BATCH_SIZE),
          }),
        });
      }
    } catch (error) {
      try {
        await removeRecord('files', record.id);
      } catch (cleanupError) {
        throw new Error(`Signal import failed: ${error.message}. The partial mapping sheet also could not be removed: ${cleanupError.message}`);
      }
      throw new Error(`Mapping sheet import failed and its partial backend data was removed: ${error.message}`);
    }
    return saved;
  }
  if (storeName === 'projects' || storeName === 'history') {
    return requestJson(`/${storeName}/${id}`, {
      method: 'PUT',
      body: JSON.stringify(record),
    });
  }
  throw new Error(`Unknown storage collection: ${storeName}`);
}

export function removeRecord(storeName, id) {
  if (!['projects', 'files', 'history'].includes(storeName)) {
    throw new Error(`Unknown storage collection: ${storeName}`);
  }
  return requestJson(`/${storeName}/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function getFileRecords(fileId) {
  const records = [];
  let offset = 0;
  let total = 0;
  do {
    const page = await requestJson(`/files/${encodeURIComponent(fileId)}/records?limit=${IMPORT_BATCH_SIZE}&offset=${offset}`);
    if (!page.items.length && offset < page.total) {
      throw new Error('The backend returned an incomplete signal page.');
    }
    records.push(...page.items);
    total = page.total;
    offset += page.items.length;
  } while (offset < total);
  return records.map(({ signal, values }) => ({ signal, values }));
}

export function searchSignals(options) {
  return requestJson('/signals/search', {
    method: 'POST',
    body: JSON.stringify(options),
  });
}

export function updateWorkflowStatus(signal, status, note = '') {
  return requestJson('/signals/workflow-status', {
    method: 'POST',
    body: JSON.stringify({ signal, status, note }),
  });
}

export async function exportSignals(signalKeys, format = 'json') {
  return request('/signals/export', {
    method: 'POST',
    body: JSON.stringify({ signalKeys, format }),
  });
}

export async function saveComparison(id, sources, comparison) {
  const storedSources = sources.map((source) => ({
    id: source.id,
    label: source.label,
    projectName: source.projectName,
    file: {
      id: source.file.id,
      projectId: source.file.projectId,
      name: source.file.name,
      ncrVersion: source.file.ncrVersion ?? '',
    },
  }));
  await requestJson('/comparisons', {
    method: 'POST',
    body: JSON.stringify({
      id,
      name: `PCM comparison ${new Date().toISOString()}`,
      createdAt: new Date().toISOString(),
      sources: storedSources,
      fields: comparison.fields,
      summary: {
        differences: comparison.differences,
        missing: comparison.missing,
        matches: comparison.matches,
        rowCount: comparison.rows.length,
      },
    }),
  });
  for (let offset = 0; offset < comparison.rows.length; offset += IMPORT_BATCH_SIZE) {
    await requestJson(`/comparisons/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify({ rows: comparison.rows.slice(offset, offset + IMPORT_BATCH_SIZE) }),
    });
  }
}
