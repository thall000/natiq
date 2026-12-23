// Conservative Natiq-owned guardrails. Groq remains the authority on token,
// audio-duration, organization-wide and provider limits.
export const BUDGET = Object.freeze({
  day: 80,         // provider free-tier documented base: 100 requests/day
  minute: 8,       // provider free-tier documented base: 10 requests/minute
  visitor: 40,     // prevent one visitor consuming the whole daily allowance
  conversation: 65, // reserve remaining chat capacity for assessments
});
const DAY = 86400000;
const MINUTE = 60000;

export async function initBudget(client) {
  await client.batch([
    `CREATE TABLE IF NOT EXISTS natiq_ai_budget_events (
      id INTEGER PRIMARY KEY,
      scope TEXT NOT NULL,
      purpose TEXT NOT NULL,
      visitor TEXT NOT NULL,
      ts INTEGER NOT NULL
    )`,
    "CREATE INDEX IF NOT EXISTS natiq_budget_scope_ts ON natiq_ai_budget_events(scope, ts)",
    "CREATE INDEX IF NOT EXISTS natiq_budget_visitor_ts ON natiq_ai_budget_events(scope, visitor, ts)",
  ], "write");
}

export async function reserveBudget(client, { scope, purpose, visitor, now = Date.now(), limits = BUDGET }) {
  if (!["chat","audio"].includes(scope) || !["conversation","feedback","transcribe"].includes(purpose)) throw new Error("Invalid budget scope");
  const day = now - DAY;
  const minute = now - MINUTE;
  // The aggregate checks and event insertion run as one SQLite write statement,
  // so concurrent serverless instances cannot both claim the last slot.
  const args = [scope,purpose,visitor,now,
    scope,day,limits.day,
    scope,minute,limits.minute,
    scope,visitor,day,limits.visitor,
    purpose,scope,day,limits.conversation];
  const result = await client.execute({
    sql: `INSERT INTO natiq_ai_budget_events(scope,purpose,visitor,ts)
      SELECT ?,?,?,?
      WHERE (SELECT COUNT(*) FROM natiq_ai_budget_events WHERE scope=? AND ts>?) < ?
        AND (SELECT COUNT(*) FROM natiq_ai_budget_events WHERE scope=? AND ts>?) < ?
        AND (SELECT COUNT(*) FROM natiq_ai_budget_events WHERE scope=? AND visitor=? AND ts>?) < ?
        AND (? <> 'conversation' OR (SELECT COUNT(*) FROM natiq_ai_budget_events WHERE scope=? AND purpose='conversation' AND ts>?) < ?)`,
    args,
  });
  if (result.rowsAffected === 1) {
    // Store only a short-lived pseudonymous visitor identifier and request timing.
    // Prune expired events on successful reservations; never let a cleanup issue
    // undo a reservation that already counted.
    await client.execute({sql:"DELETE FROM natiq_ai_budget_events WHERE ts <= ?",args:[day]}).catch(()=>{});
    return { allowed: true };
  }
  const counts = await client.execute({
    sql: `SELECT COUNT(*) AS daily,
      SUM(CASE WHEN ts>? THEN 1 ELSE 0 END) AS recent,
      SUM(CASE WHEN visitor=? THEN 1 ELSE 0 END) AS own,
      SUM(CASE WHEN purpose='conversation' THEN 1 ELSE 0 END) AS conversation
      FROM natiq_ai_budget_events WHERE scope=? AND ts>?`,
    args: [minute, visitor, scope, day],
  });
  const row = counts.rows[0];
  const reason = Number(row.daily) >= limits.day ||
    (purpose === "conversation" && Number(row.conversation) >= limits.conversation)
      ? "budget_day" : Number(row.own) >= limits.visitor ? "budget_visitor"
      : Number(row.recent) >= limits.minute ? "budget_minute" : "budget_guard";
  return { allowed: false, reason };
}
