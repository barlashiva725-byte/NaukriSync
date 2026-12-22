/**
 * Structured Recruitment Field Extractor with Field-Level Evidence
 *
 * Extracts recruitment body, advt number, post name, vacancies, pay scale,
 * qualifications, engineering/diploma branches, age limits & category relaxations,
 * cutoff & closing dates, application fees, selection stages, and corrigendum signals.
 *
 * Every extracted field stores its exact source URL, text snippet, extraction
 * method, and confidence level. Optional server-side Gemini extraction reads
 * `process.env.GEMINI_API_KEY` only and NEVER marks outputs as high-confidence
 * official verifications.
 */

import { GoogleGenAI } from '@google/genai';
import type {
  DegreeStream,
  EducationLevel,
  JobNotification,
} from '../../src/types';
import {
  type FieldEvidence,
  type NoticeKind,
  type RawFeedItem,
  type ScanSourceRecord,
} from './scannerConfig';

export interface ExtractionOutput {
  advtNumber: string;
  noticeKind: NoticeKind;
  isCorrigendum: boolean;
  extractedJob: Partial<JobNotification>;
  evidence: Record<string, FieldEvidence<unknown>>;
  uncertainFields: string[];
  usedAiExtraction: boolean;
}

const MONTH_MAP: Record<string, string> = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

export function parseDateToIso(raw: string): string | null {
  const iso = /\b(20\d{2})-(\d{2})-(\d{2})\b/.exec(raw);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  const dmy = /\b(\d{1,2})[./-](\d{1,2})[./-](20\d{2})\b/.exec(raw);
  if (dmy) {
    const d = dmy[1].padStart(2, '0');
    const m = dmy[2].padStart(2, '0');
    if (Number(m) >= 1 && Number(m) <= 12 && Number(d) >= 1 && Number(d) <= 31) {
      return `${dmy[3]}-${m}-${d}`;
    }
  }

  const named = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(20\d{2})\b/.exec(raw);
  if (named) {
    const month = MONTH_MAP[named[2].toLowerCase()];
    if (month) {
      const d = named[1].padStart(2, '0');
      return `${named[3]}-${month}-${d}`;
    }
  }

  return null;
}

export function classifyNoticeKind(text: string): NoticeKind {
  if (/\b(cancel(?:led|lation)?|withdrawn|revoked|scrapped)\b/i.test(text)) {
    return 'cancellation';
  }
  if (
    /\b(extend(?:ed|ing|sion)?|revised\s+last\s+date|last\s+date\s+extended|closing\s+date\s+extended)\b/i.test(
      text
    )
  ) {
    return 'deadline_extension';
  }
  if (/\b(revised\s+vacanc|increase[sd]?\s+vacanc|vacancy\s+revision|updated\s+vacanc)\b/i.test(text)) {
    return 'vacancy_revision';
  }
  if (/\b(corrigendum|addendum|amendment|errata|revised\s+notice)\b/i.test(text)) {
    return 'corrigendum';
  }
  return 'new_notification';
}

function makeEvidence<T>(
  value: T,
  sourceUrl: string,
  snippet: string,
  extractionMethod: FieldEvidence<T>['extractionMethod'],
  confidence: FieldEvidence<T>['confidence']
): FieldEvidence<T> {
  return {
    value,
    sourceUrl,
    snippet: snippet.trim().slice(0, 260),
    confidence,
    extractionMethod,
  };
}

const KNOWN_BRANCH_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Computer Science', regex: /\b(computer science|cse|b\.?tech\s+cs|software engineering)\b/i },
  { label: 'Information Technology', regex: /\b(information technology|\bit\b(?!\s+act|\s+rules))\b/i },
  { label: 'Electronics & Communication', regex: /\b(electronics\s*(?:&|and)\s*communication|ece|electronics engineering)\b/i },
  { label: 'Electrical Engineering', regex: /\b(electrical(?:\s*(?:&|and)\s*electronics)?\s*engineering|\beee\b|\bee\b)\b/i },
  { label: 'Mechanical Engineering', regex: /\b(mechanical(?:\s*engineering)?|\bme\b)\b/i },
  { label: 'Civil Engineering', regex: /\b(civil(?:\s*engineering)?)\b/i },
  { label: 'Chemical Engineering', regex: /\b(chemical(?:\s*engineering)?)\b/i },
  { label: 'Aerospace Engineering', regex: /\b(aerospace|aeronautical)\b/i },
  { label: 'Instrumentation', regex: /\b(instrumentation)\b/i },
];

export function extractEngineeringBranches(text: string): string[] {
  const found: string[] = [];
  for (const branch of KNOWN_BRANCH_PATTERNS) {
    if (branch.regex.test(text)) {
      found.push(branch.label);
    }
  }
  return found;
}

function extractEducationAndStreams(text: string): {
  minEducation?: Exclude<EducationLevel, ''>;
  allowedStreams?: Exclude<DegreeStream, ''>[];
  branches: string[];
  snippet?: string;
} {
  const branches = extractEngineeringBranches(text);
  let minEducation: Exclude<EducationLevel, ''> | undefined;
  let snippet: string | undefined;

  const patterns: Array<[Exclude<EducationLevel, ''>, RegExp]> = [
    ['Doctorate', /\b(ph\.?d\.?|doctorate)\b/i],
    ['Postgraduate', /\b(post\s*graduate|master(?:'s)?\s+degree|m\.?sc\.?|m\.?tech\.?|m\.?a\.?|m\.?com\.?|mba|mca)\b/i],
    ['Graduate', /\b(bachelor(?:'s)?\s+degree|graduation|graduate|b\.?tech\.?|b\.?e\.?|b\.?sc\.?|b\.?com\.?|b\.?a\.?|mbbs|ll\.?b\.?|bca|bba)\b/i],
    ['Diploma', /\b(diploma\s+in|engineering\s+diploma|polytechnic|3[- ]year\s+diploma)\b/i],
    ['ITI', /\b(i\.?t\.?i\.?|ncvt|scvt|trade\s+certificate)\b/i],
    ['12th', /\b(12th\s+pass|10\+2|intermediate|higher\s+secondary|hsc)\b/i],
    ['10th', /\b(10th\s+pass|matriculation|sslc|\bssc\b\s+pass|high\s+school\s+pass)\b/i],
  ];

  for (const [level, re] of patterns) {
    const m = re.exec(text);
    if (m) {
      minEducation = level;
      const start = Math.max(0, m.index - 25);
      snippet = text.slice(start, m.index + 80);
      break;
    }
  }

  const allowedStreams = new Set<Exclude<DegreeStream, ''>>();
  if (branches.length > 0 || /\b(b\.?tech|b\.?e\.?|engineering)\b/i.test(text)) {
    allowedStreams.add('Engineering');
  }
  if (/\b(b\.?sc|m\.?sc|science)\b/i.test(text)) allowedStreams.add('Science');
  if (/\b(b\.?com|m\.?com|commerce|accountancy)\b/i.test(text)) allowedStreams.add('Commerce');
  if (/\b(ll\.?b|law|judicial)\b/i.test(text)) allowedStreams.add('Law');
  if (/\b(mbbs|nursing|medical|b\.?pharm)\b/i.test(text)) allowedStreams.add('Medical');
  if (/\b(bca|mca|computer application)\b/i.test(text)) allowedStreams.add('Computer Applications');
  if (/\b(b\.?ed|m\.?ed|ctet|teacher|teaching)\b/i.test(text)) allowedStreams.add('Education');
  if (minEducation === 'ITI') allowedStreams.add('ITI / Trade');
  if (allowedStreams.size === 0 && /\b(any discipline|any stream|any graduate|any degree)\b/i.test(text)) {
    allowedStreams.add('Any');
  }

  return {
    minEducation,
    allowedStreams: allowedStreams.size > 0 ? Array.from(allowedStreams) : undefined,
    branches,
    snippet,
  };
}

/**
 * Deterministic, rule-based extractor producing evidence-backed candidate fields.
 * Zero network calls, zero AI hallucinations.
 */
export function extractStructuredNotice(
  item: RawFeedItem,
  source: ScanSourceRecord
): ExtractionOutput {
  const combined = `${item.title}\n${item.summaryText ?? ''}\n${item.rawContent ?? ''}`;
  const evidence: Record<string, FieldEvidence<unknown>> = {};
  const uncertainFields: string[] = [];
  const srcUrl = item.officialPdfUrl || item.officialUrl;
  const method: FieldEvidence<unknown>['extractionMethod'] =
    item.extractionSource === 'official_api' ? 'official_feed' : 'deterministic_rule';

  const noticeKind = classifyNoticeKind(combined);
  const isCorrigendum = noticeKind !== 'new_notification';

  const extractedJob: Partial<JobNotification> = {
    ...(item.structuredPayload ?? {}),
    title: item.title,
    organization: item.structuredPayload?.organization || source.organizationName,
    shortOrg: item.structuredPayload?.shortOrg || source.shortCode || source.organizationName.slice(0, 18),
    officialUrl: item.officialUrl,
    officialPdfUrl: item.officialPdfUrl,
    sourceId: source.sourceId,
    portalSourceName: source.shortCode || source.organizationName,
    publicationDate: item.publicationDate || item.structuredPayload?.publicationDate || '',
  };

  evidence.title = makeEvidence(item.title, item.officialUrl, item.title, method, 'high');
  evidence.organization = makeEvidence(
    extractedJob.organization,
    source.officialWebsite,
    source.organizationName,
    'official_feed',
    'high'
  );
  if (item.officialPdfUrl) {
    evidence.officialPdfUrl = makeEvidence(
      item.officialPdfUrl,
      item.officialUrl,
      'PDF document URL linked directly from official notice source.',
      method,
      'high'
    );
  } else {
    uncertainFields.push('officialPdfUrl');
  }

  // Advertisement Number
  let advtNumber = item.advtNumberHint?.trim() || item.structuredPayload?.advtNumber || '';
  if (!advtNumber) {
    const advtPattern =
      /\b(?:advt\.?|advertisement|notification|notice|cen|no\.?)\s*(?:no\.?|number|#)?[:\s-]*([A-Z0-9][A-Z0-9/\-.()]{2,35})/gi;
    let matchedAdvt: { value: string; snippet: string } | null = null;
    for (const m of combined.matchAll(advtPattern)) {
      const candidateVal = m[1].replace(/[.,;:()]+$/, '');
      if (/\d/.test(candidateVal) && !/^20\d{2}$/.test(candidateVal)) {
        matchedAdvt = { value: candidateVal, snippet: m[0] };
        break;
      }
    }
    if (matchedAdvt) {
      advtNumber = matchedAdvt.value;
      evidence.advtNumber = makeEvidence(advtNumber, srcUrl, matchedAdvt.snippet, method, 'high');
    } else {
      uncertainFields.push('advtNumber');
    }
  } else {
    evidence.advtNumber = makeEvidence(advtNumber, srcUrl, advtNumber, 'official_feed', 'high');
  }
  extractedJob.advtNumber = advtNumber;

  // Post name
  if (!extractedJob.postName) {
    const postMatch = /\b(?:post(?:\s+name)?|name of (?:the )?post)\s*[:\-–]\s*([^\n.;]{3,120})/i.exec(combined);
    if (postMatch) {
      extractedJob.postName = postMatch[1].trim();
      evidence.postName = makeEvidence(extractedJob.postName, srcUrl, postMatch[0], method, 'medium');
    }
  }

  // Vacancies
  if (extractedJob.vacancies === undefined || extractedJob.vacancies === null) {
    const vacMatch =
      /\b(?:total\s+)?(?:vacancies|posts?)\s*[:\-–]?\s*(\d{1,3}(?:,\d{2,3})*|\d{1,7})\b/i.exec(combined) ||
      /\b(\d{1,3}(?:,\d{2,3})*|\d{1,7})\s+(?:total\s+)?(?:vacancies|posts?)\b/i.exec(combined);
    if (vacMatch) {
      const count = Number(vacMatch[1].replace(/,/g, ''));
      if (Number.isFinite(count) && count > 0 && count <= 2_000_000) {
        extractedJob.vacancies = count;
        evidence.vacancies = makeEvidence(count, srcUrl, vacMatch[0], method, 'high');
      }
    } else {
      extractedJob.vacancies = null;
      uncertainFields.push('vacancies');
    }
  } else {
    evidence.vacancies = makeEvidence(
      extractedJob.vacancies,
      srcUrl,
      `Structured field: ${extractedJob.vacancies}`,
      'official_feed',
      'high'
    );
  }

  // Pay Scale
  if (!extractedJob.payScale) {
    const payMatch =
      /\b(?:pay\s*(?:scale|level|matrix)|salary)\s*[:\-–]?\s*([^\n.;]{4,100})/i.exec(combined);
    if (payMatch) {
      extractedJob.payScale = payMatch[1].trim().slice(0, 200);
      evidence.payScale = makeEvidence(extractedJob.payScale, srcUrl, payMatch[0], method, 'medium');
    }
  }

  // Application Closing Date (incl. extended date for corrigenda!)
  if (!extractedJob.applicationEndDate) {
    const endMatch =
      /\b(?:extended\s+(?:up\s*to|till|to)|revised\s+(?:last|closing)\s+date|last\s+date(?:\s+to\s+apply|\s+of\s+receipt)?|closing\s+date|apply\s+(?:online\s+)?(?:by|till|up\s*to))\s*[:\-–]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]20\d{2}|\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+,?\s+20\d{2})/i.exec(
        combined
      );
    if (endMatch) {
      const iso = parseDateToIso(endMatch[1]);
      if (iso) {
        extractedJob.applicationEndDate = iso;
        evidence.applicationEndDate = makeEvidence(iso, srcUrl, endMatch[0], method, 'high');
      }
    } else {
      uncertainFields.push('applicationEndDate');
    }
  } else {
    evidence.applicationEndDate = makeEvidence(
      extractedJob.applicationEndDate,
      srcUrl,
      `Structured closing date: ${extractedJob.applicationEndDate}`,
      'official_feed',
      'high'
    );
  }

  // Application Start Date
  if (!extractedJob.applicationStartDate) {
    const startMatch =
      /\b(?:start(?:ing)?\s+date|commencement\s+date|opening\s+date|applications?\s+open\s+from)\s*[:\-–]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]20\d{2}|\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+,?\s+20\d{2})/i.exec(
        combined
      );
    if (startMatch) {
      const iso = parseDateToIso(startMatch[1]);
      if (iso) {
        extractedJob.applicationStartDate = iso;
        evidence.applicationStartDate = makeEvidence(iso, srcUrl, startMatch[0], method, 'high');
      }
    }
  }

  // Age Cutoff Date
  if (!extractedJob.ageCutoffDate) {
    const cutoffMatch =
      /\b(?:age\s+(?:limit\s+)?(?:as\s+on|cutoff|reckoned\s+as\s+on)|(?:years|yrs)\s+as\s+on|crucial\s+date(?:\s+for\s+age)?)\s*[:\-–]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]20\d{2}|\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+,?\s+20\d{2})/i.exec(
        combined
      );
    if (cutoffMatch) {
      const iso = parseDateToIso(cutoffMatch[1]);
      if (iso) {
        extractedJob.ageCutoffDate = iso;
        evidence.ageCutoffDate = makeEvidence(iso, srcUrl, cutoffMatch[0], method, 'high');
      }
    }
  }

  // Age Limits
  if (extractedJob.minAge === undefined || extractedJob.maxAgeGeneral === undefined) {
    const ageRangeMatch = /\b(?:age(?:\s+limit)?)\s*[:\-–]?\s*(\d{2})\s*(?:to|-|–)\s*(\d{2})\s*(?:years|yrs)\b/i.exec(
      combined
    );
    const maxOnlyMatch = /\b(?:maximum|upper|not\s+exceeding)\s+age\s*[:\-–]?\s*(\d{2})\s*(?:years|yrs)\b/i.exec(
      combined
    );
    if (ageRangeMatch) {
      const min = Number(ageRangeMatch[1]);
      const max = Number(ageRangeMatch[2]);
      if (min >= 14 && max <= 70 && min <= max) {
        extractedJob.minAge = min;
        extractedJob.maxAgeGeneral = max;
        evidence.ageLimit = makeEvidence({ min, max }, srcUrl, ageRangeMatch[0], method, 'high');
      }
    } else if (maxOnlyMatch) {
      const max = Number(maxOnlyMatch[1]);
      if (max >= 18 && max <= 70) {
        extractedJob.maxAgeGeneral = max;
        evidence.ageLimit = makeEvidence({ max }, srcUrl, maxOnlyMatch[0], method, 'medium');
      }
    } else {
      uncertainFields.push('ageLimit');
    }
  }

  // Category Age Relaxations
  const relaxations = {
    'OBC-NCL': extractedJob.ageRelaxations?.['OBC-NCL'] ?? 0,
    SC: extractedJob.ageRelaxations?.SC ?? 0,
    ST: extractedJob.ageRelaxations?.ST ?? 0,
    EWS: extractedJob.ageRelaxations?.EWS ?? 0,
    PwBD: extractedJob.ageRelaxations?.PwBD ?? 0,
    ExServicemen: extractedJob.ageRelaxations?.ExServicemen ?? 0,
  };
  const obcRelax = /\bOBC(?:-NCL)?[^\n.;]{0,30}?(\d{1,2})\s*(?:years|yrs)\b/i.exec(combined);
  if (obcRelax && !relaxations['OBC-NCL']) relaxations['OBC-NCL'] = Math.min(30, Number(obcRelax[1]));
  const scstRelax = /\bSC\s*[/&]\s*ST[^\n.;]{0,30}?(\d{1,2})\s*(?:years|yrs)\b/i.exec(combined);
  if (scstRelax) {
    if (!relaxations.SC) relaxations.SC = Math.min(30, Number(scstRelax[1]));
    if (!relaxations.ST) relaxations.ST = Math.min(30, Number(scstRelax[1]));
  }
  const pwbdRelax = /\bPwBD[^\n.;]{0,30}?(\d{1,2})\s*(?:years|yrs)\b/i.exec(combined);
  if (pwbdRelax && !relaxations.PwBD) relaxations.PwBD = Math.min(30, Number(pwbdRelax[1]));
  extractedJob.ageRelaxations = relaxations;

  // Application Fee
  if (extractedJob.feeGeneral === undefined || extractedJob.feeGeneral === null) {
    const feeMatch =
      /\b(?:application\s+fee|exam(?:ination)?\s+fee)\s*[:\-–]?\s*(?:rs\.?|inr|₹)?\s*(\d{1,5})(?:\/-)?\b/i.exec(
        combined
      );
    if (feeMatch) {
      const fee = Number(feeMatch[1]);
      if (fee >= 0 && fee <= 25_000) {
        extractedJob.feeGeneral = fee;
        evidence.feeGeneral = makeEvidence(fee, srcUrl, feeMatch[0], method, 'medium');
      }
    }
  }
  if (/\b(sc\s*\/\s*st[^\n.;]{0,40}(?:exempt|nil|free|no\s+fee))/i.test(combined)) {
    extractedJob.feeSCST = 0;
  }
  if (/\b(female|women)[^\n.;]{0,40}(?:exempt|nil|free|no\s+fee)/i.test(combined)) {
    extractedJob.feeFemaleExempt = true;
  }
  if (/\bpwbd[^\n.;]{0,40}(?:exempt|nil|free|no\s+fee)/i.test(combined)) {
    extractedJob.feePwBDExempt = true;
  }

  // Qualification, Stream & Engineering/Diploma Branches
  if (!extractedJob.minEducation) {
    const edu = extractEducationAndStreams(combined);
    if (edu.minEducation) {
      extractedJob.minEducation = edu.minEducation;
      evidence.minEducation = makeEvidence(
        edu.minEducation,
        srcUrl,
        edu.snippet ?? edu.minEducation,
        method,
        'medium'
      );
    } else {
      uncertainFields.push('minEducation');
    }
    if (edu.allowedStreams && !extractedJob.allowedStreams) {
      extractedJob.allowedStreams = edu.allowedStreams;
    }
    if (edu.branches.length > 0 && !extractedJob.courseAndBranchRequirements) {
      extractedJob.courseAndBranchRequirements = `Eligible branches mentioned: ${edu.branches.join(', ')}`;
      evidence.courseAndBranchRequirements = makeEvidence(
        extractedJob.courseAndBranchRequirements,
        srcUrl,
        edu.branches.join(', '),
        method,
        'medium'
      );
    }
  }

  // Selection process keywords
  if (!extractedJob.selectionStages || extractedJob.selectionStages.length === 0) {
    const stages: string[] = [];
    if (/\b(cbt|computer based test|written exam(?:ination)?|preliminary)\b/i.test(combined)) {
      stages.push('Written Exam / Computer Based Test');
    }
    if (/\b(mains\s+exam|tier[- ]?ii)\b/i.test(combined)) stages.push('Mains / Tier-II Examination');
    if (/\b(skill test|typing test|trade test)\b/i.test(combined)) stages.push('Skill / Typing / Trade Test');
    if (/\b(pet|pst|physical (?:efficiency|standard) test)\b/i.test(combined)) stages.push('Physical Test (PET/PST)');
    if (/\b(interview|personality test)\b/i.test(combined)) stages.push('Interview / Personality Test');
    if (/\b(document verification|\bdv\b)\b/i.test(combined)) stages.push('Document Verification');
    if (stages.length > 0) extractedJob.selectionStages = stages;
  }

  // Summary fallback
  if (!extractedJob.summary && item.summaryText) {
    extractedJob.summary = item.summaryText.slice(0, 1500);
  }

  return {
    advtNumber,
    noticeKind,
    isCorrigendum,
    extractedJob,
    evidence,
    uncertainFields: Array.from(new Set(uncertainFields)),
    usedAiExtraction: false,
  };
}

/**
 * Optional server-side Gemini-assisted extraction for complex PDF/notice text.
 * Runs ONLY when `process.env.GEMINI_API_KEY` is configured on a backend server.
 * Always marks extracted values as `gemini_assisted` + `medium` confidence and
 * keeps the record ineligible for automatic `Verified Official Notification` status.
 */
export async function extractWithGeminiIfConfigured(
  rawText: string,
  baseResult: ExtractionOutput,
  sourceUrl: string
): Promise<ExtractionOutput> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !rawText.trim() || baseResult.uncertainFields.length === 0) {
    return baseResult;
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const prompt = `Extract ONLY explicitly stated facts from this Indian government recruitment notice text as strict JSON with keys: advtNumber, postName, vacancies (number|null), minAge (number|null), maxAgeGeneral (number|null), applicationEndDate (YYYY-MM-DD|null), minEducation (10th|12th|ITI|Diploma|Graduate|Postgraduate|Doctorate|null), payScale (string|null), courseAndBranchRequirements (string|null). Return null for any field not explicitly stated. Never guess.\n\nNOTICE TEXT:\n${rawText.slice(0, 12000)}`;

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    });

    const parsed = JSON.parse(response.text || '{}') as Record<string, unknown>;
    const mergedJob: Partial<JobNotification> = { ...baseResult.extractedJob };
    const evidence = { ...baseResult.evidence };
    let used = false;

    const assignIfMissing = <K extends keyof JobNotification>(
      key: K,
      value: JobNotification[K] | null | undefined
    ) => {
      if (value === null || value === undefined || value === '') return;
      if (mergedJob[key] !== undefined && mergedJob[key] !== null && mergedJob[key] !== '') return;
      mergedJob[key] = value;
      evidence[String(key)] = makeEvidence(
        value,
        sourceUrl,
        'AI-assisted extraction from official notice text (requires verification).',
        'gemini_assisted',
        'medium'
      );
      used = true;
    };

    if (typeof parsed.postName === 'string') assignIfMissing('postName', parsed.postName.slice(0, 160));
    if (typeof parsed.payScale === 'string') assignIfMissing('payScale', parsed.payScale.slice(0, 200));
    if (typeof parsed.vacancies === 'number' && parsed.vacancies >= 0 && parsed.vacancies <= 2_000_000) {
      assignIfMissing('vacancies', Math.round(parsed.vacancies));
    }
    if (typeof parsed.minAge === 'number' && parsed.minAge >= 14 && parsed.minAge <= 65) {
      assignIfMissing('minAge', Math.round(parsed.minAge));
    }
    if (typeof parsed.maxAgeGeneral === 'number' && parsed.maxAgeGeneral >= 14 && parsed.maxAgeGeneral <= 70) {
      assignIfMissing('maxAgeGeneral', Math.round(parsed.maxAgeGeneral));
    }
    if (typeof parsed.applicationEndDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.applicationEndDate)) {
      assignIfMissing('applicationEndDate', parsed.applicationEndDate);
    }
    if (typeof parsed.courseAndBranchRequirements === 'string') {
      assignIfMissing('courseAndBranchRequirements', parsed.courseAndBranchRequirements.slice(0, 400));
    }

    return {
      ...baseResult,
      extractedJob: mergedJob,
      evidence,
      usedAiExtraction: used,
    };
  } catch {
    return baseResult;
  }
}
