// Requests from runs in a controller's chat (task VM-3159) for the demo data: the stored event, the message that brought
// it to the controller and the controller's turn on it, at the given times. Used by `seed-ui.mjs` and browser checks.
import { ClaudeCodeAdapter } from '../packages/agent-adapters/dist/claude.js';

const adapter = new ClaudeCodeAdapter();
let n = 0;

/** Appends messages of the owner or a controller's turn to a session's transcript, 2 s apart from `at` (ms). */
export function appendTurn(transcripts, runId, at, content, result = true) {
  const raw = content.map((c) => ({
    type: c.type === 'tool_result' ? 'user' : 'assistant',
    message: {
      id: `msg_event${++n}`,
      type: 'message',
      role: c.type === 'tool_result' ? 'user' : 'assistant',
      model: 'claude-sonnet-5-5',
      content: [c],
    },
  }));
  if (result) raw.push({ type: 'result', subtype: 'success', is_error: false, duration_ms: raw.length * 2000 });
  const first = transcripts.lastSeq(runId) + 1;
  transcripts.append(
    runId,
    raw.map((msg, i) => {
      const line = JSON.stringify(msg);
      const seq = first + i;
      return { seq, at: new Date(at + (i + 1) * 2000).toISOString(), line, events: adapter.parse(line).slice(0, 64) };
    }),
  );
}

/** A `run.input` event at `at` (ms): what the owner or the master sent to the session. */
export function appendInput(db, session, at, text, { actor = 'owner', eventId, started = false } = {}) {
  const before = db.sqlite.prepare('SELECT max(rowid) AS id FROM events').get().id ?? 0;
  db.repos.events.append({
    type: 'run.input',
    project_id: session.project_id,
    actor,
    run_id: session.id,
    summary: `controller session ${session.id.slice(-6).toUpperCase()}: ${text.slice(0, 80)}`,
    data: {
      text,
      input_id: `seed-event-${++n}`,
      ...(started ? { started: true, mode: 'controller' } : {}),
      ...(eventId ? { controller_event_id: eventId } : {}),
    },
  });
  db.sqlite.prepare('UPDATE events SET ts = ? WHERE rowid > ?').run(new Date(at).toISOString(), before);
}

/**
 * One request with its turn. `e`: kind, source, title, text, state, and optionally note, urgent, tell_owner,
 * inbox_item_id, reply (the controller's last text), thread (more messages: `{ by, text }`).
 */
export function addWorkerEvent({ db, transcripts }, session, at, e) {
  const iso = (ms) => new Date(ms).toISOString();
  const row = db.repos.controllerEvents.create({ ...e, project_id: session.project_id });
  const taken = e.state !== 'new';
  const settled = taken && e.state !== 'in_work';
  const reply = e.reply ? [{ by: `controller:${session.project_id}`, text: e.reply, at: iso(at + 8000) }] : [];
  db.repos.controllerEvents.update(row.id, {
    state: e.state,
    note: e.note ?? null,
    tell_owner: e.tell_owner ?? false,
    queued: false, // never sent to a session: the demo has no node
    created_at: iso(at - 1000),
    started_at: taken ? iso(at) : null,
    settled_at: settled ? iso(at + 9000) : null,
    needs_owner_at: e.state === 'needs_you' ? iso(at + 9000) : null,
    run_ids: taken ? [session.id] : [],
    thread: [...reply, ...(e.thread ?? []).map((m, i) => ({ ...m, at: iso(at + (20 + i) * 1000) }))],
  });
  if (!taken) return row;
  appendInput(db, session, at, `[Request from a run] ${e.title}\n\n${e.text}`, { actor: 'system', eventId: row.id });
  const id = `toolu_event${++n}`;
  appendTurn(transcripts, session.id, at, [
    { type: 'tool_use', id, name: 'Bash', input: { command: `vibem controller event show ${row.id}` } },
    { type: 'tool_result', tool_use_id: id, content: `${e.title}\nstate: new` },
    ...(e.reply ? [{ type: 'text', text: e.reply }] : []),
  ]);
  return row;
}
