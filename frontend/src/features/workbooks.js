const normalize = (value) => String(value ?? '').trim().toLocaleLowerCase();

function resolveSignalColumn(headers) {
  if (/signal\s*(name)?/i.test(headers[3] ?? '')) return 3;
  const networkIndex = headers.findIndex((header) => /network\s*signal\s*name/i.test(header));
  if (networkIndex >= 0) return networkIndex;
  const signalIndex = headers.findIndex((header) => /signal\s*(name)?/i.test(header));
  return signalIndex >= 0 ? signalIndex : Math.min(3, headers.length - 1);
}

export async function parseWorkbook(file) {
  const xlsx = window.XLSX;
  if (!xlsx) throw new Error('The spreadsheet parser did not load. Check your internet connection and reload the page.');
  const workbook = xlsx.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
  const sheetName = workbook.SheetNames.find((name) => name.trim().toLowerCase() === 'pcm');
  if (!sheetName) throw new Error(`${file.name}: no worksheet named "PCM" was found.`);
  const matrix = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: '', raw: true });
  if (!matrix.length) throw new Error(`${file.name}: the PCM worksheet is empty.`);
  const headerRowIndex = matrix.findIndex((row) => row.some((cell) => /signal\s*(name)?/i.test(String(cell ?? ''))));
  const headerIndex = headerRowIndex >= 0 ? headerRowIndex : 0;
  const headers = (matrix[headerIndex] ?? []).map((value, index) => String(value ?? '').trim() || `Column ${String.fromCharCode(65 + (index % 26))}`);
  if (!headers.length) throw new Error(`${file.name}: could not read column headers in the PCM worksheet.`);
  const signalColumn = resolveSignalColumn(headers);
  const records = matrix.slice(headerIndex + 1).flatMap((row) => {
    const signal = row[signalColumn];
    if (signal === '' || signal === null || signal === undefined) return [];
    const values = Object.fromEntries(headers.map((header, index) => [header, row[index] ?? '']));
    return [{ signal: String(signal).trim(), values }];
  });
  if (!records.length) throw new Error(`${file.name}: no signal rows were found in the PCM worksheet.`);
  return { headers, signalHeader: headers[signalColumn], records, rowCount: records.length, sheetName };
}

export function normalizeHeader(value) {
  return String(value ?? '').replace(/[^a-z0-9]/gi, '').toUpperCase();
}

function comparisonRangeFields(sources) {
  const ranges = sources.map((source) => {
    const headers = source.file.headers;
    const start = headers.findIndex((header) => normalizeHeader(header) === 'NETWORKSIGNALNAME');
    const end = headers.findIndex((header) => normalizeHeader(header).startsWith('OFFSET'));
    return { label: source.label, headers: start >= 0 && end >= start ? headers.slice(start, end + 1) : [] };
  });
  const invalidSources = ranges.filter((range) => !range.headers.length).map((range) => range.label);
  if (invalidSources.length) {
    throw new Error(`Missing the NetworkSignalName-to-OFFSET column range in: ${invalidSources.join(', ')}`);
  }
  return [...new Set(ranges.flatMap((range) => range.headers))];
}

export function buildComparison(sources) {
  const fields = comparisonRangeFields(sources).filter((field) => normalizeHeader(field) !== 'CLUSTERNAME');
  const maps = sources.map((source) => {
    const map = new Map();
    source.file.records.forEach((record) => map.set(normalize(record.signal), record));
    return map;
  });
  const allSignals = new Map();
  maps.forEach((records) => records.forEach((record, key) => {
    if (!allSignals.has(key)) allSignals.set(key, record.signal);
  }));
  const rows = [...allSignals.entries()].map(([key, signal]) => {
    const records = maps.map((recordMap) => recordMap.get(key) ?? null);
    const differentFields = fields.filter((field) => {
      const values = records.filter(Boolean).map((record) => normalize(record.values[field]));
      return new Set(values).size > 1;
    });
    const statuses = records.map((record) => !record ? 'Missing' : differentFields.length ? 'Different' : 'Match');
    return { key, signal, records, statuses, differentFields };
  }).sort((a, b) => a.signal.localeCompare(b.signal));
  return {
    fields, rows,
    differences: rows.filter((row) => row.differentFields.length).length,
    missing: rows.reduce((count, row) => count + row.statuses.filter((status) => status === 'Missing').length, 0),
    matches: rows.filter((row) => row.statuses.every((status) => status === 'Match')).length,
  };
}