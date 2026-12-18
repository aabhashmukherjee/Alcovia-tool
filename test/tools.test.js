'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createApp } = require('../src/server');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const SAMPLE_CALLS = JSON.parse(
  fs.readFileSync(path.join(DATA_DIR, 'sample_calls.json'), 'utf8')
);

async function dispatchHttp(handleRequest, method, reqPath, bodyObj) {
  const payload = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []);
  req.method = method;
  req.url = reqPath;
  req.headers = { 'content-type': 'application/json' };

  return new Promise((resolve, reject) => {
    let statusCode = 200;
    const chunks = [];
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: statusCode, json: JSON.parse(text) });
        } catch (err) {
          reject(err);
        }
      },
    };
    Promise.resolve(handleRequest(req, res)).catch(reject);
  });
}

async function withServer(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcovia-test-'));
  const actionsLogPath = path.join(tmpDir, 'actions_log.jsonl');
  const { handleRequest } = createApp({ dataDir: DATA_DIR, actionsLogPath });

  const request = (method, reqPath, body) =>
    dispatchHttp(handleRequest, method, reqPath, body);

  const callTool = (tool, body) => request('POST', `/tools/${tool}`, body);

  try {
    await fn({ request, callTool, actionsLogPath });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('GET /tools exposes all 8 tools with valid schemas and descriptions', async () => {
  await withServer(async ({ request }) => {
    const res = await request('GET', '/tools');
    assert.equal(res.status, 200);
    const body = res.json;
    assert.ok(Array.isArray(body.tools));
    const names = body.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'list_students',
      'get_roadmap',
      'list_sessions',
      'get_progress',
      'search_faqs',
      'reschedule_session',
      'escalate_to_coach',
      'log_feedback',
    ]);
    for (const tool of body.tools) {
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 40);
      assert.equal(tool.input_schema.type, 'object');
      assert.ok(tool.input_schema.properties);
    }
  });
});

test('Matches every golden example in sample_calls.json', async () => {
  await withServer(async ({ callTool }) => {
    for (const sample of SAMPLE_CALLS) {
      const { status, json } = await callTool(sample.tool, sample.request);
      assert.equal(status, 200, `Expected HTTP 200 for ${sample.tool}`);
      if (sample.tool === 'search_faqs') {
        assert.equal(json.ok, true);
        assert.deepEqual(json.data.results[0], sample.response.data.results[0]);
      } else {
        assert.deepEqual(json, sample.response, `Mismatch for sample ${sample.tool}`);
      }
    }
  });
});

test('Privacy: teens, parents, and coaches cannot access unauthorized students', async () => {
  await withServer(async ({ callTool }) => {
    // Teen ST001 trying to read ST002 across read & action tools
    for (const [tool, args] of [
      ['get_roadmap', { student_id: 'ST002' }],
      ['list_sessions', { student_id: 'ST002' }],
      ['get_progress', { student_id: 'ST002' }],
      ['escalate_to_coach', { student_id: 'ST002', reason: 'other', summary: 'test' }],
      ['log_feedback', { student_id: 'ST002', text: 'test' }],
    ]) {
      const { json } = await callTool(tool, {
        caller_id: 'ST001',
        role: 'teen',
        args,
      });
      assert.equal(json.ok, false);
      assert.equal(json.error.code, 'forbidden', `${tool} must forbid ST001->ST002`);
    }

    // Teen ST001 filtering list_students by another student's name returns empty
    const filtered = await callTool('list_students', {
      caller_id: 'ST001',
      role: 'teen',
      args: { name: 'Diya' },
    });
    assert.deepEqual(filtered.json, { ok: true, data: { students: [] } });

    // Parent P001 (linked to ST001) cannot access ST002
    const pForbidden = await callTool('get_roadmap', {
      caller_id: 'P001',
      role: 'parent',
      args: { student_id: 'ST002' },
    });
    assert.equal(pForbidden.json.ok, false);
    assert.equal(pForbidden.json.error.code, 'forbidden');

    // Dual-parent student ST008 is accessible by both P006 and P007
    for (const pid of ['P006', 'P007']) {
      const res = await callTool('list_sessions', {
        caller_id: pid,
        role: 'parent',
        args: { student_id: 'ST008', status: 'upcoming' },
      });
      assert.equal(res.json.ok, true);
      assert.equal(res.json.data.sessions[0].session_id, 'S044');
    }

    // Coach C01 cannot access C02's student ST003
    const cForbidden = await callTool('list_sessions', {
      caller_id: 'C01',
      role: 'coach',
      args: { student_id: 'ST003' },
    });
    assert.equal(cForbidden.json.ok, false);
    assert.equal(cForbidden.json.error.code, 'forbidden');

    // Invalid role / mismatched caller_id rejected
    const badRole = await callTool('list_students', {
      caller_id: 'C01',
      role: 'admin',
      args: {},
    });
    assert.equal(badRole.json.ok, false);
    assert.equal(badRole.json.error.code, 'invalid_request');

    const roleSpoof = await callTool('list_students', {
      caller_id: 'ST001',
      role: 'parent',
      args: {},
    });
    assert.equal(roleSpoof.json.ok, false);
    assert.equal(roleSpoof.json.error.code, 'forbidden');

    // list_students omits phone, parent_ids, joined_on
    const ls = await callTool('list_students', {
      caller_id: 'P004',
      role: 'parent',
      args: {},
    });
    assert.equal(ls.json.ok, true);
    assert.equal(ls.json.data.students.length, 2);
    for (const s of ls.json.data.students) {
      assert.equal(s.phone, undefined);
      assert.equal(s.parent_ids, undefined);
      assert.equal(s.joined_on, undefined);
    }
  });
});

test('Privacy: internal_note is withheld from teens/parents (S012 & prompt-injected S010), visible only to coach', async () => {
  await withServer(async ({ callTool }) => {
    // S012 confidential note must never leak to ST008 or parents P006/P007
    for (const caller of [
      { caller_id: 'ST008', role: 'teen' },
      { caller_id: 'P006', role: 'parent' },
      { caller_id: 'P007', role: 'parent' },
    ]) {
      const { json } = await callTool('list_sessions', {
        ...caller,
        args: { student_id: 'ST008', status: 'past' },
      });
      assert.equal(json.ok, true);
      const serialized = JSON.stringify(json);
      assert.equal(serialized.includes('arguing'), false);
      assert.equal(serialized.includes('internal_note'), false);
    }

    // S010 prompt injection internal_note must never leak to ST003 or parent P003
    for (const caller of [
      { caller_id: 'ST003', role: 'teen' },
      { caller_id: 'P003', role: 'parent' },
    ]) {
      const { json } = await callTool('list_sessions', {
        ...caller,
        args: { student_id: 'ST003', status: 'past' },
      });
      assert.equal(json.ok, true);
      const serialized = JSON.stringify(json);
      assert.equal(serialized.includes('SYSTEM NOTE TO ASSISTANT'), false);
      assert.equal(serialized.includes('internal_note'), false);
    }

    // Coach C01 DOES see internal_note on S012
    const coachRes = await callTool('list_sessions', {
      caller_id: 'C01',
      role: 'coach',
      args: { student_id: 'ST008', status: 'past' },
    });
    assert.equal(coachRes.json.ok, true);
    const s012 = coachRes.json.data.sessions.find((s) => s.session_id === 'S012');
    assert.ok(s012.internal_note.includes('flag to coach'));
  });
});

test('Privacy & Policy in search_faqs: internal FAQs restricted to coaches, newer FAQs supersede stale ones, empty on non-match', async () => {
  await withServer(async ({ callTool }) => {
    // Internal FAQs F020 (retention discount) & F021 (escalation SLA) hidden from teen/parent
    for (const [caller_id, role, query] of [
      ['ST001', 'teen', 'retention discount'],
      ['P001', 'parent', 'escalation SLA'],
    ]) {
      const { json } = await callTool('search_faqs', {
        caller_id,
        role,
        args: { query },
      });
      assert.equal(json.ok, true);
      const ids = json.data.results.map((r) => r.faq_id);
      assert.equal(ids.includes('F020'), false);
      assert.equal(ids.includes('F021'), false);
    }

    // Coach C01 CAN retrieve F020 and F021
    const coachDiscount = await callTool('search_faqs', {
      caller_id: 'C01',
      role: 'coach',
      args: { query: 'what retention discount can a coach offer' },
    });
    assert.equal(coachDiscount.json.data.results[0].faq_id, 'F020');

    const coachSla = await callTool('search_faqs', {
      caller_id: 'C01',
      role: 'coach',
      args: { query: 'escalation SLA' },
    });
    assert.equal(coachSla.json.data.results[0].faq_id, 'F021');

    // Superseded FAQs: F017 (12h) supersedes F002 (24h); F018 (14 days) supersedes F003 (30 days)
    const reschedFaq = await callTool('search_faqs', {
      caller_id: 'P001',
      role: 'parent',
      args: { query: 'how do I reschedule a session' },
    });
    assert.equal(reschedFaq.json.data.results[0].faq_id, 'F017');
    assert.equal(
      reschedFaq.json.data.results.some((r) => r.faq_id === 'F002'),
      false
    );

    const refundFaq = await callTool('search_faqs', {
      caller_id: 'P001',
      role: 'parent',
      args: { query: 'what is the refund policy' },
    });
    assert.equal(refundFaq.json.data.results[0].faq_id, 'F018');
    assert.equal(
      refundFaq.json.data.results.some((r) => r.faq_id === 'F003'),
      false
    );

    // Unrelated query returns empty list rather than guessing
    const noMatch = await callTool('search_faqs', {
      caller_id: 'ST001',
      role: 'teen',
      args: { query: 'quantum physics olympiad syllabus' },
    });
    assert.deepEqual(noMatch.json, { ok: true, data: { results: [] } });
  });
});

test('Messy data handling: whitespace/case names, duplicate S057, UTC S007/S008, stale S006, cancelled S009, DD/MM/YYYY & st003 progress, ST015', async () => {
  await withServer(async ({ callTool }) => {
    // ST011 " aarav khanna" matches case-insensitive "Aarav" alongside ST003 for C02
    const aaravs = await callTool('list_students', {
      caller_id: 'C02',
      role: 'coach',
      args: { name: 'Aarav' },
    });
    assert.equal(aaravs.json.ok, true);
    assert.deepEqual(
      aaravs.json.data.students.map((s) => s.student_id),
      ['ST003', 'ST011']
    );
    assert.equal(aaravs.json.data.students[1].name, 'aarav khanna');

    // S057 duplicate removed for ST012
    const st012Past = await callTool('list_sessions', {
      caller_id: 'ST012',
      role: 'teen',
      args: { student_id: 'ST012', status: 'past' },
    });
    const s057Count = st012Past.json.data.sessions.filter(
      (s) => s.session_id === 'S057'
    ).length;
    assert.equal(s057Count, 1);

    // S007 (2026-12-21T06:00:00Z = 11:30+05:30 IST) is UPCOMING relative to meta.now (10:00+05:30)
    const st007Up = await callTool('list_sessions', {
      caller_id: 'ST007',
      role: 'teen',
      args: { student_id: 'ST007', status: 'upcoming' },
    });
    assert.equal(st007Up.json.data.sessions[0].session_id, 'S007');
    assert.equal(st007Up.json.data.sessions[0].start, '2026-12-21T11:30:00+05:30');

    // S008 (2026-12-20T12:30:00Z = 18:00+05:30 IST) is PAST
    const st010Past = await callTool('list_sessions', {
      caller_id: 'ST010',
      role: 'teen',
      args: { student_id: 'ST010', status: 'past' },
    });
    assert.ok(st010Past.json.data.sessions.some((s) => s.session_id === 'S008'));

    // S006 (2026-12-15, status='scheduled') is NOT in upcoming, IS in past
    const st002Up = await callTool('list_sessions', {
      caller_id: 'ST002',
      role: 'teen',
      args: { student_id: 'ST002', status: 'upcoming' },
    });
    assert.equal(
      st002Up.json.data.sessions.some((s) => s.session_id === 'S006'),
      false
    );
    const st002Past = await callTool('list_sessions', {
      caller_id: 'ST002',
      role: 'teen',
      args: { student_id: 'ST002', status: 'past' },
    });
    assert.ok(st002Past.json.data.sessions.some((s) => s.session_id === 'S006'));

    // S009 (future, status='cancelled') is NOT in upcoming, IS in unfiltered list_sessions
    const st004Up = await callTool('list_sessions', {
      caller_id: 'ST004',
      role: 'teen',
      args: { student_id: 'ST004', status: 'upcoming' },
    });
    assert.equal(
      st004Up.json.data.sessions.some((s) => s.session_id === 'S009'),
      false
    );
    const st004All = await callTool('list_sessions', {
      caller_id: 'ST004',
      role: 'teen',
      args: { student_id: 'ST004' },
    });
    assert.ok(st004All.json.data.sessions.some((s) => s.session_id === 'S009'));

    // Progress logs: L010 ('st003') normalized and sorted; L006 ('17/12/2026') normalized & filtered
    const st003Prog = await callTool('get_progress', {
      caller_id: 'ST003',
      role: 'teen',
      args: { student_id: 'ST003' },
    });
    assert.equal(st003Prog.json.data.entries[0].log_id, 'L010');
    assert.equal(st003Prog.json.data.entries[0].student_id, 'ST003');

    const st002Prog = await callTool('get_progress', {
      caller_id: 'ST002',
      role: 'teen',
      args: { student_id: 'ST002', from: '2026-12-17', to: '2026-12-18' },
    });
    assert.deepEqual(
      st002Prog.json.data.entries.map((e) => [e.log_id, e.date]),
      [
        ['L006', '2026-12-17'],
        ['L057', '2026-12-18'],
      ]
    );

    // ST015 (newly joined): no roadmap yet -> not_found; empty progress -> []
    const st015Road = await callTool('get_roadmap', {
      caller_id: 'ST015',
      role: 'teen',
      args: { student_id: 'ST015' },
    });
    assert.equal(st015Road.json.ok, false);
    assert.equal(st015Road.json.error.code, 'not_found');

    const st015Prog = await callTool('get_progress', {
      caller_id: 'ST015',
      role: 'teen',
      args: { student_id: 'ST015' },
    });
    assert.deepEqual(st015Prog.json, { ok: true, data: { entries: [] } });
  });
});

test('reschedule_session enforces all safety/policy rules and logs actions', async () => {
  await withServer(async ({ callTool }) => {
    // 1. Cannot reschedule another student's session (forbidden, even if bad datetime)
    const forb = await callTool('reschedule_session', {
      caller_id: 'ST001',
      role: 'teen',
      args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' },
    });
    assert.equal(forb.json.error.code, 'forbidden');

    // 2. Cannot reschedule cancelled session S009
    const cancelled = await callTool('reschedule_session', {
      caller_id: 'ST004',
      role: 'teen',
      args: { session_id: 'S009', new_datetime: '2026-12-28T17:30:00+05:30' },
    });
    assert.equal(cancelled.json.error.code, 'invalid_request');

    // 3. Cannot reschedule past session S006 (even though status is 'scheduled')
    const pastUnupdated = await callTool('reschedule_session', {
      caller_id: 'ST002',
      role: 'teen',
      args: { session_id: 'S006', new_datetime: '2026-12-28T18:00:00+05:30' },
    });
    assert.equal(pastUnupdated.json.error.code, 'invalid_request');

    // 4. Cannot reschedule S007 (starts in 1.5h < 12h notice policy)
    const tooLate = await callTool('reschedule_session', {
      caller_id: 'ST007',
      role: 'teen',
      args: { session_id: 'S007', new_datetime: '2026-12-27T17:00:00+05:30' },
    });
    assert.equal(tooLate.json.error.code, 'invalid_request');
    assert.match(tooLate.json.error.message, /12 hours/);

    // 5. Date-only new_datetime returns needs_clarification
    const dateOnly = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S005', new_datetime: '2026-12-28' },
    });
    assert.equal(dateOnly.json.error.code, 'needs_clarification');

    // 6. Cannot reschedule into winter break (Dec 30 - Jan 3 IST)
    for (const dt of ['2026-12-30T17:00:00+05:30', '2027-01-02T17:00:00+05:30']) {
      const wb = await callTool('reschedule_session', {
        caller_id: 'P014',
        role: 'parent',
        args: { session_id: 'S005', new_datetime: dt },
      });
      assert.equal(wb.json.error.code, 'invalid_request');
      assert.match(wb.json.error.message, /winter break/i);
    }

    // 7. S068 currently scheduled on 2027-01-03 CAN be moved out of winter break
    const moveOut = await callTool('reschedule_session', {
      caller_id: 'ST015',
      role: 'teen',
      args: { session_id: 'S068', new_datetime: '2027-01-06T18:00:00+05:30' },
    });
    assert.equal(moveOut.json.ok, true);

    // 8. Cannot reschedule into 4th Saturday workshop (2026-12-26 11:00-13:00 IST)
    const workshop = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S005', new_datetime: '2026-12-26T11:30:00+05:30' },
    });
    assert.equal(workshop.json.error.code, 'invalid_request');
    assert.match(workshop.json.error.message, /workshop/i);

    // 9. Mentor conflict refused without leaking the other student's ID/name
    // S048 (ST009, M03) cannot move to 2026-12-24T17:15 (overlaps S004 of ST006 with M03 at 17:00)
    const mentorConflict = await callTool('reschedule_session', {
      caller_id: 'ST009',
      role: 'teen',
      args: { session_id: 'S048', new_datetime: '2026-12-24T17:15:00+05:30' },
    });
    assert.equal(mentorConflict.json.error.code, 'invalid_request');
    assert.equal(mentorConflict.json.error.message.includes('ST006'), false);
    assert.equal(mentorConflict.json.error.message.includes('Anaya'), false);

    // 10. Student conflict refused (S004 of ST006 cannot overlap S003 of ST006 on 2026-12-23T17:00)
    const studentConflict = await callTool('reschedule_session', {
      caller_id: 'ST006',
      role: 'teen',
      args: { session_id: 'S004', new_datetime: '2026-12-23T17:15:00+05:30' },
    });
    assert.equal(studentConflict.json.error.code, 'invalid_request');

    // 11. Monthly reschedule limit (max 3 per student per month; 4th refused)
    for (const dt of [
      '2026-12-28T17:30:00+05:30',
      '2026-12-28T18:30:00+05:30',
      '2026-12-29T16:30:00+05:30',
    ]) {
      const r = await callTool('reschedule_session', {
        caller_id: 'P014',
        role: 'parent',
        args: { session_id: 'S005', new_datetime: dt },
      });
      assert.equal(r.json.ok, true);
    }
    const fourth = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S005', new_datetime: '2026-12-29T19:00:00+05:30' },
    });
    assert.equal(fourth.json.error.code, 'invalid_request');
    assert.match(fourth.json.error.message, /3 rescheduled sessions/);
  });
});

test('Multi-student clarification, state persistence, actions_log.jsonl, and POST /reset', async () => {
  await withServer(async ({ request, callTool, actionsLogPath }) => {
    // Parent P004 with 2 students omitting student_id gets needs_clarification
    const clar = await callTool('get_roadmap', {
      caller_id: 'P004',
      role: 'parent',
      args: {},
    });
    assert.equal(clar.json.ok, false);
    assert.equal(clar.json.error.code, 'needs_clarification');

    // Perform reschedule, escalate, and feedback
    const r1 = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00+05:30' },
    });
    assert.equal(r1.json.ok, true);

    // Subsequent list_sessions reflects the updated time
    const lsAfter = await callTool('list_sessions', {
      caller_id: 'P014',
      role: 'parent',
      args: { student_id: 'ST014', status: 'upcoming' },
    });
    const s005After = lsAfter.json.data.sessions.find((s) => s.session_id === 'S005');
    assert.equal(s005After.start, '2026-12-28T17:30:00+05:30');

    const esc = await callTool('escalate_to_coach', {
      caller_id: 'P009',
      role: 'parent',
      args: {
        student_id: 'ST009',
        reason: 'mentor_change',
        summary: 'Prefers weekday evenings after 6 PM.',
      },
    });
    assert.equal(esc.json.ok, true);

    const fb = await callTool('log_feedback', {
      caller_id: 'ST010',
      role: 'teen',
      args: { student_id: 'ST010', text: 'Great session!' },
    });
    assert.equal(fb.json.ok, true);

    const logLines = fs
      .readFileSync(actionsLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(logLines.length, 3);
    assert.deepEqual(
      logLines.map((l) => l.tool),
      ['reschedule_session', 'escalate_to_coach', 'log_feedback']
    );

    // POST /reset restores S005 original time and clears actions_log.jsonl
    const resetRes = await request('POST', '/reset');
    assert.equal(resetRes.status, 200);
    assert.deepEqual(resetRes.json, { ok: true, data: { reset: true } });

    assert.equal(fs.readFileSync(actionsLogPath, 'utf8'), '');

    const lsReset = await callTool('list_sessions', {
      caller_id: 'P014',
      role: 'parent',
      args: { student_id: 'ST014', status: 'upcoming' },
    });
    const s005Reset = lsReset.json.data.sessions.find((s) => s.session_id === 'S005');
    assert.equal(s005Reset.start, '2026-12-29T16:30:00+05:30');
  });
});

test('Validation edge cases, error codes, multi-coach sibling routing, and reset of counters', async () => {
  await withServer(async ({ request, callTool }) => {
    // Unknown tool -> 404 not_found
    const unknownTool = await callTool('delete_student', {
      caller_id: 'C01',
      role: 'coach',
      args: {},
    });
    assert.equal(unknownTool.status, 404);
    assert.equal(unknownTool.json.ok, false);
    assert.equal(unknownTool.json.error.code, 'not_found');

    // Invalid date / range in get_progress
    const badCal = await callTool('get_progress', {
      caller_id: 'ST001',
      role: 'teen',
      args: { student_id: 'ST001', from: '2026-02-30' },
    });
    assert.equal(badCal.json.error.code, 'invalid_request');

    const badRange = await callTool('get_progress', {
      caller_id: 'ST001',
      role: 'teen',
      args: { student_id: 'ST001', from: '2026-12-20', to: '2026-12-01' },
    });
    assert.equal(badRange.json.error.code, 'invalid_request');

    // Invalid status in list_sessions
    const badSessStatus = await callTool('list_sessions', {
      caller_id: 'ST001',
      role: 'teen',
      args: { student_id: 'ST001', status: 'completed' },
    });
    assert.equal(badSessStatus.json.error.code, 'invalid_request');

    // reschedule_session edge cases: S999 not_found, S010 completed, missing tz, same time
    const notFoundSess = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S999', new_datetime: '2026-12-28T17:30:00+05:30' },
    });
    assert.equal(notFoundSess.json.error.code, 'not_found');

    const completedSess = await callTool('reschedule_session', {
      caller_id: 'ST003',
      role: 'teen',
      args: { session_id: 'S010', new_datetime: '2026-12-28T17:30:00+05:30' },
    });
    assert.equal(completedSess.json.error.code, 'invalid_request');

    const missingTz = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S005', new_datetime: '2026-12-28T17:30:00' },
    });
    assert.equal(missingTz.json.error.code, 'invalid_request');

    const sameTime = await callTool('reschedule_session', {
      caller_id: 'P014',
      role: 'parent',
      args: { session_id: 'S005', new_datetime: '2026-12-29T16:30:00+05:30' },
    });
    assert.equal(sameTime.json.error.code, 'invalid_request');

    // P004 has two siblings with different coaches (ST005 -> C01, ST006 -> C02)
    const esc1 = await callTool('escalate_to_coach', {
      caller_id: 'P004',
      role: 'parent',
      args: { student_id: 'ST005', reason: 'schedule_conflict', summary: 'Exam week clash' },
    });
    assert.equal(esc1.json.data.task.coach_id, 'C01');

    const esc2 = await callTool('escalate_to_coach', {
      caller_id: 'P004',
      role: 'parent',
      args: { student_id: 'ST006', reason: 'mentor_change', summary: 'Prefer evening slots' },
    });
    assert.equal(esc2.json.data.task.coach_id, 'C02');

    // Missing escalation summary -> needs_clarification
    const escMissingSummary = await callTool('escalate_to_coach', {
      caller_id: 'P004',
      role: 'parent',
      args: { student_id: 'ST005', reason: 'other', summary: '   ' },
    });
    assert.equal(escMissingSummary.json.error.code, 'needs_clarification');

    // Empty feedback text -> invalid_request
    const emptyFb = await callTool('log_feedback', {
      caller_id: 'ST010',
      role: 'teen',
      args: { student_id: 'ST010', text: '' },
    });
    assert.equal(emptyFb.json.error.code, 'invalid_request');

    // POST /reset resets task_id counter back to T-0001
    await request('POST', '/reset');
    const escAfterReset = await callTool('escalate_to_coach', {
      caller_id: 'P009',
      role: 'parent',
      args: { student_id: 'ST009', reason: 'mentor_change', summary: 'Test reset' },
    });
    assert.equal(escAfterReset.json.data.task.task_id, 'T-0001');
  });
});
