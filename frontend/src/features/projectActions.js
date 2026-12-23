export function createProjectActions(deps) {
  const { state, makeId, saveRecord, removeRecord, normalize, parseWorkbook, activeProject, projectFiles, render, notify, navigate } = deps;
async function createProject(name) {
  const cleanName = name.trim();
  if (!cleanName) return;
  if (state.projects.some((project) => project.name.toLocaleLowerCase() === cleanName.toLocaleLowerCase())) {
    notify('A project with that name already exists.');
    return;
  }
  const project = { id: makeId(), name: cleanName, createdAt: new Date().toISOString() };
  await saveRecord('projects', project);
  state.projects.push(project);
  state.projects.sort((a, b) => a.name.localeCompare(b.name));
  state.activeProjectId = project.id;
  state.dialog = false;
  navigate('projects', project.id);
  notify(`Created ${cleanName}.`);
}

async function addFiles(fileList, projectId, ncrVersion) {
  const accepted = [...fileList].filter((file) => /\.(xlsx|xls|xlsm)$/i.test(file.name));
  if (!accepted.length) return notify('Choose an Excel workbook (.xlsx, .xls, or .xlsm).');
  state.busy = true;
  render();
  const added = [];
  const errors = [];
  const existingNames = new Set(projectId
    ? state.files.filter((saved) => saved.projectId === projectId).map((saved) => normalize(saved.name))
    : state.comparisonFiles.map((saved) => normalize(saved.name)));
  for (const file of accepted) {
    const normalizedName = normalize(file.name);
    const duplicate = existingNames.has(normalizedName);
    if (duplicate) {
      errors.push(projectId
        ? `File “${file.name}” already exists in this project.`
        : `File “${file.name}” is already in the comparison set.`);
      continue;
    }
    try {
      const parsed = await parseWorkbook(file);
      existingNames.add(normalizedName);
      added.push({ id: makeId(), projectId, name: file.name, size: file.size, lastModified: file.lastModified, importedAt: new Date().toISOString(), ncrVersion: String(ncrVersion ?? '').trim(), ...parsed });
    } catch (error) {
      errors.push(error.message || `Could not read ${file.name}.`);
    }
  }
  if (projectId && added.length) {
    const savedFiles = [];
    for (const file of added) {
      try {
        savedFiles.push(await saveRecord('files', file));
      } catch (error) {
        errors.push(error.message || `Could not save ${file.name} to the backend.`);
      }
    }
    state.files.push(...savedFiles);
    state.files.sort((a, b) => a.name.localeCompare(b.name));
    state.comparison = null;
  } else if (!projectId && added.length) {
    state.comparisonFiles.push(...added.map((file) => ({ ...file, id: `browser-${file.id}` })));
    state.comparison = null;
  }
  state.busy = false;
  render();
  notify(errors.length ? errors.join(' ') : `${added.length} workbook${added.length === 1 ? '' : 's'} added.`);
}

async function updateProject(id, name) {
  const cleanName = String(name ?? '').trim();
  const project = state.projects.find((entry) => entry.id === id);
  if (!project || !cleanName) return;
  if (state.projects.some((entry) => entry.id !== id && entry.name.toLocaleLowerCase() === cleanName.toLocaleLowerCase())) {
    throw new Error('A project with that name already exists.');
  }
  const updatedProject = { ...project, name: cleanName };
  await saveRecord('projects', updatedProject);
  state.projects = state.projects.map((entry) => entry.id === id ? updatedProject : entry).sort((a, b) => a.name.localeCompare(b.name));
  state.comparison = null;
  state.comparisonSources = null;
  const updatedHistory = state.history.map((entry) => {
    let changed = false;
    const sources = entry.sources.map((source) => {
      if (source.file?.projectId !== id) return source;
      changed = true;
      return { ...source, projectName: cleanName, label: `${cleanName} · ${source.file.name}` };
    });
    return changed ? { ...entry, sources } : entry;
  });
  const changedHistory = updatedHistory.filter((entry) => state.history.find((oldEntry) => oldEntry.id === entry.id) !== entry);
  try {
    for (const entry of changedHistory) await saveRecord('history', entry);
  } catch (error) {
    throw new Error(`Project renamed, but saved comparison details could not all be updated: ${error.message}`);
  }
  state.history = updatedHistory;
  render();
  notify(`Updated project name to ${cleanName}.`);
}

async function saveFileChanges(file, changes, successMessage, historyErrorMessage) {
  const updatedFile = { ...file, ...changes };
  await saveRecord('files', updatedFile);
  state.files = state.files.map((entry) => entry.id === file.id ? updatedFile : entry).sort((a, b) => a.name.localeCompare(b.name));
  state.comparison = null;
  state.comparisonSources = null;
  const updatedHistory = state.history.map((entry) => {
    let changed = false;
    const sources = entry.sources.map((source) => {
      if (source.id !== file.id) return source;
      changed = true;
      const updatedSourceFile = { ...source.file, ...changes };
      const projectName = source.projectName ?? state.projects.find((project) => project.id === file.projectId)?.name ?? 'Project';
      return {
        ...source,
        file: updatedSourceFile,
        label: `${projectName} · ${updatedSourceFile.name}`,
      };
    });
    return changed ? { ...entry, sources } : entry;
  });
  const changedHistory = updatedHistory.filter((entry) => state.history.find((oldEntry) => oldEntry.id === entry.id) !== entry);
  try {
    for (const entry of changedHistory) await saveRecord('history', entry);
  } catch (error) {
    throw new Error(`${historyErrorMessage}: ${error.message}`);
  }
  state.history = updatedHistory;
  render();
  notify(successMessage);
}

async function updateFileName(id, name) {
  const cleanName = String(name ?? '').trim();
  const file = state.files.find((entry) => entry.id === id);
  if (!file) return;
  if (!cleanName) throw new Error('Mapping sheet name cannot be empty.');
  if (state.files.some((entry) => entry.id !== id && entry.projectId === file.projectId && normalize(entry.name) === normalize(cleanName))) {
    throw new Error('A mapping sheet with that name already exists in this project.');
  }
  await saveFileChanges(file, { name: cleanName }, `Updated mapping sheet name to ${cleanName}.`, 'Mapping sheet renamed, but saved comparison details could not all be updated');
}

async function updateFileNcrVersion(id, ncrVersion) {
  const cleanNcrVersion = String(ncrVersion ?? '').trim();
  const file = state.files.find((entry) => entry.id === id);
  if (!file) return;
  if (!cleanNcrVersion) throw new Error('NCR Version cannot be empty.');
  await saveFileChanges(file, { ncrVersion: cleanNcrVersion }, `Updated NCR Version for ${file.name}.`, 'NCR Version updated, but saved comparison details could not all be updated');
}

async function deleteFile(id) {
  const file = state.files.find((entry) => entry.id === id);
  if (!file || !window.confirm(`Delete “${file.name}” from this project? This mapping sheet will be permanently removed.`)) return;
  await removeRecord('files', id);
  state.files = state.files.filter((entry) => entry.id !== id);
  state.selectedIds = state.selectedIds.filter((entry) => entry !== id);
  state.comparison = null;
  render();
  notify(`Removed ${file.name}.`);
}

async function deleteProject() {
  const project = activeProject();
  if (!project) return;
  const related = projectFiles(project.id);
  const sheetCount = related.length;
  const sheetsLabel = `${sheetCount} mapping sheet${sheetCount === 1 ? '' : 's'}`;
  if (!window.confirm(`Delete “${project.name}” and its ${sheetsLabel}? This cannot be undone.`)) return;
  for (const file of related) await removeRecord('files', file.id);
  await removeRecord('projects', project.id);
  state.projects = state.projects.filter((entry) => entry.id !== project.id);
  state.files = state.files.filter((file) => file.projectId !== project.id);
  state.selectedIds = state.selectedIds.filter((id) => !related.some((file) => file.id === id));
  state.comparison = null;
  state.activeProjectId = null;
  navigate('projects');
  notify(`Deleted ${project.name} and its uploaded workbooks.`);
}

  return { createProject, addFiles, updateProject, updateFileName, updateFileNcrVersion, deleteFile, deleteProject };
}