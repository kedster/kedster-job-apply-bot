export const RECORD_SCHEMA = 1

export function versionRecord(record, label, defaults = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error(`Invalid ${label}.`)
  if (record.schema !== undefined && record.schema !== RECORD_SCHEMA) throw new Error(`Unsupported schema for ${label}.`)
  const missing = Object.entries({ ...defaults, schema: RECORD_SCHEMA }).filter(([key]) => !Object.hasOwn(record, key))
  return missing.length ? { ...Object.fromEntries(missing), ...record } : record
}

export function versionRecords(records, label) {
  if (!Array.isArray(records)) throw new Error(`Invalid ${label} list.`)
  const migrated = records.map((record) => versionRecord(record, label))
  return migrated.every((record, index) => record === records[index]) ? records : migrated
}
