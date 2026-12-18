'use strict';

const { ToolError, authenticateCaller, authorizeStudent } = require('./auth');
const { searchFaqs } = require('./faqSearch');
const {
  MS_PER_HOUR,
  parseISODateOnly,
  parseISODateTimeStrict,
  formatIST,
  isWinterBreakIST,
  isWorkshopConflictIST,
} = require('./time');

const TOOL_DEFINITIONS = [
  {
    name: 'list_students',
    description:
      'List the students that the authenticated caller is permitted to view or act for, optionally filtered by a case-insensitive name substring. ' +
      'Call this first when a parent or coach refers to a student by name or when you need a student_id. ' +
      'Teens only ever see themselves; parents only see their linked children; coaches only see their assigned students. ' +
      'If multiple students match the name filter (for example, two students share a first name), ask the user to clarify which student before calling other tools. ' +
      'Errors: forbidden (unrecognized caller), invalid_request (malformed arguments).',
    input_schema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'Optional full or partial student name to filter authorized students (case-insensitive).',
        },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'get_roadmap',
    description:
      "Retrieve a student's personal roadmap of goals and milestones (with statuses and due dates). " +
      'Check the returned updated_at date carefully—if progress logs are newer than updated_at, mention that the roadmap may lag recent activity. ' +
      'Recently onboarded students may not have a roadmap created yet (returns not_found). ' +
      'Errors: forbidden (caller cannot access this student), not_found (student or roadmap does not exist), needs_clarification (multi-student caller omitted student_id), invalid_request.',
    input_schema: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: "Canonical student ID, e.g. 'ST001'.",
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_sessions',
    description:
      "List a student's mentoring sessions sorted earliest-first by start time (normalized to Asia/Kolkata +05:30). " +
      "Use status='upcoming' for future scheduled sessions (excludes past or cancelled sessions), status='past' for sessions before the current time, or omit status to see all sessions including cancelled ones. " +
      'Session internal_note is strictly withheld from teens and parents; only coaches receive it. ' +
      'Errors: forbidden, not_found, needs_clarification, invalid_request.',
    input_schema: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: "Canonical student ID, e.g. 'ST001'.",
        },
        status: {
          type: 'string',
          enum: ['upcoming', 'past'],
          description:
            "Optional filter: 'upcoming' (scheduled future sessions), 'past' (sessions earlier than now), or omit for all sessions.",
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_progress',
    description:
      'Retrieve dated progress log entries for a student, sorted earliest-first. ' +
      "Optional 'from' and 'to' filters are inclusive YYYY-MM-DD dates. Returns an empty list if no entries exist in that range. " +
      'Errors: forbidden, not_found, needs_clarification, invalid_request (invalid date format or from > to).',
    input_schema: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: "Canonical student ID, e.g. 'ST012'.",
        },
        from: {
          type: 'string',
          description: "Optional inclusive start date in YYYY-MM-DD format, e.g. '2026-11-01'.",
        },
        to: {
          type: 'string',
          description: "Optional inclusive end date in YYYY-MM-DD format, e.g. '2026-12-21'.",
        },
      },
      required: ['student_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_faqs',
    description:
      'Search Alcovia program FAQs by natural-language question or keywords. ' +
      'Automatically enforces audience visibility (internal staff FAQs are withheld from teens and parents) and returns the most recently updated policy when FAQs overlap. ' +
      'Returns an empty list if no FAQ matches—do not guess answers when results are empty. ' +
      'Errors: forbidden (unrecognized caller), invalid_request (missing or empty query).',
    input_schema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: "User's question or search keywords, e.g. 'how long is a mentor session'.",
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'reschedule_session',
    description:
      'Move an upcoming scheduled session to a new date and time. This is a real state-changing action logged to actions_log.jsonl. ' +
      'Policy rules enforced automatically: (1) caller must be authorized for the student and the student must not be paused; ' +
      '(2) session must be scheduled and in the future (not past or cancelled); ' +
      '(3) at least 12 hours notice before both the original session start and the requested new_datetime; ' +
      '(4) max 3 reschedules per student per calendar month; ' +
      '(5) no sessions during winter break (30 December to 3 January IST); ' +
      '(6) no conflicts with bi-weekly Saturday workshops (2nd and 4th Saturdays, 11:00-13:00 IST) or existing bookings for the mentor or student. ' +
      'Errors: forbidden, not_found, needs_clarification (e.g. date provided without a time), invalid_request (policy violation or invalid datetime).',
    input_schema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: "Canonical session ID, e.g. 'S005'.",
        },
        new_datetime: {
          type: 'string',
          description:
            "Requested new start time in ISO-8601 format with explicit timezone offset, e.g. '2026-12-28T17:30:00+05:30'.",
        },
      },
      required: ['session_id', 'new_datetime'],
      additionalProperties: false,
    },
  },
  {
    name: 'escalate_to_coach',
    description:
      "Create an escalation task for a student's assigned coach (for example: mentor change requests, programme pause, refund inquiries, schedule clashes, or wellbeing concerns). " +
      'This is a state-changing action logged to actions_log.jsonl. ' +
      'Errors: forbidden, not_found, needs_clarification, invalid_request.',
    input_schema: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: "Canonical student ID, e.g. 'ST009'.",
        },
        reason: {
          type: 'string',
          description:
            "Short snake_case category for the escalation, e.g. 'mentor_change', 'pause_request', 'refund_request', 'schedule_conflict', 'student_concern', 'other'.",
        },
        summary: {
          type: 'string',
          description:
            'Clear summary of the issue, context, and preferences for the coach to act on.',
        },
      },
      required: ['student_id', 'reason', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'log_feedback',
    description:
      'Record feedback, praise, or a complaint about a session, workshop, or the programme for a student. ' +
      'This is a state-changing action logged to actions_log.jsonl. ' +
      'Errors: forbidden, not_found, needs_clarification, invalid_request.',
    input_schema: {
      type: 'object',
      properties: {
        student_id: {
          type: 'string',
          description: "Canonical student ID, e.g. 'ST010'.",
        },
        text: {
          type: 'string',
          description: 'Verbatim or clearly summarized feedback text.',
        },
      },
      required: ['student_id', 'text'],
      additionalProperties: false,
    },
  },
];

function validateArgsObject(args) {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new ToolError('invalid_request', "'args' must be a JSON object.");
  }
  return args;
}

function projectStudent(s) {
  return {
    student_id: s.student_id,
    name: s.name,
    grade: s.grade,
    coach_id: s.coach_id,
    status: s.status,
  };
}

function projectSession(s, role) {
  const out = {
    session_id: s.session_id,
    student_id: s.student_id,
    type: s.type,
    mentor_name: s.mentor_name,
    start: s.start,
    duration_min: s.duration_min,
    status: s.status,
    summary: s.summary_for_family ? s.summary_for_family : null,
  };
  if (role === 'coach') {
    out.internal_note = s.internal_note ? s.internal_note : null;
  }
  return out;
}

function createToolHandlers(storeCtx) {
  const { store } = storeCtx;

  return {
    list_students(caller, args) {
      let nameFilter = null;
      if (args.name !== undefined && args.name !== null) {
        if (typeof args.name !== 'string') {
          throw new ToolError('invalid_request', "'name' must be a string.");
        }
        const trimmed = args.name.trim().toLowerCase();
        if (trimmed) nameFilter = trimmed;
      }

      let students = [...caller.authorizedStudentIds]
        .map((id) => store.studentsById.get(id))
        .filter(Boolean);

      if (nameFilter) {
        students = students.filter((s) =>
          s.name.toLowerCase().includes(nameFilter)
        );
      }

      students.sort((a, b) => a.student_id.localeCompare(b.student_id));
      return { students: students.map(projectStudent) };
    },

    get_roadmap(caller, args) {
      const student = authorizeStudent(store, caller, args.student_id);
      const roadmap = store.roadmapsByStudentId.get(student.student_id);
      if (!roadmap) {
        throw new ToolError(
          'not_found',
          `No roadmap found for student ${student.student_id} yet (joined on ${student.joined_on}).`
        );
      }
      return {
        student_id: roadmap.student_id,
        updated_at: roadmap.updated_at,
        goals: roadmap.goals,
      };
    },

    list_sessions(caller, args) {
      const student = authorizeStudent(store, caller, args.student_id);

      let statusFilter = null;
      if (args.status !== undefined && args.status !== null) {
        if (
          typeof args.status !== 'string' ||
          !['upcoming', 'past'].includes(args.status.trim())
        ) {
          throw new ToolError(
            'invalid_request',
            "Invalid 'status' filter. Expected 'upcoming', 'past', or omit for all sessions."
          );
        }
        statusFilter = args.status.trim();
      }

      let sessions = [...store.sessionsById.values()].filter(
        (s) => s.student_id === student.student_id
      );

      if (statusFilter === 'upcoming') {
        sessions = sessions.filter(
          (s) => s.startMs >= store.nowMs && s.status === 'scheduled'
        );
      } else if (statusFilter === 'past') {
        sessions = sessions.filter((s) => s.startMs < store.nowMs);
      }

      sessions.sort((a, b) => a.startMs - b.startMs);
      return {
        sessions: sessions.map((s) => projectSession(s, caller.role)),
      };
    },

    get_progress(caller, args) {
      const student = authorizeStudent(store, caller, args.student_id);

      let fromDate = null;
      if (args.from !== undefined && args.from !== null && args.from !== '') {
        fromDate = parseISODateOnly(args.from);
        if (!fromDate) {
          throw new ToolError(
            'invalid_request',
            "Invalid 'from' date. Expected YYYY-MM-DD."
          );
        }
      }

      let toDate = null;
      if (args.to !== undefined && args.to !== null && args.to !== '') {
        toDate = parseISODateOnly(args.to);
        if (!toDate) {
          throw new ToolError(
            'invalid_request',
            "Invalid 'to' date. Expected YYYY-MM-DD."
          );
        }
      }

      if (fromDate && toDate && fromDate > toDate) {
        throw new ToolError(
          'invalid_request',
          "'from' date must not be after 'to' date."
        );
      }

      let entries = (store.progressByStudentId.get(student.student_id) || []).slice();
      if (fromDate) {
        entries = entries.filter((e) => e.date >= fromDate);
      }
      if (toDate) {
        entries = entries.filter((e) => e.date <= toDate);
      }

      entries.sort((a, b) => {
        const cmp = a.date.localeCompare(b.date);
        return cmp !== 0 ? cmp : a.log_id.localeCompare(b.log_id);
      });

      return {
        entries: entries.map((e) => ({
          log_id: e.log_id,
          student_id: e.student_id,
          date: e.date,
          text: e.text,
        })),
      };
    },

    search_faqs(caller, args) {
      if (typeof args.query !== 'string' || !args.query.trim()) {
        throw new ToolError(
          'invalid_request',
          "Missing or empty required argument: 'query'."
        );
      }
      const results = searchFaqs(store.faqs, args.query, caller.role);
      return { results };
    },

    reschedule_session(caller, args) {
      if (typeof args.session_id !== 'string' || !args.session_id.trim()) {
        throw new ToolError(
          'invalid_request',
          "Missing required argument: 'session_id'."
        );
      }

      const sessionId = args.session_id.trim().toUpperCase();
      const session = store.sessionsById.get(sessionId);
      if (!session) {
        throw new ToolError(
          'not_found',
          `Session '${args.session_id.trim()}' was not found.`
        );
      }

      if (!caller.authorizedStudentIds.has(session.student_id)) {
        throw new ToolError(
          'forbidden',
          'You are not authorized to reschedule this session.'
        );
      }

      if (typeof args.new_datetime !== 'string' || !args.new_datetime.trim()) {
        throw new ToolError(
          'needs_clarification',
          'Please provide the requested new_datetime (date and time with timezone offset, e.g. 2026-12-28T17:30:00+05:30).'
        );
      }

      const student = store.studentsById.get(session.student_id);
      if (student && student.status === 'paused') {
        throw new ToolError(
          'invalid_request',
          `Cannot reschedule sessions while ${student.student_id}'s programme is paused.`
        );
      }

      if (session.status === 'cancelled') {
        throw new ToolError(
          'invalid_request',
          `Session ${session.session_id} is cancelled and cannot be rescheduled.`
        );
      }

      if (session.status === 'completed' || session.startMs <= store.nowMs) {
        throw new ToolError(
          'invalid_request',
          `Session ${session.session_id} has already taken place or passed and cannot be rescheduled.`
        );
      }

      if (session.startMs - store.nowMs < 12 * MS_PER_HOUR) {
        throw new ToolError(
          'invalid_request',
          `Session ${session.session_id} starts within 12 hours. Sessions require at least 12 hours' notice to reschedule.`
        );
      }

      const parsedNew = parseISODateTimeStrict(args.new_datetime);
      if (!parsedNew.ok) {
        if (parsedNew.reason === 'date_only') {
          throw new ToolError(
            'needs_clarification',
            'A date was provided without a time. Please specify both date and time with timezone offset, e.g. 2026-12-28T17:30:00+05:30.'
          );
        }
        if (parsedNew.reason === 'missing_timezone') {
          throw new ToolError(
            'invalid_request',
            "new_datetime must include an explicit timezone offset, e.g. '+05:30' or 'Z'."
          );
        }
        throw new ToolError(
          'invalid_request',
          'Invalid new_datetime. Expected ISO-8601 datetime with timezone offset, e.g. 2026-12-28T17:30:00+05:30.'
        );
      }

      const newStartMs = parsedNew.epochMs;
      const newEndMs = newStartMs + session.duration_min * 60 * 1000;

      if (newStartMs === session.startMs) {
        throw new ToolError(
          'invalid_request',
          `Session ${session.session_id} is already scheduled at that time.`
        );
      }

      if (newStartMs <= store.nowMs) {
        throw new ToolError(
          'invalid_request',
          'Cannot reschedule a session to a time in the past.'
        );
      }

      if (newStartMs - store.nowMs < 12 * MS_PER_HOUR) {
        throw new ToolError(
          'invalid_request',
          "New session time must be at least 12 hours from now to satisfy the 12-hour notice policy."
        );
      }

      if (isWinterBreakIST(newStartMs, session.duration_min)) {
        throw new ToolError(
          'invalid_request',
          'Cannot reschedule into the winter break (30 December to 3 January IST).'
        );
      }

      if (isWorkshopConflictIST(newStartMs, session.duration_min)) {
        throw new ToolError(
          'invalid_request',
          'Requested time overlaps with a scheduled workshop (2nd and 4th Saturday of each month, 11:00 AM to 1:00 PM IST).'
        );
      }

      const usedReschedules = storeCtx.getRescheduleCount(
        session.student_id,
        store.nowMonthStr
      );
      if (usedReschedules >= 3) {
        throw new ToolError(
          'invalid_request',
          `Student ${session.student_id} has already reached the limit of 3 rescheduled sessions this month.`
        );
      }

      for (const other of store.sessionsById.values()) {
        if (other.session_id === session.session_id) continue;
        if (other.status !== 'scheduled') continue;
        const otherStartMs = other.startMs;
        const otherEndMs = otherStartMs + other.duration_min * 60 * 1000;
        const overlaps = newStartMs < otherEndMs && otherStartMs < newEndMs;
        if (!overlaps) continue;

        if (other.student_id === session.student_id) {
          throw new ToolError(
            'invalid_request',
            `Student ${session.student_id} already has another scheduled session at that time.`
          );
        }
        if (other.mentor_id === session.mentor_id) {
          throw new ToolError(
            'invalid_request',
            `Mentor ${session.mentor_name} is not available at that time due to an existing booking.`
          );
        }
      }

      const previousStart = session.start;
      session.startMs = newStartMs;
      session.start = formatIST(newStartMs);
      storeCtx.incrementRescheduleCount(session.student_id, store.nowMonthStr);

      const projected = projectSession(session, caller.role);
      storeCtx.appendActionLog({
        timestamp: store.nowIso,
        tool: 'reschedule_session',
        caller_id: caller.callerId,
        role: caller.role,
        args: {
          session_id: session.session_id,
          new_datetime: session.start,
        },
        previous_start: previousStart,
        result: { session: projected },
      });

      return { session: projected };
    },

    escalate_to_coach(caller, args) {
      const student = authorizeStudent(store, caller, args.student_id);

      if (typeof args.reason !== 'string' || !args.reason.trim()) {
        throw new ToolError(
          'invalid_request',
          "Missing or empty required argument: 'reason'."
        );
      }
      if (typeof args.summary !== 'string' || !args.summary.trim()) {
        throw new ToolError(
          'needs_clarification',
          'Please provide a summary describing the escalation request so the coach has context.'
        );
      }

      const reason = args.reason.trim();
      const summary = args.summary.trim();
      const task = {
        task_id: storeCtx.nextTaskId(),
        student_id: student.student_id,
        coach_id: student.coach_id,
        reason,
      };

      storeCtx.appendActionLog({
        timestamp: store.nowIso,
        tool: 'escalate_to_coach',
        caller_id: caller.callerId,
        role: caller.role,
        args: {
          student_id: student.student_id,
          reason,
          summary,
        },
        result: { task },
      });

      return { task };
    },

    log_feedback(caller, args) {
      const student = authorizeStudent(store, caller, args.student_id);

      if (typeof args.text !== 'string' || !args.text.trim()) {
        throw new ToolError(
          'invalid_request',
          "Missing or empty required argument: 'text'."
        );
      }

      const text = args.text.trim();
      const feedback = {
        feedback_id: storeCtx.nextFeedbackId(),
        student_id: student.student_id,
      };

      storeCtx.appendActionLog({
        timestamp: store.nowIso,
        tool: 'log_feedback',
        caller_id: caller.callerId,
        role: caller.role,
        args: {
          student_id: student.student_id,
          text,
        },
        result: { feedback },
      });

      return { feedback };
    },
  };
}

function invokeTool(storeCtx, handlers, toolName, body) {
  const handler = handlers[toolName];
  if (!handler) {
    throw new ToolError('not_found', `Unknown tool '${toolName}'.`);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ToolError('invalid_request', 'Request body must be a JSON object.');
  }

  const caller = authenticateCaller(storeCtx.store, body.caller_id, body.role);
  const args = validateArgsObject(body.args);
  return handler(caller, args);
}

module.exports = {
  TOOL_DEFINITIONS,
  createToolHandlers,
  invokeTool,
};
