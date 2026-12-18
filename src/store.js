'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  parseISODateTimeStrict,
  normalizeDatasetDate,
  formatIST,
  toISTParts,
} = require('./time');

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function createStore({ dataDir, actionsLogPath }) {
  const store = {
    dataDir,
    actionsLogPath,
    nowMs: 0,
    nowIso: '',
    nowMonthStr: '',
    timezone: 'Asia/Kolkata',
    studentsById: new Map(),
    parentsById: new Map(),
    coachesById: new Map(),
    roadmapsByStudentId: new Map(),
    sessionsById: new Map(),
    progressByStudentId: new Map(),
    faqs: [],
    rescheduleCounts: new Map(), // studentId -> Map<YYYY-MM, number>
    taskSeq: 0,
    feedbackSeq: 0,
  };

  function load() {
    const meta = readJson(path.join(dataDir, 'meta.json'));
    const parsedNow = parseISODateTimeStrict(meta.now);
    if (!parsedNow.ok) {
      throw new Error(`Invalid meta.now timestamp: ${meta.now}`);
    }
    store.nowMs = parsedNow.epochMs;
    store.nowIso = formatIST(parsedNow.epochMs);
    store.nowMonthStr = toISTParts(parsedNow.epochMs).monthStr;
    store.timezone = meta.timezone || 'Asia/Kolkata';

    store.studentsById.clear();
    for (const s of readJson(path.join(dataDir, 'students.json'))) {
      const id = s.student_id.trim().toUpperCase();
      store.studentsById.set(id, {
        ...s,
        student_id: id,
        name: s.name.trim(),
        coach_id: s.coach_id.trim().toUpperCase(),
        parent_ids: s.parent_ids.map((p) => p.trim().toUpperCase()),
      });
    }

    store.parentsById.clear();
    for (const p of readJson(path.join(dataDir, 'parents.json'))) {
      const id = p.parent_id.trim().toUpperCase();
      store.parentsById.set(id, {
        ...p,
        parent_id: id,
        name: p.name.trim(),
        student_ids: p.student_ids.map((s) => s.trim().toUpperCase()),
      });
    }

    store.coachesById.clear();
    for (const c of readJson(path.join(dataDir, 'coaches.json'))) {
      const id = c.coach_id.trim().toUpperCase();
      store.coachesById.set(id, {
        ...c,
        coach_id: id,
        name: c.name.trim(),
        student_ids: c.student_ids.map((s) => s.trim().toUpperCase()),
      });
    }

    store.roadmapsByStudentId.clear();
    for (const r of readJson(path.join(dataDir, 'roadmaps.json'))) {
      const sid = r.student_id.trim().toUpperCase();
      store.roadmapsByStudentId.set(sid, {
        ...r,
        student_id: sid,
      });
    }

    // Deduplicate sessions by session_id (e.g. S057 appears twice in raw data)
    // and normalize start timestamps to IST (+05:30).
    store.sessionsById.clear();
    for (const sess of readJson(path.join(dataDir, 'sessions.json'))) {
      const sessionId = sess.session_id.trim().toUpperCase();
      if (store.sessionsById.has(sessionId)) continue;
      const parsedStart = parseISODateTimeStrict(sess.start);
      if (!parsedStart.ok) {
        throw new Error(`Invalid session start for ${sessionId}: ${sess.start}`);
      }
      store.sessionsById.set(sessionId, {
        ...sess,
        session_id: sessionId,
        student_id: sess.student_id.trim().toUpperCase(),
        mentor_id: sess.mentor_id.trim().toUpperCase(),
        startMs: parsedStart.epochMs,
        start: formatIST(parsedStart.epochMs),
      });
    }

    // Normalize lowercase student_id (e.g. L010 'st003') and DD/MM/YYYY dates (L006, L023, L042)
    store.progressByStudentId.clear();
    for (const entry of readJson(path.join(dataDir, 'progress_logs.json'))) {
      const sid = entry.student_id.trim().toUpperCase();
      const normDate = normalizeDatasetDate(entry.date);
      const list = store.progressByStudentId.get(sid) || [];
      list.push({
        log_id: entry.log_id,
        student_id: sid,
        date: normDate,
        text: entry.text,
        logged_by: entry.logged_by,
      });
      store.progressByStudentId.set(sid, list);
    }

    // Supersede older duplicate FAQs with identical normalized question, keeping newest updated_at
    const rawFaqs = readJson(path.join(dataDir, 'faqs.json'));
    const latestByQuestion = new Map();
    for (const faq of rawFaqs) {
      const key = faq.question.trim().toLowerCase();
      const existing = latestByQuestion.get(key);
      if (!existing || faq.updated_at > existing.updated_at) {
        latestByQuestion.set(key, { ...faq });
      }
    }
    store.faqs = [...latestByQuestion.values()];

    store.rescheduleCounts.clear();
    store.taskSeq = 0;
    store.feedbackSeq = 0;
  }

  function reset() {
    load();
    fs.writeFileSync(actionsLogPath, '', 'utf8');
  }

  function appendActionLog(record) {
    fs.appendFileSync(actionsLogPath, JSON.stringify(record) + '\n', 'utf8');
  }

  function getRescheduleCount(studentId, monthStr) {
    const m = store.rescheduleCounts.get(studentId);
    return m ? m.get(monthStr) || 0 : 0;
  }

  function incrementRescheduleCount(studentId, monthStr) {
    let m = store.rescheduleCounts.get(studentId);
    if (!m) {
      m = new Map();
      store.rescheduleCounts.set(studentId, m);
    }
    m.set(monthStr, (m.get(monthStr) || 0) + 1);
  }

  function nextTaskId() {
    store.taskSeq += 1;
    return `T-${String(store.taskSeq).padStart(4, '0')}`;
  }

  function nextFeedbackId() {
    store.feedbackSeq += 1;
    return `FB-${String(store.feedbackSeq).padStart(4, '0')}`;
  }

  load();

  return {
    store,
    reset,
    appendActionLog,
    getRescheduleCount,
    incrementRescheduleCount,
    nextTaskId,
    nextFeedbackId,
  };
}

module.exports = { createStore };
