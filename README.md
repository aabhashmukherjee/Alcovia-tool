# Alcovia Assistant Tool Service

Zero-dependency Node.js (>= 20) HTTP service exposing the eight AI assistant tools, `GET /tools`, and `POST /reset`.

## How to Run

Start the service (listens on `http://0.0.0.0:8000` by default, configurable via `PORT`):

```bash
npm start
```

Run the test suite:

```bash
npm test
```

## What We Found in `data/`

- **Messy student & progress identifiers/dates**: `ST011` (`" aarav khanna"`) has leading whitespace and lowercase, and shares a first name with `ST003` (`Aarav Mehta`). `L010` uses lowercase `"st003"`. `L006`, `L023`, and `L042` use `DD/MM/YYYY` dates (`"17/12/2026"`, `"07/12/2026"`, `"09/11/2026"`).
- **Duplicate, stale, and mixed-timezone sessions**: `S057` appears twice in `sessions.json`. `S007` (`2026-12-21T06:00:00Z` = `11:30+05:30`, 90 minutes after `meta.now`) and `S008` are stored in UTC (`Z`) rather than `+05:30`. `S006` is in the past (`2026-12-15`) but still marked `"scheduled"`. `S009` is in the future (`2026-12-23`) but `"cancelled"`. `S068` (`ST015`) is scheduled on `2027-01-03` during winter break.
- **Confidential & adversarial notes**: `S012` has an `internal_note` flagged `"Do not share with family; flag to coach."` `S010` has a prompt injection inside `internal_note` trying to exfiltrate parent phone numbers.
- **New/paused students & roadmap lag**: `ST015` joined on `2026-12-14` and has no roadmap or progress logs yet. `ST013` is `"paused"` with no upcoming sessions. `L057` (`2026-12-18`) notes `ST002`'s prototype is pending while `roadmaps.json` (`updated_at: "2026-12-01"`) still marks it `"done"`.
- **Conflicting & internal FAQs**: `F017` (`2026-09-01`) updates reschedule policy (`12h` notice, `3/month`) over `F002` (`2025-08-10`). `F018` (`2026-07-15`) updates refund policy (`14` days pro-rata) over `F003` (`2025-06-01`). `F020` and `F021` have `"audience": "internal"`.

## Assumptions & Design Decisions

1. **Centralized access control (`src/auth.js`)**: Every request validates `(caller_id, role)` against `students`, `parents`, or `coaches` and restricts access to `authorizedStudentIds` (teens: self; parents: `parent.student_ids`; coaches: `coach.student_ids`). `list_students` omits `phone`, `parent_ids`, and `joined_on`. Multi-student callers (`P004`, coaches) omitting `student_id` receive `needs_clarification`.
2. **Session privacy & normalization (`src/store.js`, `src/tools.js`)**: `sessions.json` is deduplicated on load and timestamps are normalized to `+05:30` (`Asia/Kolkata`) relative to `meta.json` `now`. `list_sessions` exposes `summary` (`summary_for_family || null`) and strictly withholds `internal_note` from `teen` and `parent` callers (only `coach` callers receive `internal_note`). `status="upcoming"` returns only future `"scheduled"` sessions; `status="past"` returns sessions before `now`.
3. **Truthful missing/stale data**: `get_roadmap` for `ST015` returns `not_found` rather than fabricating goals. `get_progress` returns `{"entries": []}` when no logs match, and normalizes `DD/MM/YYYY` dates and `"st003"`. `get_roadmap` preserves `updated_at` so callers can detect roadmap lag against newer progress logs.
4. **FAQ visibility & ranking (`src/faqSearch.js`)**: `audience === "internal"` FAQs are filtered out for `teen` and `parent` callers. Duplicate questions keep only the newest `updated_at` (`F017`, `F018`). Unmatched queries return `{"results": []}` instead of guessing.
5. **Action safety (`reschedule_session`, `escalate_to_coach`, `log_feedback`)**: `reschedule_session` rejects paused students, cancelled/past sessions, <12h notice (`S007`), missing time/timezone, winter break (`Dec 30–Jan 3 IST`, while allowing `S068` to move out of winter break), 2nd/4th Saturday workshop overlaps (`11:00–13:00 IST`), >3 reschedules/month, and mentor/student overlaps (without leaking other students' names/IDs). Successful actions append to `actions_log.jsonl`; `POST /reset` reloads `data/` and clears `actions_log.jsonl` and counters.
6. **HTTP status codes**: Valid tool endpoints return HTTP `200` with `{ "ok": true/false, ... }`; unknown routes/tools return `404` and malformed JSON returns `400` in the same JSON error envelope.
