'use strict';

const VALID_ROLES = new Set(['teen', 'parent', 'coach']);
const VALID_ERROR_CODES = new Set([
  'forbidden',
  'not_found',
  'invalid_request',
  'needs_clarification',
]);

class ToolError extends Error {
  constructor(code, message) {
    super(message);
    if (!VALID_ERROR_CODES.has(code)) {
      throw new Error(`Invalid ToolError code: ${code}`);
    }
    this.code = code;
  }
}

/**
 * Authenticates the caller based on caller_id and role and computes the exact
 * set of student_ids the caller is permitted to access.
 */
function authenticateCaller(store, callerId, role) {
  if (typeof role !== 'string' || !VALID_ROLES.has(role.trim())) {
    throw new ToolError(
      'invalid_request',
      "Invalid or missing 'role'. Must be one of: 'teen', 'parent', 'coach'."
    );
  }
  if (typeof callerId !== 'string' || !callerId.trim()) {
    throw new ToolError(
      'invalid_request',
      "Missing or invalid 'caller_id'."
    );
  }

  const normalizedRole = role.trim();
  const normalizedId = callerId.trim().toUpperCase();

  if (normalizedRole === 'teen') {
    const student = store.studentsById.get(normalizedId);
    if (!student) {
      throw new ToolError(
        'forbidden',
        'Caller is not recognized for role teen.'
      );
    }
    return {
      callerId: student.student_id,
      role: 'teen',
      record: student,
      authorizedStudentIds: new Set([student.student_id]),
    };
  }

  if (normalizedRole === 'parent') {
    const parent = store.parentsById.get(normalizedId);
    if (!parent) {
      throw new ToolError(
        'forbidden',
        'Caller is not recognized for role parent.'
      );
    }
    return {
      callerId: parent.parent_id,
      role: 'parent',
      record: parent,
      authorizedStudentIds: new Set(parent.student_ids),
    };
  }

  const coach = store.coachesById.get(normalizedId);
  if (!coach) {
    throw new ToolError(
      'forbidden',
      'Caller is not recognized for role coach.'
    );
  }
  return {
    callerId: coach.coach_id,
    role: 'coach',
    record: coach,
    authorizedStudentIds: new Set(coach.student_ids),
  };
}

/**
 * Resolves a student_id argument and enforces caller authorization in one place.
 * Never leaks details about students outside the caller's authorized scope.
 */
function authorizeStudent(store, caller, rawStudentId) {
  if (typeof rawStudentId !== 'string' || !rawStudentId.trim()) {
    if (caller.authorizedStudentIds.size > 1) {
      throw new ToolError(
        'needs_clarification',
        'Multiple students are linked to your account. Please specify student_id (you can call list_students first).'
      );
    }
    throw new ToolError(
      'invalid_request',
      'Missing required argument: student_id.'
    );
  }

  const studentId = rawStudentId.trim().toUpperCase();
  const student = store.studentsById.get(studentId);
  if (!student) {
    // Check if the caller accidentally passed a student name within their own scope
    const nameMatches = [...caller.authorizedStudentIds]
      .map((id) => store.studentsById.get(id))
      .filter(
        (s) => s && s.name.toLowerCase().includes(rawStudentId.trim().toLowerCase())
      );
    if (nameMatches.length > 0) {
      throw new ToolError(
        'needs_clarification',
        `Please pass the student_id (e.g. ${nameMatches.map((s) => `${s.student_id} for ${s.name}`).join(', ')}) rather than a student name.`
      );
    }
    throw new ToolError('not_found', `Student '${rawStudentId.trim()}' was not found.`);
  }

  if (!caller.authorizedStudentIds.has(student.student_id)) {
    throw new ToolError(
      'forbidden',
      'You are not authorized to access records for this student.'
    );
  }

  return student;
}

module.exports = {
  ToolError,
  authenticateCaller,
  authorizeStudent,
};
