export function createSignalSearch(deps) {
  const { state, normalizeHeader, normalize, escapeHtml, icon, statusTag, displayValue, projectFiles, render, searchStoredSignals, saveWorkflowStatus, exportSignalRecords } = deps;
  let renderSignalLookup = () => '';
  const setLookupRenderer = (renderer) => { renderSignalLookup = renderer; };
function signalLookupAvailableFiles() {
  const projectIds = new Set(state.signalAllProjects ? state.projects.map((project) => project.id) : state.signalProjectIds);
  return state.files.filter((file) => projectIds.has(file.projectId));
}
function signalLookupFiles() {
  const files = signalLookupAvailableFiles();
  return state.signalAllFiles ? files : files.filter((file) => state.signalFileIds.includes(file.id));
}
function signalProjectFilterLabel() {
  if (state.signalAllProjects) return 'All projects';
  return state.signalProjectIds.length ? `${state.signalProjectIds.length} project${state.signalProjectIds.length === 1 ? '' : 's'} selected` : 'No projects selected';
}
function signalFileFilterLabel() {
  if (state.signalAllFiles) return 'All mapping sheets';
  return state.signalFileIds.length ? `${state.signalFileIds.length} sheet${state.signalFileIds.length === 1 ? '' : 's'} selected` : 'No sheets selected';
}
function signalLookupColumns() {
  return [...new Set(signalLookupFiles().flatMap((file) => {
    const headers = (file.headers ?? []).map((header) => String(header ?? '').trim()).filter(Boolean);
    const start = headers.findIndex((header) => normalizeHeader(header) === 'NETWORKSIGNALNAME');
    const end = headers.findIndex((header, index) => index >= start && normalizeHeader(header).startsWith('OFFSET'));
    if (start >= 0 && end >= start) return headers.slice(start, end + 1);
    return headers;
  }))];
}
function selectedSignalColumn() {
  const columns = signalLookupColumns();
  return state.signalColumn && columns.includes(state.signalColumn) ? state.signalColumn : '';
}
function renderSignalProjectOptions() {
  return `<label class="signal-multi-option signal-multi-all"><input type="checkbox" data-action="signal-all-projects" ${state.signalAllProjects ? 'checked' : ''}><span>All projects</span><small>${state.projects.length}</small></label>${state.projects.map((project) => `<label class="signal-multi-option"><input type="checkbox" data-action="signal-project-option" data-id="${escapeHtml(project.id)}" ${state.signalAllProjects || state.signalProjectIds.includes(project.id) ? 'checked' : ''}><span title="${escapeHtml(project.name)}">${escapeHtml(project.name)}</span><small>${projectFiles(project.id).length} sheets</small></label>`).join('')}`;
}
function renderSignalFileOptions() {
  const files = signalLookupAvailableFiles();
  const selectedIds = new Set(state.signalAllFiles ? files.map((file) => file.id) : state.signalFileIds);
  const groups = state.projects.map((project) => {
    const projectFilesInScope = files.filter((file) => file.projectId === project.id);
    if (!projectFilesInScope.length) return '';
    const allSelected = projectFilesInScope.every((file) => selectedIds.has(file.id));
    return `<fieldset class="signal-sheet-group"><legend>${escapeHtml(project.name)}</legend><label class="signal-multi-option signal-group-all"><input type="checkbox" data-action="signal-project-files" data-id="${escapeHtml(project.id)}" ${allSelected ? 'checked' : ''}><span>All sheets in project</span></label>${projectFilesInScope.map((file) => `<label class="signal-multi-option"><input type="checkbox" data-action="signal-file-option" data-id="${escapeHtml(file.id)}" ${selectedIds.has(file.id) ? 'checked' : ''}><span title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</span></label>`).join('')}</fieldset>`;
  }).join('');
  return `<label class="signal-multi-option signal-multi-all"><input type="checkbox" data-action="signal-all-files" ${state.signalAllFiles ? 'checked' : ''} ${files.length ? '' : 'disabled'}><span>All mapping sheets</span><small>${files.length}</small></label>${groups || '<p class="signal-multi-empty">Select a project with mapping sheets.</p>'}`;
}
function refreshSignalLookupControls({ refreshFiles = false } = {}) {
  const projectSummary = document.querySelector('#signal-project-filter-summary');
  const fileSummary = document.querySelector('#signal-file-filter-summary');
  const projectIds = new Set(state.signalAllProjects ? state.projects.map((project) => project.id) : state.signalProjectIds);
  document.querySelectorAll('[data-action="signal-all-projects"]').forEach((input) => { input.checked = state.signalAllProjects; });
  document.querySelectorAll('[data-action="signal-project-option"]').forEach((input) => { input.checked = projectIds.has(input.dataset.id); });
  if (projectSummary) projectSummary.innerHTML = `<span>${escapeHtml(signalProjectFilterLabel())}</span>${icon('chevron-down', 14)}`;
  if (fileSummary) fileSummary.innerHTML = `<span>${escapeHtml(signalFileFilterLabel())}</span>${icon('chevron-down', 14)}`;
  const columnSelect = document.querySelector('#signal-column');
  if (columnSelect) {
    const selectedColumn = selectedSignalColumn();
    columnSelect.innerHTML = `<option value="" ${selectedColumn ? '' : 'selected'} disabled>Choose a Parameter</option>${signalLookupColumns().map((header) => `<option value="${escapeHtml(header)}" ${selectedColumn === header ? 'selected' : ''}>${escapeHtml(header)}</option>`).join('')}`;
  }
  if (refreshFiles) {
    const fileOptions = document.querySelector('#signal-file-filter-options');
    if (fileOptions) fileOptions.innerHTML = renderSignalFileOptions();
  } else {
    const fileOptions = document.querySelector('#signal-file-filter-options');
    const availableFiles = signalLookupAvailableFiles();
    const selectedIds = new Set(state.signalAllFiles ? availableFiles.map((file) => file.id) : state.signalFileIds);
    fileOptions?.querySelectorAll('[data-action="signal-all-files"]').forEach((input) => { input.checked = state.signalAllFiles; });
    fileOptions?.querySelectorAll('[data-action="signal-file-option"]').forEach((input) => { input.checked = selectedIds.has(input.dataset.id); });
    fileOptions?.querySelectorAll('[data-action="signal-project-files"]').forEach((input) => {
      const groupFiles = availableFiles.filter((file) => file.projectId === input.dataset.id);
      input.checked = groupFiles.length > 0 && groupFiles.every((file) => selectedIds.has(file.id));
    });
  }
  const output = document.querySelector('#signal-lookup-output');
  if (output) output.innerHTML = renderSignalLookup();
  if (window.lucide?.createIcons) window.lucide.createIcons({ attrs: { 'stroke-width': 1.8 } });
}
async function searchSignals({ append = false } = {}) {
  const query = normalize(state.signalQuery);
  if (!query) {
    state.signalLookup = null;
    state.signalLookupError = 'Enter a value to search.';
    render();
    return;
  }
  const sources = signalLookupFiles().map((file) => ({
    id: file.id,
    label: `${state.projects.find((project) => project.id === file.projectId)?.name ?? 'Project'} · ${file.name}`,
    projectName: state.projects.find((project) => project.id === file.projectId)?.name ?? 'Project',
    file,
  }));
  if (!sources.length) {
    state.signalLookup = null;
    state.signalLookupError = 'No mapping sheets are available for this selection.';
    render();
    return;
  }
  try {
    const column = selectedSignalColumn();
    if (!column) throw new Error('Choose a column before searching.');
    state.signalColumn = column;
    state.signalLoading = true;
    if (!append) {
      state.signalLookup = null;
      state.signalLookupError = '';
    }
    render();
    const previousRows = append ? state.signalLookup?.rows ?? [] : [];
    const result = await searchStoredSignals({
      query: state.signalQuery.trim(),
      column,
      projectIds: state.signalAllProjects ? [] : state.signalProjectIds,
      fileIds: sources.map((source) => source.id),
      limit: 100,
      offset: previousRows.length,
    });
    state.signalLookup = { ...result, rows: [...previousRows, ...result.rows] };
    state.signalLookupError = result.total ? '' : `No value matching “${state.signalQuery.trim()}” was found in “${column}”.`;
  } catch (error) {
    state.signalLookup = null;
    state.signalLookupError = error.message || 'The selected mapping sheets could not be searched.';
  } finally {
    state.signalLoading = false;
  }
  render();
}

async function setSignalWorkflowStatus(signal, status) {
  const saved = await saveWorkflowStatus(signal, status);
  const signalKey = saved.signalKey;
  state.signalLookup?.rows.forEach((row) => row.records.forEach((record) => {
    if (record?.signalKey === signalKey) record.workflowStatus = saved.status;
  }));
  render();
}

async function exportSelectedSignals(format) {
  const keys = state.selectedSignalKeys;
  if (!keys.length) throw new Error('Select at least one signal to export.');
  const response = await exportSignalRecords(keys, format === 'xlsx' ? 'json' : format);
  const extension = format === 'xlsx' ? 'xlsx' : format;
  let blob;
  if (format === 'xlsx') {
    const xlsx = window.XLSX;
    if (!xlsx) throw new Error('The spreadsheet exporter did not load. Check your internet connection and reload the page.');
    const { signals } = await response.json();
    const fields = [...new Set(signals.flatMap((signal) => Object.keys(signal.values)))];
    const rows = [
      ['Signal', 'Workflow Status', 'Workflow Note', 'Project', 'Mapping Sheet', 'NCR Version', ...fields],
      ...signals.map((signal) => [
        signal.signal,
        signal.workflowStatus,
        signal.workflowNote,
        signal.project.name,
        signal.file.name,
        signal.file.ncrVersion,
        ...fields.map((field) => signal.values[field] ?? ''),
      ]),
    ];
    const workbook = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(workbook, xlsx.utils.aoa_to_sheet(rows), 'Selected Signals');
    xlsx.writeFile(workbook, `selected-signals-${new Date().toISOString().slice(0, 10)}.xlsx`);
    return;
  }
  blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `selected-signals-${new Date().toISOString().slice(0, 10)}.${extension}`;
  anchor.click();
  URL.revokeObjectURL(url);
}

  return { signalLookupAvailableFiles, signalLookupFiles, signalProjectFilterLabel, signalFileFilterLabel, signalLookupColumns, selectedSignalColumn, renderSignalProjectOptions, renderSignalFileOptions, refreshSignalLookupControls, searchSignals, setSignalWorkflowStatus, exportSelectedSignals, setLookupRenderer };
}