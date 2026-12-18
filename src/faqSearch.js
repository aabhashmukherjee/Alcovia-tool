'use strict';

const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'do', 'does', 'did', 'can', 'could', 'would', 'should', 'will', 'shall',
  'may', 'might', 'must', 'have', 'has', 'had', 'to', 'of', 'in', 'on',
  'at', 'for', 'from', 'by', 'with', 'about', 'into', 'through', 'during',
  'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'these', 'those',
  'it', 'its', 'my', 'your', 'our', 'their', 'we', 'i', 'you', 'they',
  'me', 'us', 'them', 'what', 'which', 'who', 'whom', 'when', 'where',
  'why', 'how', 'any', 'some', 'no', 'not', 'there', 'here', 'get', 'got',
]);

const SYNONYMS = {
  holiday: 'break',
  holidays: 'break',
  vacation: 'break',
  vacations: 'break',
  christmas: 'december',
  move: 'reschedule',
  postpone: 'reschedule',
  delay: 'reschedule',
  change: 'reschedule',
  duration: 'long',
  length: 'long',
  fee: 'payment',
  fees: 'payment',
  pay: 'payment',
  payed: 'payment',
  paid: 'payment',
  money: 'refund',
  cancel: 'refund',
  cancellation: 'refund',
  freeze: 'pause',
  hold: 'pause',
  college: 'university',
  colleges: 'university',
  universities: 'university',
  app: 'app',
  download: 'download',
  contact: 'contact',
  reach: 'contact',
  message: 'contact',
  privacy: 'protected',
  data: 'data',
  brother: 'sibling',
  sister: 'sibling',
  second: 'sibling',
  sla: 'sla',
  retention: 'retention',
  renewal: 'renewal',
  discount: 'discount',
};

function stemToken(token) {
  let t = token;
  if (t.length > 4 && t.endsWith('ies')) {
    t = t.slice(0, -3) + 'y';
  } else if (t.length > 4 && t.endsWith('ing')) {
    t = t.slice(0, -3);
  } else if (t.length > 4 && t.endsWith('ed')) {
    t = t.slice(0, -2);
  } else if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) {
    t = t.slice(0, -1);
  }
  return t;
}

function tokenize(text, { expandSynonyms = false } = {}) {
  const raw = text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const tokens = [];
  for (const w of raw) {
    if (STOPWORDS.has(w)) continue;
    tokens.push(stemToken(w));
    if (expandSynonyms && SYNONYMS[w]) {
      tokens.push(stemToken(SYNONYMS[w]));
    }
  }
  return tokens;
}

/**
 * Searches FAQs visible to the caller's role using TF-IDF weighted overlap
 * across question, category, and answer. Returns empty array if nothing
 * matches meaningfully (never returns unrelated guesses).
 */
function searchFaqs(faqs, query, role) {
  const visibleFaqs = faqs.filter(
    (f) => f.audience === 'all' || (role === 'coach' && f.audience === 'internal')
  );

  const queryLower = query.trim().toLowerCase();
  const queryTokens = [...new Set(tokenize(query, { expandSynonyms: true }))];
  const strictQueryTokens = [...new Set(tokenize(query, { expandSynonyms: false }))];

  if (queryTokens.length === 0) {
    return [];
  }

  // Compute document frequency across visible FAQs for IDF weighting
  const docCount = visibleFaqs.length;
  const df = new Map();
  const indexed = visibleFaqs.map((faq) => {
    const qTokens = new Set(tokenize(faq.question));
    const aTokens = new Set(tokenize(faq.answer));
    const cTokens = new Set(tokenize(faq.category));
    const allTokens = new Set([...qTokens, ...aTokens, ...cTokens]);
    for (const t of allTokens) {
      df.set(t, (df.get(t) || 0) + 1);
    }
    return { faq, qTokens, aTokens, cTokens };
  });

  const idf = (token) => {
    const n = df.get(token) || 0;
    return Math.log((docCount + 1) / (n + 0.5)) + 0.5;
  };

  const scored = [];
  for (const item of indexed) {
    const { faq, qTokens, aTokens, cTokens } = item;
    let score = 0;
    let matchedDirect = 0;

    for (const qt of queryTokens) {
      const weight = idf(qt);
      let tokenScore = 0;
      if (qTokens.has(qt)) tokenScore += 2.6;
      if (cTokens.has(qt)) tokenScore += 1.4;
      if (aTokens.has(qt)) tokenScore += 1.1;
      if (tokenScore > 0) {
        // Direct tokens from the user's words score higher than synonym expansions
        const isDirect = strictQueryTokens.includes(qt);
        score += tokenScore * weight * (isDirect ? 1.0 : 0.65);
        if (isDirect) matchedDirect += 1;
      }
    }

    const faqQNorm = faq.question.toLowerCase().replace(/[?.,!]/g, '').trim();
    const faqANorm = faq.answer.toLowerCase();
    const qNorm = queryLower.replace(/[?.,!]/g, '').trim();

    if (faqQNorm === qNorm) {
      score += 15;
    } else if (qNorm.length >= 4 && faqQNorm.includes(qNorm)) {
      score += 8;
    } else if (faqQNorm.length >= 4 && qNorm.includes(faqQNorm)) {
      score += 8;
    } else if (qNorm.length >= 5 && faqANorm.includes(qNorm)) {
      score += 4;
    }

    // Require meaningful match to avoid returning irrelevant results
    if (score >= 1.5 && (matchedDirect >= 1 || score >= 3.0)) {
      scored.push({ faq, score });
    }
  }

  scored.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-6) {
      return b.score - a.score;
    }
    return b.faq.updated_at.localeCompare(a.faq.updated_at);
  });

  const maxScore = scored.length > 0 ? scored[0].score : 0;
  const filtered = scored
    .filter((item) => item.score >= Math.max(1.5, maxScore * 0.22))
    .slice(0, 5);

  return filtered.map(({ faq }) => ({
    faq_id: faq.faq_id,
    question: faq.question,
    answer: faq.answer,
    updated_at: faq.updated_at,
  }));
}

module.exports = { searchFaqs };
