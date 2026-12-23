export function bindAppEvents(deps) {
  const { state, render, notify, navigate, createProject, addFiles, updateProject, updateFileName, updateFileNcrVersion, deleteFile, deleteProject, projectFiles, getSources, getFileRecords, saveComparison, buildComparison, beginExport, removeRecord, searchSignals, setSignalWorkflowStatus, exportSelectedSignals, signalLookupAvailableFiles, refreshSignalLookupControls, exportWorkbook, makeId, saveRecord, load } = deps;
document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action]');
  if (!target) return;
  const action = target.dataset.action;
  if (action === 'dismiss-modal' && event.target === target) { state.dialog = false; render(); return; }
  if (action === 'dismiss-name-dialog' && event.target === target) { state.nameDialog = null; render(); return; }
  if (action === 'dismiss-upload-dialog' && event.target === target) { state.uploadDialog = null; render(); return; }
  if (action === 'dismiss-edit-dialog' && event.target === target) { state.editDialog = null; render(); return; }
  if (action === 'home') { event.preventDefault(); navigate('home'); }
  if (action === 'show-projects') navigate('projects');
  if (action === 'show-compare') navigate('compare');
  if (action === 'show-history') navigate('history');
  if (action === 'new-project') { state.dialog = true; render(); document.getElementById('project-name')?.focus(); }
  if (action === 'close-modal') { state.dialog = false; render(); }
  if (action === 'close-name-dialog') { state.nameDialog = null; render(); }
  if (action === 'close-upload-dialog') { state.uploadDialog = null; render(); }
  if (action === 'close-edit-dialog') { state.editDialog = null; render(); }
  if (action === 'dismiss-notice') { state.notice = ''; render(); }
  if (action === 'select-project') navigate('projects', target.dataset.id);
  if (action === 'upload-project') document.getElementById('project-input')?.click();
  if (action === 'upload-compare') document.getElementById('compare-input')?.click();
  if (action === 'delete-file') await deleteFile(target.dataset.id);
  if (action === 'edit-project') {
    const project = state.projects.find((entry) => entry.id === target.dataset.id);
    if (project) { state.editDialog = { kind: 'project', project }; render(); document.getElementById('edit-project-name')?.focus(); }
  }
  if (action === 'edit-file-name' || action === 'edit-file-version') {
    const file = state.files.find((entry) => entry.id === target.dataset.id);
    if (file) {
      const kind = action === 'edit-file-name' ? 'file-name' : 'file-version';
      state.editDialog = { kind, file };
      render();
      document.getElementById(kind === 'file-name' ? 'edit-file-name' : 'edit-ncr-version')?.focus();
    }
  }
  if (action === 'delete-project') await deleteProject();
  if (action === 'compare-project') { state.comparisonSources = null; state.selectedIds = projectFiles(state.activeProjectId).map((file) => file.id); state.comparison = null; navigate('compare', state.activeProjectId); }
  if (action === 'select-all') { state.comparisonSources = null; state.selectedIds = state.selectedIds.length === state.files.length ? [] : state.files.map((file) => file.id); state.comparison = null; render(); }
  if (action === 'run-compare') {
    const sources = getSources();
    if (sources.length < 2) notify('Select at least two workbooks to compare.');
    else {
      state.busy = true;
      render();
      try {
        const hydratedSources = await Promise.all(sources.map(async (source) => ({
          ...source,
          file: source.file.records ? source.file : {
            ...source.file,
            records: await getFileRecords(source.file.id),
          },
        })));
        state.comparison = buildComparison(hydratedSources);
        state.comparisonSources = hydratedSources;
        state.comparisonId = makeId();
        state.expandedKey = null;
        state.search = '';
        state.animateResults = true;
        state.busy = false;
        render();
        window.setTimeout(() => { state.animateResults = false; }, 900);
        saveComparison(state.comparisonId, hydratedSources, state.comparison)
          .catch((error) => notify(`Comparison completed, but its results could not be saved to the backend: ${error.message}`));
      } catch (error) {
        state.busy = false;
        notify(error.message || 'The selected workbooks could not be compared.');
      }
    }
  }
  if (action === 'load-more-signals') await searchSignals({ append: true });
  if (action === 'clear-signal-selection') { state.selectedSignalKeys = []; render(); }
  if (action === 'export-selected-signals') {
    try {
      await exportSelectedSignals(target.dataset.format);
    } catch (error) {
      notify(error.message || 'The selected signals could not be exported.');
    }
  }
  if (action === 'open-history') {
    if (state.history.some((item) => item.id === target.dataset.id)) {
      const isOpening = state.expandedHistoryId !== target.dataset.id;
      state.expandedHistoryId = isOpening ? target.dataset.id : null;
      if (isOpening) {
        state.historyResultFilter = 'all';
        state.historySearch = '';
        state.expandedKey = null;
      }
      render();
    }
  }
  if (action === 'edit-history') {
    const entry = state.history.find((item) => item.id === target.dataset.id);
    if (entry) { state.editDialog = { kind: 'history', entry }; render(); document.querySelector('#edit-form input')?.focus(); }
  }
  if (action === 'toggle-row') {
    if (event.target.closest('button')) event.stopPropagation();
    const table = document.querySelector('.comparison-table-wrap');
    const tableScrollTop = table?.scrollTop ?? 0;
    const tableScrollLeft = table?.scrollLeft ?? 0;
    const pageScrollX = window.scrollX;
    const pageScrollY = window.scrollY;
    state.expandedKey = state.expandedKey === target.dataset.key ? null : target.dataset.key;
    render();
    requestAnimationFrame(() => {
      const updatedTable = document.querySelector('.comparison-table-wrap');
      if (updatedTable) {
        updatedTable.scrollTop = tableScrollTop;
        updatedTable.scrollLeft = tableScrollLeft;
      }
      window.scrollTo(pageScrollX, pageScrollY);
    });
  }
  if (action === 'clear-browser') { state.comparisonFiles = []; state.comparison = null; render(); }
  if (action === 'remove-browser') { state.comparisonFiles = state.comparisonFiles.filter((file) => file.id !== target.dataset.id); state.comparison = null; render(); }
  if (action === 'save-history') {
    state.nameDialog = { kind: 'save', suggestedName: `PCM-comparison-${new Date().toISOString().slice(0, 10)}` };
    render();
    document.getElementById('artifact-name')?.focus();
  }
  if (action === 'export') {
    target.closest('.export-menu')?.removeAttribute('open');
    const filter = target.dataset.filter ?? 'all';
    beginExport(state.comparison, state.comparisonSources ?? getSources(), filter, `PCM-comparison-${filter}-${new Date().toISOString().slice(0, 10)}`);
  }
  if (action === 'history-export') {
    const entry = state.history.find((item) => item.id === target.dataset.id);
    if (entry) {
      target.closest('.export-menu')?.removeAttribute('open');
      const filter = target.dataset.filter ?? 'all';
      beginExport(entry.comparison, entry.sources, filter, filter === 'all' ? entry.name : `${entry.name}-${filter}`);
    }
  }
  if (action === 'delete-history') {
    const entry = state.history.find((item) => item.id === target.dataset.id);
    if (entry && window.confirm(`Delete “${entry.name}” from comparison history?`)) {
      await removeRecord('history', entry.id);
      state.history = state.history.filter((item) => item.id !== entry.id);
      render();
      notify(`Deleted ${entry.name} from history.`);
    }
  }
  if (action === 'about') notify('Only the PCM worksheet is read. Search can target any column detected from the selected mapping sheets.');
});

document.addEventListener('change', (event) => {
  const target = event.target;
  if (target.matches('[data-action="select-signal"]')) {
    const key = target.dataset.signalKey;
    state.selectedSignalKeys = target.checked
      ? [...new Set([...state.selectedSignalKeys, key])]
      : state.selectedSignalKeys.filter((selected) => selected !== key);
    render();
    return;
  }
  if (target.matches('[data-action="workflow-status"]')) {
    setSignalWorkflowStatus(target.dataset.signal, target.value).catch((error) => {
      notify(error.message || 'The workflow status could not be saved.');
    });
    return;
  }
  if (target.id === 'history-result-filter') {
    state.historyResultFilter = target.value;
    state.expandedKey = null;
    render();
  }
  if (target.matches('[data-action="signal-all-projects"], [data-action="signal-project-option"]')) {
    const allProjectIds = state.projects.map((project) => project.id);
    const selectedProjectIds = new Set(state.signalAllProjects ? allProjectIds : state.signalProjectIds);
    if (target.dataset.action === 'signal-all-projects') {
      state.signalAllProjects = target.checked;
      state.signalProjectIds = [];
    } else {
      if (target.checked) selectedProjectIds.add(target.dataset.id);
      else selectedProjectIds.delete(target.dataset.id);
      state.signalAllProjects = allProjectIds.length > 0 && selectedProjectIds.size === allProjectIds.length;
      state.signalProjectIds = state.signalAllProjects ? [] : [...selectedProjectIds];
    }
    state.signalAllFiles = true;
    state.signalFileIds = [];
    state.signalLookup = null;
    state.signalLookupError = '';
    refreshSignalLookupControls({ refreshFiles: true });
  }
  if (target.matches('[data-action="signal-all-files"], [data-action="signal-project-files"], [data-action="signal-file-option"]')) {
    const availableFiles = signalLookupAvailableFiles();
    const availableIds = new Set(availableFiles.map((file) => file.id));
    if (target.dataset.action === 'signal-all-files') {
      state.signalAllFiles = target.checked;
      state.signalFileIds = [];
    } else {
      const selectedFileIds = new Set(state.signalAllFiles ? availableIds : state.signalFileIds);
      const affectedFiles = target.dataset.action === 'signal-project-files'
        ? availableFiles.filter((file) => file.projectId === target.dataset.id).map((file) => file.id)
        : [target.dataset.id];
      affectedFiles.forEach((id) => target.checked ? selectedFileIds.add(id) : selectedFileIds.delete(id));
      state.signalAllFiles = availableFiles.length > 0 && [...availableIds].every((id) => selectedFileIds.has(id));
      state.signalFileIds = state.signalAllFiles ? [] : [...selectedFileIds].filter((id) => availableIds.has(id));
    }
    state.signalLookup = null;
    state.signalLookupError = '';
    refreshSignalLookupControls();
  }
  if (target.id === 'result-filter') {
    state.resultFilter = target.value;
    state.expandedKey = null;
    state.animateResults = true;
    render();
    window.setTimeout(() => { state.animateResults = false; }, 450);
  }
  if (target.id === 'project-input' && target.files.length) { state.uploadDialog = { files: [...target.files], projectId: state.activeProjectId }; target.value = ''; render(); document.getElementById('ncr-version')?.focus(); }
  if (target.id === 'compare-input' && target.files.length) { state.uploadDialog = { files: [...target.files], projectId: null }; target.value = ''; render(); document.getElementById('ncr-version')?.focus(); }
  if (target.id === 'signal-column') {
    state.signalColumn = target.value;
    state.signalLookup = null;
    state.signalLookupError = '';
  }
  if (target.matches('[data-action="toggle-file"]')) {
    const id = target.dataset.id;
    state.selectedIds = target.checked ? [...state.selectedIds, id] : state.selectedIds.filter((entry) => entry !== id);
    state.comparison = null;
    state.comparisonSources = null;
    render();
  }
});

document.addEventListener('input', (event) => {
  if (event.target.id === 'signal-query') { state.signalQuery = event.target.value; return; }
  if (event.target.id === 'history-search') {
    const cursor = event.target.selectionStart;
    state.historySearch = event.target.value;
    render();
    const input = document.getElementById('history-search');
    input?.focus();
    input?.setSelectionRange(cursor, cursor);
    return;
  }
  if (event.target.id !== 'signal-search') return;
  const cursor = event.target.selectionStart;
  state.search = event.target.value;
  render();
  const input = document.getElementById('signal-search');
  input?.focus();
  input?.setSelectionRange(cursor, cursor);
});

document.addEventListener('submit', (event) => {
  if (event.target.id === 'edit-form') {
    event.preventDefault();
    const form = event.target;
    const data = new FormData(form);
    const id = form.dataset.id;
    const kind = form.dataset.kind;
    if (kind === 'history') {
      const entry = state.history.find((item) => item.id === id);
      if (!entry) return;
      const updatedEntry = {
        ...entry,
        sources: entry.sources.map((source, index) => {
          const projectName = String(data.get(`projectName-${index}`) ?? '').trim();
          const fileName = String(data.get(`fileName-${index}`) ?? '').trim();
          const ncrVersion = String(data.get(`ncrVersion-${index}`) ?? '').trim();
          return {
            ...source,
            projectName,
            label: `${projectName} · ${fileName}`,
            file: { ...source.file, name: fileName, ncrVersion },
          };
        }),
      };
      saveRecord('history', updatedEntry).then(() => {
        state.history = state.history.map((item) => item.id === id ? updatedEntry : item);
        state.editDialog = null;
        render();
        notify('Saved comparison source details updated.');
      }).catch((error) => notify(error.message || 'The saved comparison could not be updated.'));
      return;
    }
    const action = kind === 'project'
      ? updateProject(id, data.get('projectName'))
      : kind === 'file-name'
        ? updateFileName(id, data.get('fileName'))
        : updateFileNcrVersion(id, data.get('ncrVersion'));
    Promise.resolve(action).then(() => {
      state.editDialog = null;
      render();
    }).catch((error) => notify(error.message || 'The changes could not be saved.'));
    return;
  }
  if (event.target.id === 'upload-form') {
    event.preventDefault();
    const upload = state.uploadDialog;
    const ncrVersion = String(new FormData(event.target).get('ncrVersion') ?? '').trim();
    if (!upload || !ncrVersion) return;
    state.uploadDialog = null;
    render();
    addFiles(upload.files, upload.projectId, ncrVersion);
    return;
  }
  if (event.target.id === 'signal-search-form') {
    event.preventDefault();
    searchSignals();
    return;
  }
  if (event.target.id === 'project-form') {
    event.preventDefault();
    createProject(new FormData(event.target).get('name') ?? document.getElementById('project-name').value);
    return;
  }
  if (event.target.id !== 'name-form') return;
  event.preventDefault();
  const name = String(new FormData(event.target).get('artifactName') ?? '').trim();
  if (!name || !state.nameDialog) return;
  const dialog = state.nameDialog;
  if (dialog.kind === 'save') {
    const sources = state.comparisonSources ?? getSources();
    const entry = {
      id: makeId(),
      name,
      createdAt: new Date().toISOString(),
      sources: sources.map((source) => ({
        id: source.id,
        label: source.label,
        projectName: source.projectName ?? state.projects.find((project) => project.id === source.file.projectId)?.name ?? source.file.name,
        file: { name: source.file.name, projectId: source.file.projectId, ncrVersion: source.file.ncrVersion ?? '' },
      })),
      comparison: state.comparison,
    };
    saveRecord('history', entry).then(() => {
      state.history = [entry, ...state.history];
      state.nameDialog = null;
      render();
      notify(`Saved ${name} to comparison history.`);
    }).catch(() => notify('The comparison could not be saved to shared history.'));
    return;
  }
  state.nameDialog = null;
  render();
  try {
    exportWorkbook(dialog.comparison, dialog.sources, dialog.filter, name);
  } catch (error) {
    notify(error.message || 'The workbook could not be exported.');
  }
});
document.addEventListener('DOMContentLoaded', load);
document.addEventListener('dragover', (event) => { if (event.target.closest('[data-dropzone]')) event.preventDefault(); });
document.addEventListener('drop', (event) => {
  const zone = event.target.closest('[data-dropzone]');
  if (!zone) return;
  event.preventDefault();
  if (event.dataTransfer.files.length) {
    state.uploadDialog = { files: [...event.dataTransfer.files], projectId: state.activeProjectId };
    render();
    document.getElementById('ncr-version')?.focus();
  }
});

}
