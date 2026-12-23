export function createWorkbookExporter(deps) {
  const { state, normalizeHeader, normalize, filterComparisonRows } = deps;
function exportFileName(value) {
  return String(value ?? '').trim().replace(/\.xlsx$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/g, '').slice(0, 100) || 'PCM-comparison';
}

function exportWorkbook(comparison, sources, filter, requestedName) {
  if (!comparison || !window.XLSX) return;
  const signalField = comparison.fields.find((field) => normalizeHeader(field) === 'NETWORKSIGNALNAME') ?? 'NetworkSignalName';
  const clusterField = [
    ...sources.flatMap((source) => source.file.headers ?? []),
    ...comparison.rows.flatMap((row) => row.records.flatMap((record) => Object.keys(record?.values ?? {}))),
  ].find((field) => normalizeHeader(field) === 'CLUSTERNAME');
  const valueFields = comparison.fields.filter((field) => !['NETWORKSIGNALNAME', 'CLUSTERNAME'].includes(normalizeHeader(field)));
  const rows = [['Project', signalField, 'Cluster Name', 'NCR Version', ...valueFields]];
  const merges = [];
  const rowStyles = [];
  filterComparisonRows(comparison.rows, filter).forEach((row) => {
    const firstDataRow = rows.length;
    const differingFields = new Set(valueFields.filter((field) => {
      const values = row.records.map((record) => normalize(record?.values[field]));
      return new Set(values).size > 1;
    }));
    sources.forEach((source, sourceIndex) => {
      const projectName = source.projectName ?? state.projects.find((project) => project.id === source.file.projectId)?.name ?? source.file.name;
      const record = row.records[sourceIndex];
      rows.push([projectName, row.signal, clusterField ? record?.values[clusterField] ?? '' : '', source.file.ncrVersion ?? '', ...valueFields.map((field) => record?.values[field] ?? '')]);
      rowStyles.push({ record, differingFields });
    });
    if (sources.length > 1) {
      merges.push({ s: { r: firstDataRow, c: 1 }, e: { r: rows.length - 1, c: 1 } });
    }
  });

  const sheet = XLSX.utils.aoa_to_sheet(rows);
  const headerStyle = {
    fill: { patternType: 'solid', fgColor: { rgb: '68F500' } },
    font: { name: 'Aptos', sz: 10, bold: true, color: { rgb: '263126' } },
    alignment: { vertical: 'center', horizontal: 'center', wrapText: true },
    border: { bottom: { style: 'thin', color: { rgb: 'B7D987' } } },
  };
  const bodyStyle = {
    font: { name: 'Aptos', sz: 10, color: { rgb: '727A73' } },
    alignment: { vertical: 'center' },
    border: { bottom: { style: 'hair', color: { rgb: 'E6EAE3' } } },
  };
  const differenceStyle = {
    ...bodyStyle,
    fill: { patternType: 'solid', fgColor: { rgb: 'FF6B00' } },
    font: { ...bodyStyle.font, color: { rgb: '3D3027' } },
  };
  const missingStyle = {
    ...bodyStyle,
    fill: { patternType: 'solid', fgColor: { rgb: 'FFE4C9' } },
  };
  const range = XLSX.utils.decode_range(sheet['!ref']);
  for (let column = range.s.c; column <= range.e.c; column += 1) {
    sheet[XLSX.utils.encode_cell({ r: 0, c: column })].s = headerStyle;
  }
  rowStyles.forEach(({ record, differingFields }, index) => {
    const rowIndex = index + 1;
    for (let column = 0; column <= valueFields.length + 3; column += 1) {
      const address = XLSX.utils.encode_cell({ r: rowIndex, c: column });
      const cell = sheet[address] ?? { t: 's', v: '' };
      cell.s = bodyStyle;
      sheet[address] = cell;
    }
    valueFields.forEach((field, fieldIndex) => {
      if (!differingFields.has(field)) return;
      const address = XLSX.utils.encode_cell({ r: rowIndex, c: fieldIndex + 4 });
      sheet[address].s = record ? differenceStyle : missingStyle;
    });
  });

  sheet['!cols'] = [{ wch: 22 }, { wch: 30 }, { wch: 22 }, { wch: 18 }, ...valueFields.map(() => ({ wch: 23 }))];
  sheet['!rows'] = [{ hpt: 34 }, ...rows.slice(1).map(() => ({ hpt: 21 }))];
  sheet['!merges'] = merges;
  sheet['!freeze'] = { xSplit: 4, ySplit: 1, topLeftCell: 'E2', activePane: 'bottomRight', state: 'frozen' };
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'PCM Comparison');
  XLSX.writeFile(workbook, `${exportFileName(requestedName)}.xlsx`);
}

  return { exportWorkbook };
}