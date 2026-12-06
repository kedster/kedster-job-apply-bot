const normalize = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

export const RESOLUTION_TIERS = [
  'id', 'name', 'label', 'ariaLabel', 'placeholder', 'precedingText', 'fieldsetPosition'
]

export function fieldDescriptor(entry) {
  return Object.fromEntries(['selector', 'tag', 'type', 'frame', 'shadowPath', ...RESOLUTION_TIERS]
    .map((key) => [key, entry[key] ?? null]))
}

export function resolveField(expected, live, operatorMapping) {
  const compatible = live.filter((field) => field.tag === expected.tag && field.type === expected.type &&
    (field.frame ?? null) === (expected.frame ?? null))
  const fingerprint = (field) => [field.tag, field.type, field.frame, normalize(field.label), normalize(field.ariaLabel), normalize(field.placeholder)]
  if (operatorMapping) {
    const matches = compatible.filter((field) => field.selector === operatorMapping.selector &&
      JSON.stringify(fingerprint(field)) === JSON.stringify(fingerprint(operatorMapping)))
    if (matches.length === 1) return { field: matches[0], tier: 1, resolvedBy: 'operator-mapping' }
    return { field: null, resolvedBy: 'operator', drift: 'The saved operator mapping changed.' }
  }
  for (const [index, key] of RESOLUTION_TIERS.entries()) {
    const value = normalize(expected[key])
    if (!value) continue
    const matches = compatible.filter((field) => normalize(field[key]) === value)
    if (matches.length !== 1) continue
    const field = matches[0]
    const changed = ['label', 'ariaLabel'].some((attribute) => normalize(expected[attribute]) &&
      normalize(expected[attribute]) !== normalize(field[attribute]))
    if (changed) return { field: null, resolvedBy: 'operator', drift: 'The matched field label changed.' }
    return { field, tier: index + 1, resolvedBy: key }
  }
  return { field: null, resolvedBy: 'operator', drift: 'The field is missing or ambiguous.' }
}
