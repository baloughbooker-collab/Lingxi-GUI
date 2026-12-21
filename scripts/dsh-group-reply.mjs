// The development CLI sends one @member message with wait=0. A run can
// acknowledge that post long before the requested member writes a reply.
export function groupReply(run, group, page) {
  const id = run.target?.id;
  if (!id || group?.id !== id || page?.groupId !== id ||
      group.busy !== false || group.working?.length || page.running !== false ||
      (page.speaking !== null && page.speaking !== false)) return;
  const from = Date.parse(run.createdAt), to = Date.parse(run.finishedAt);
  if (!run.sessionId || !(from <= to) || !Array.isArray(page.items)) return;
  const posts = page.items.filter(m => m?.sessionId === run.sessionId && m.kind === 'user'
    && Number.isFinite(m.time) && m.time >= from && m.time <= to);
  if (posts.length !== 1) return;
  const anchor = posts[0];
  const name = /^@([^\s]+)\s/u.exec(anchor.text)?.[1];
  const members = group.members?.filter(m => m.name === name);
  if (!name || members?.length !== 1 || !members[0].id || !Number.isInteger(anchor.turn)) return;
  // line: events are intermediate progress. A later dispatch starts a new
  // boundary even when it addresses the same member in the same session.
  const replies = [];
  const lines = [];
  for (const m of page.items.slice(page.items.indexOf(anchor) + 1)) {
    if (m?.kind === 'user' || m?.sessionId !== run.sessionId) break;
    if (m.kind === 'bot' && /^line:./.test(m.messageId)) lines.push(m);
    if (m.kind !== 'bot' || !/^post:./.test(m.messageId)) continue;
    if (m.turn !== anchor.turn + 1 || m.botId !== members[0].id || m.name !== name ||
        !Number.isFinite(m.time) || m.time < anchor.time || !m.text?.trim()) return;
    replies.push(m);
  }
  const base = {groupId: id, userMessage: anchor.id, author: name}
  if (replies.length === 1) {
    const [reply] = replies
    return {status: 'reply_received', ...base, replyMessage: reply.id, summary: reply.text.trim().slice(0,240)}
  }
  // Lines are review candidates only. Early completion and direct results
  // require opposite sides of the finish timestamp.
  const out = run.output, [line] = lines
  if (replies.length || lines.length !== 1 || run.status !== 'completed' ||
      out?.truncated !== false || !Array.isArray(out.messages) ||
      line.name !== name || line.botId !== members[0].id || line.turn !== anchor.turn ||
      !Number.isFinite(line.time) || line.time < anchor.time ||
      typeof line.text !== 'string' || !line.text.trim()) return
  const [result] = out.messages
  const late = line.time > to
  if (late ? out.messages.length || out.text :
      out.messages.length !== 1 || result?.name !== name || result.botId !== line.botId ||
      result.time !== line.time || result.text !== line.text || out.text !== name + ': ' + line.text) return
  return {status: late ? 'late_line_review' : 'run_output_review', runId: run.runId,
    ...base, lineMessage: line.id, summary: line.text.trim().slice(0,240)}
}
