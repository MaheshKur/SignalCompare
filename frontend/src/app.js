import { createHomePage } from './templates/home.js';
import { createProjectsPage } from './templates/projects.js';
import { createComparePage } from './templates/compare.js';
import { createHistoryPage } from './templates/history.js';

import { createSignalSearch } from './features/signals.js';
import { createProjectActions } from './features/projectActions.js';
import { createWorkbookExporter } from './features/workbookExport.js';
import { bindAppEvents } from './controllers/events.js';
import { getAll, saveRecord, removeRecord, initializeBackendStorage, getFileRecords, saveComparison, searchSignals as searchBackendSignals, updateWorkflowStatus, exportSignals } from './data/storage.js';
import { parseWorkbook, normalizeHeader, buildComparison } from './features/workbooks.js';

const state = {
  projects: [], files: [], activeProjectId: null, page: 'home', selectedIds: [],
  comparisonFiles: [], comparison: null, comparisonSources: null, expandedHistoryId: null, expandedKey: null, search: '', historySearch: '', resultFilter: 'all', historyResultFilter: 'all', history: [], nameDialog: null, editDialog: null, uploadDialog: null, notice: '', busy: false, animateResults: false,
  signalAllProjects: true, signalProjectIds: [], signalAllFiles: true, signalFileIds: [], signalQuery: '', signalColumn: '', signalLookup: null, signalLookupError: '', signalLoading: false, selectedSignalKeys: [], comparisonId: null,
};

const icon = (name, size = 17) => `<i data-lucide="${name}" width="${size}" height="${size}"></i>`;
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const makeId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const normalize = (value) => String(value ?? '').trim().toLocaleLowerCase();
const displayValue = (value) => value === null || value === undefined || value === '' ? '—' : value instanceof Date ? value.toLocaleDateString() : String(value);
const formatSize = (bytes) => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

function navigate(page, projectId = null) {
  const url = new URL(window.location.href);
  url.searchParams.set('page', page);
  if (projectId) url.searchParams.set('project', projectId);
  else url.searchParams.delete('project');
  if (url.href !== window.location.href) window.history.pushState(null, '', url);
  applyRoute();
  render();
}
function applyRoute() {
  const params = new URLSearchParams(window.location.search);
  const requestedPage = params.get('page');
  state.page = ['home', 'projects', 'compare', 'history'].includes(requestedPage) ? requestedPage : 'home';
  const projectId = params.get('project');
  const project = state.projects.find((item) => item.id === projectId);
  state.activeProjectId = state.page === 'projects' ? project?.id ?? null : null;
  if (state.page === 'compare') state.selectedIds = project ? projectFiles(project.id).map((file) => file.id) : [];
}

function getSources() {
  const stored = state.files.filter((file) => state.selectedIds.includes(file.id)).map((file) => ({
    id: file.id,
    label: `${state.projects.find((project) => project.id === file.projectId)?.name ?? 'Project'} · ${file.name}`,
    file,
  }));
  return [...stored, ...state.comparisonFiles.map((file) => ({ id: file.id, label: `${file.name} · browser upload`, file }))];
}
function activeProject() { return state.projects.find((project) => project.id === state.activeProjectId) ?? null; }
function projectFiles(projectId) { return state.files.filter((file) => file.projectId === projectId); }
function statusClass(status) { return status === 'Different' ? 'status-different' : status === 'Missing' ? 'status-missing' : 'status-match'; }
function statusTag(status) { return `<span class="status-tag ${statusClass(status)}"><i></i>${status}</span>`; }
function clusterNameValue(record) {
  const field = Object.keys(record?.values ?? {}).find((header) => normalizeHeader(header) === 'CLUSTERNAME');
  return displayValue(field ? record.values[field] : '');
}
function filterComparisonRows(rows, filter) {
  if (filter === 'differences') return rows.filter((row) => row.differentFields.length > 0);
  if (filter === 'matches') return rows.filter((row) => row.statuses.every((status) => status === 'Match'));
  if (filter === 'missing') return rows.filter((row) => row.statuses.includes('Missing'));
  return rows;
}

const signalSearch = createSignalSearch({ state, normalizeHeader, normalize, escapeHtml, icon, statusTag, displayValue, projectFiles, render, searchStoredSignals: searchBackendSignals, saveWorkflowStatus: updateWorkflowStatus, exportSignalRecords: exportSignals });
const homePage = createHomePage({ state, icon, escapeHtml, displayValue, normalizeHeader, statusTag, projectFiles, ...signalSearch });
signalSearch.setLookupRenderer(homePage.renderSignalLookup);
const projectsPage = createProjectsPage({ state, activeProject, projectFiles, icon, escapeHtml, formatSize });
const comparePage = createComparePage({ state, getSources, projectFiles, filterComparisonRows, normalizeHeader, normalize, icon, escapeHtml, displayValue, clusterNameValue, statusTag });
const historyPage = createHistoryPage({ state, icon, escapeHtml, normalizeHeader, filterComparisonRows, normalize, displayValue, clusterNameValue, statusTag });
function renderSidebar() {
  return `<aside class="sidebar">
    <a class="brand" href="?page=home" data-action="home" aria-label="signalsCompare logo"><svg class="brand-lockup" viewBox="0 0 240 40" role="img" aria-label="CompareSignals"><rect x="4" y="7" width="43" height="41" rx="10" fill="#b7f04a"/><path d="M11 29 H18 L23 16 L29 40 L34 29 H41" fill="none" stroke="#20251f" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/><text x="55" y="38" fill="#f2f5ed" font-family="Arial, sans-serif" font-size="23" font-weight="700" textLength="171" lengthAdjust="spacingAndGlyphs">Compare<tspan fill="#b7f04a">Signals</tspan></text></svg></a>
    <div class="workspace-label">WORKSPACE</div>
    <nav class="primary-nav" aria-label="Main navigation">
      <button class="nav-link ${state.page === 'home' ? 'active' : ''}" data-action="home">${icon('house')} Home</button>
      <button class="nav-link ${state.page === 'projects' ? 'active' : ''}" data-action="show-projects">${icon('layout-grid')} Projects <span class="nav-count">${state.projects.length}</span></button>
      <button class="nav-link ${state.page === 'compare' ? 'active' : ''}" data-action="show-compare">${icon('arrow-left-right')} Compare</button>
      <button class="nav-link ${state.page === 'history' ? 'active' : ''}" data-action="show-history">${icon('history')} History <span class="nav-count">${state.history.length}</span></button>
    </nav>
    <div class="sidebar-section-heading"><span>PROJECTS</span><button class="icon-button tiny" title="Create project" aria-label="Create project" data-action="new-project">${icon('plus', 15)}</button></div>
    <div class="project-nav-list">${state.projects.map((project) => `<button class="project-nav-item ${state.activeProjectId === project.id && state.page === 'projects' ? 'selected' : ''}" data-action="select-project" data-id="${escapeHtml(project.id)}"><span class="project-dot"></span><span class="project-nav-name">${escapeHtml(project.name)}</span><span class="project-nav-count">${projectFiles(project.id).length}</span></button>`).join('') || '<p class="sidebar-empty">Projects you create will appear here.</p>'}</div>
    <div class="sidebar-bottom"><div class="storage-indicator"><span class="storage-light"></span> Saved on this computer</div><button class="help-link" data-action="about">${icon('circle-help', 15)} About comparison</button></div>
  </aside>`;
}

function renderDialog() {
  return `<div class="modal-backdrop" data-action="dismiss-modal"><form class="project-modal" id="project-form"><button type="button" class="modal-close icon-button" aria-label="Close" data-action="close-modal">${icon('x', 17)}</button><span class="modal-icon">${icon('folder-plus', 21)}</span><p class="eyebrow">NEW PROJECT FOLDER</p><h2>Create a project</h2><p class="modal-copy">Give this set of PCM workbooks a name your team will recognize.</p><label class="field-label" for="project-name">Project name</label><input id="project-name" autofocus maxlength="60" placeholder="e.g. Platform Alpha" required><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-modal">Cancel</button><button type="submit" class="button button-primary">${icon('plus', 16)} Create project</button></div></form></div>`;
}

function renderEditDialog() {
  const dialog = state.editDialog;
  if (!dialog) return '';
  if (dialog.kind === 'project') {
    return `<div class="modal-backdrop" data-action="dismiss-edit-dialog"><form class="project-modal" id="edit-form" data-kind="project" data-id="${escapeHtml(dialog.project.id)}"><button type="button" class="modal-close icon-button" aria-label="Close" data-action="close-edit-dialog">${icon('x', 17)}</button><span class="modal-icon">${icon('pencil', 21)}</span><p class="eyebrow">PROJECT DETAILS</p><h2>Rename project</h2><label class="field-label" for="edit-project-name">Project name</label><input id="edit-project-name" name="projectName" maxlength="60" value="${escapeHtml(dialog.project.name)}" required autofocus><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-edit-dialog">Cancel</button><button type="submit" class="button button-primary">Save changes</button></div></form></div>`;
  }
  if (dialog.kind === 'file-name') {
    return `<div class="modal-backdrop" data-action="dismiss-edit-dialog"><form class="project-modal" id="edit-form" data-kind="file-name" data-id="${escapeHtml(dialog.file.id)}"><button type="button" class="modal-close icon-button" aria-label="Close" data-action="close-edit-dialog">${icon('x', 17)}</button><span class="modal-icon">${icon('pencil', 21)}</span><p class="eyebrow">MAPPING SHEET NAME</p><h2>Rename mapping sheet</h2><p class="modal-copy">The NCR version will remain unchanged.</p><label class="field-label" for="edit-file-name">Mapping sheet filename</label><input id="edit-file-name" name="fileName" maxlength="255" value="${escapeHtml(dialog.file.name)}" required autofocus><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-edit-dialog">Cancel</button><button type="submit" class="button button-primary">Save name</button></div></form></div>`;
  }
  if (dialog.kind === 'file-version') {
    return `<div class="modal-backdrop" data-action="dismiss-edit-dialog"><form class="project-modal" id="edit-form" data-kind="file-version" data-id="${escapeHtml(dialog.file.id)}"><button type="button" class="modal-close icon-button" aria-label="Close" data-action="close-edit-dialog">${icon('x', 17)}</button><span class="modal-icon">${icon('tag', 21)}</span><p class="eyebrow">MAPPING SHEET VERSION</p><h2>Change NCR version</h2><p class="modal-copy">The mapping sheet filename will remain unchanged.</p><label class="field-label" for="edit-ncr-version">NCR Version</label><input id="edit-ncr-version" name="ncrVersion" maxlength="100" value="${escapeHtml(dialog.file.ncrVersion)}" required autofocus><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-edit-dialog">Cancel</button><button type="submit" class="button button-primary">Save version</button></div></form></div>`;
  }
  if (dialog.kind === 'history') {
    return `<div class="modal-backdrop" data-action="dismiss-edit-dialog"><form class="project-modal history-edit-modal" id="edit-form" data-kind="history" data-id="${escapeHtml(dialog.entry.id)}"><button type="button" class="modal-close icon-button" aria-label="Close" data-action="close-edit-dialog">${icon('x', 17)}</button><span class="modal-icon">${icon('pencil', 21)}</span><p class="eyebrow">SAVED COMPARISON</p><h2>Edit source details</h2><p class="modal-copy">These edits apply to this saved comparison snapshot.</p>${dialog.entry.sources.map((source, index) => `<div class="history-edit-source"><strong>Workbook ${index + 1}</strong><label class="field-label" for="history-project-${index}">Project name</label><input id="history-project-${index}" name="projectName-${index}" maxlength="60" value="${escapeHtml(source.projectName ?? '')}" required><label class="field-label" for="history-file-${index}">Mapping sheet name</label><input id="history-file-${index}" name="fileName-${index}" maxlength="255" value="${escapeHtml(source.file?.name ?? '')}" required><label class="field-label" for="history-ncr-${index}">NCR Version</label><input id="history-ncr-${index}" name="ncrVersion-${index}" maxlength="100" value="${escapeHtml(source.file?.ncrVersion ?? '')}" required></div>`).join('')}<div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-edit-dialog">Cancel</button><button type="submit" class="button button-primary">Save changes</button></div></form></div>`;
  }
  return '';
}

function renderNameDialog() {
  const isSave = state.nameDialog?.kind === 'save';
  return `<div class="modal-backdrop" data-action="dismiss-name-dialog"><form class="project-modal name-modal" id="name-form"><button type="button" class="modal-close icon-button" aria-label="Close" data-action="close-name-dialog">${icon('x', 17)}</button><span class="modal-icon">${icon(isSave ? 'bookmark-plus' : 'file-down', 21)}</span><p class="eyebrow">${isSave ? 'COMPARISON HISTORY' : 'EXCEL EXPORT'}</p><h2>${isSave ? 'Save comparison' : 'Name your export'}</h2><p class="modal-copy">${isSave ? 'Save this result snapshot in your local comparison history.' : 'Choose the filename for your exported workbook.'}</p><label class="field-label" for="artifact-name">${isSave ? 'Comparison name' : 'Workbook filename'}</label><input id="artifact-name" name="artifactName" autofocus maxlength="100" value="${escapeHtml(state.nameDialog.suggestedName)}" required><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-name-dialog">Cancel</button><button type="submit" class="button button-primary">${icon(isSave ? 'bookmark-check' : 'download', 15)} ${isSave ? 'Save comparison' : 'Export workbook'}</button></div></form></div>`;
}

function renderUploadDialog() {
  return `<div class="modal-backdrop" data-action="dismiss-upload-dialog"><form class="project-modal name-modal" id="upload-form"><button type="button" class="modal-close icon-button" aria-label="Close" data-action="close-upload-dialog">${icon('x', 17)}</button><span class="modal-icon">${icon('file-spreadsheet', 21)}</span><p class="eyebrow">MAPPING SHEET DETAILS</p><h2>Enter NCR version</h2><p class="modal-copy">This version will be assigned to every mapping sheet in this upload.</p><label class="field-label" for="ncr-version">NCR Version</label><input id="ncr-version" name="ncrVersion" autofocus maxlength="100" required><div class="modal-actions"><button type="button" class="button button-secondary" data-action="close-upload-dialog">Cancel</button><button type="submit" class="button button-primary">Continue upload</button></div></form></div>`;
}

function render() {
  const root = document.getElementById('root');
  const pageTitle = state.page === 'home' ? 'Home' : state.page === 'projects' ? 'Projects' : state.page === 'history' ? 'History' : 'Compare workbooks';
  const pageContent = state.page === 'home' ? homePage.renderHomePage() : state.page === 'projects' ? projectsPage.renderProjectPage() : state.page === 'history' ? historyPage.renderHistoryPage() : comparePage.renderComparePage();
  root.innerHTML = `<div class="app-shell">${renderSidebar()}<main class="main-area page-${state.page}"><header class="topbar"><div class="breadcrumbs"><span>Signal Compare</span>${icon('chevron-right', 14)}<strong>${pageTitle}</strong></div><div class="topbar-right"><span class="save-state"><span class="save-dot"></span> Local workspace</span><button class="avatar" title="Signal Compare local workspace">SC</button></div></header>${pageContent}</main>${state.dialog ? renderDialog() : ''}${state.nameDialog ? renderNameDialog() : ''}${state.editDialog ? renderEditDialog() : ''}${state.uploadDialog ? renderUploadDialog() : ''}${state.notice ? `<div class="toast" role="status"><span class="toast-mark">${icon('check', 14)}</span><span>${escapeHtml(state.notice)}</span><button class="icon-button tiny" aria-label="Dismiss" data-action="dismiss-notice">${icon('x', 14)}</button></div>` : ''}</div>`;
  addHistoryNcrColumns(root);
  if (window.lucide?.createIcons) window.lucide.createIcons({ attrs: { 'stroke-width': 1.8 } });
}

function addHistoryNcrColumns(root) {
  if (state.page !== 'history') return;
  const entry = state.history.find((item) => item.id === state.expandedHistoryId);
  const sources = entry?.sources ?? [];
  const table = root.querySelector('.history-detail .comparison-table');
  const header = table?.tHead?.rows[0];
  if (!header || !sources.length || header.querySelector('[data-ncr-version]')) return;
  const firstSourceColumn = header.cells.length - sources.length * 2;
  sources.forEach((source, index) => {
    const column = firstSourceColumn + index * 3 + 1;
    const cell = document.createElement('th');
    cell.className = 'cluster-result-head';
    cell.dataset.ncrVersion = '';
    cell.textContent = 'NCR Version';
    header.insertBefore(cell, header.cells[column]);
  });
  table.tBodies[0]?.querySelectorAll('tr').forEach((row) => {
    if (row.classList.contains('signal-row')) {
      sources.forEach((source, index) => {
        const cell = document.createElement('td');
        cell.textContent = source.file?.ncrVersion || '—';
        const column = firstSourceColumn + index * 3 + 1;
        row.insertBefore(cell, row.cells[column]);
      });
    } else {
      row.querySelectorAll('td[colspan]').forEach((cell) => { cell.colSpan += sources.length; });
    }
  });
}

function notify(message) {
  state.notice = message;
  render();
  window.clearTimeout(notify.timeout);
  notify.timeout = window.setTimeout(() => { state.notice = ''; render(); }, 5000);
}

function beginExport(comparison, sources, filter, suggestedName) {
  state.nameDialog = { kind: 'export', comparison, sources, filter, suggestedName };
  render();
  document.getElementById('artifact-name')?.focus();
}

const projectActions = createProjectActions({ state, makeId, saveRecord, removeRecord, normalize, parseWorkbook, activeProject, projectFiles, render, notify, navigate });
const { exportWorkbook } = createWorkbookExporter({ state, normalizeHeader, normalize, filterComparisonRows });

async function load() {
  try {
    await initializeBackendStorage();
    const [projects, files, history] = await Promise.all([getAll('projects'), getAll('files'), getAll('history')]);
    state.projects = projects.sort((a, b) => a.name.localeCompare(b.name));
    state.files = files.sort((a, b) => a.name.localeCompare(b.name));
    state.history = history.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    applyRoute();
  } catch (error) {
    state.notice = `The signal backend could not be opened: ${error.message || 'Check that the local server is running.'}`;
  }
  render();
}

window.addEventListener('popstate', () => {
  applyRoute();
  render();
});
bindAppEvents({ state, render, notify, navigate, ...projectActions, projectFiles, getSources, getFileRecords, saveComparison, buildComparison, beginExport, removeRecord, ...signalSearch, exportWorkbook, makeId, saveRecord, load });