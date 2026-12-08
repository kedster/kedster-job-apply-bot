import { sensitiveCategory } from './upstream/sensitive-questions.mjs'
import { applicantQuestion } from './applicant-context.mjs'
import { reviewOnlyQuestion } from './browser-fields.mjs'

const text = (value) => typeof value === 'string' ? value.trim() : ''
const known = (...values) => values.map(text).find((value) => value && value !== 'unknown') || null

function referenceUrl(value) {
  if (!URL.canParse(value)) return null
  const url = new URL(value)
  return `${url.origin}${url.pathname}`
}

export function visiblePageText(page) {
  return (page?.entries ?? []).filter(({ kind }) => kind === 'text').map(({ text }) => text).join('\n')
}

export function canDraftQuestion(question) {
  return ['text', 'textarea'].includes(question?.type) && !question.profileKey &&
    !reviewOnlyQuestion(question.label) && !applicantQuestion(question) && !sensitiveCategory(question.label)
}

export function generationContext(job, profile, priorityFeedback, role) {
  const discovery = job.discovery ?? {}
  const posting = job.posting ?? discovery
  const firstPage = discovery.pages?.[0]
  const sharedFacts = text(profile.draftingFacts)
  const roleFacts = text(role?.draftingFacts)
  const resumeFacts = text(role?.resumeFacts)
  const descriptions = []
  const addDescription = (value, source, truncated) => {
    const description = text(value)
    if (description && !descriptions.some((item) => item.text === description.slice(0, 24_000))) {
      descriptions.push({ source, text: description.slice(0, 24_000), truncated: Boolean(truncated) || description.length > 24_000 })
    }
  }
  addDescription(posting.description || visiblePageText(firstPage), posting.descriptionSource || 'posting page',
    posting.description ? posting.descriptionTruncated : firstPage?.truncated)
  if (job.kedsterPosting) addDescription(job.kedsterPosting.description, `Kedster ${job.kedsterPosting.method || 'capture'}`, job.kedsterPosting.truncated)
  return {
    facts: [roleFacts.slice(0, 7000), resumeFacts.slice(0, 16_000), sharedFacts.slice(0, 7000)].filter(Boolean).join('\n\n'),
    jobContext: {
      priorityFeedback,
      title: known(job.title, posting.title), company: known(job.company, posting.company), location: known(job.location, posting.location),
      remotePolicy: known(posting.remotePolicy), provider: known(discovery.provider),
      employmentTypes: posting.employmentTypes ?? [], postedAt: posting.postedAt ?? null,
      applyBy: posting.applyBy ?? null, salary: posting.salary ?? null,
      postingUrl: referenceUrl(job.url), applicationUrl: referenceUrl(discovery.applicationUrl),
      resumeProfile: role ? role.label : null,
      companyResearch: job.prospectCompany ?? null,
      factsTruncated: Boolean(role?.resumeFactsTruncated) || roleFacts.length > 7000 || sharedFacts.length > 7000 || resumeFacts.length > 16_000,
      descriptions, responsibilities: posting.responsibilities ?? [], qualifications: posting.qualifications ?? [],
      questions: (discovery.questions ?? []).filter(({ label }) => !sensitiveCategory(label))
        .map(({ label, required, type }) => ({ label, required, type })),
      postingCheckedAt: posting.checkedAt ?? null
    }
  }
}
