import "server-only";
import { createHmac } from "node:crypto";
import { createClient } from "@libsql/client";
import { getTursoCredentials } from "./env";
import { initBudget, reserveBudget } from "./aiBudget.mjs";

// Reuse the already configured Turso connection settings. The isolated budget
// table stores no email, audio, transcript, or raw address. No new service or
// upgrade is needed. Fail closed instead of calling a paid/unguarded API if the
// budget store is unavailable.
let client;
let ready;
function budgetStore() {
  if (!client) {
    const { url, authToken } = getTursoCredentials();
    client = createClient({ url, authToken });
  }
  if (!ready) ready = initBudget(client).catch(error => { ready = undefined; throw error; });
  return ready.then(() => client);
}

export async function guardAiRequest(request, scope, purpose) {
  try {
    const secret = process.env.AUTH_SECRET;
    if (!secret) throw new Error("Budget identity secret missing");
    // Vercel provides this protected forwarding header. On other hosts use one
    // shared guest bucket unless a trusted proxy integration is configured.
    const address = process.env.VERCEL
      ? request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() || "guest"
      : "guest";
    const visitor = createHmac("sha256", secret).update(address).digest("hex").slice(0, 32);
    const db = await budgetStore();
    const result = await reserveBudget(db, { scope, purpose, visitor });
    if (result.allowed) return null;
    return Response.json(
      { error: "rate_limited", reason: result.reason, retryAfterSeconds: null },
      { status: 429, headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    console.warn("[AI budget] Quota store unavailable; AI request blocked");
    return Response.json(
      { error: "rate_limited", reason: "budget_unavailable", retryAfterSeconds: null },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}
