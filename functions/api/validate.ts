// POST /api/validate  { job: {...} }  -> official Nosana validation via @nosana/kit
import { validateJobDefinition } from "@nosana/kit";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "access-control-allow-origin": "*" },
  });

export const onRequestPost = async ({ request }: { request: Request }) => {
  let payload: any;
  try { payload = await request.json(); } catch { return json({ valid: false, errors: [{ message: "Body must be JSON" }] }, 400); }
  let job = payload?.job ?? payload;
  if (typeof job === "string") {
    try { job = JSON.parse(job); } catch (e) { return json({ valid: false, errors: [{ message: "Invalid JSON: " + String(e) }], warnings: [] }); }
  }
  const r: any = validateJobDefinition(job);
  const errors = (r.errors ?? []).map((e: any) => ({ path: e.path, expected: e.expected, message: typeof e.description === "string" ? e.description.trim() : undefined }));
  const warnings: string[] = [];
  if (job && typeof job === "object") {
    if (job.version && job.version !== "0.1") warnings.push('version "' + job.version + '" is unusual; official templates use "0.1".');
    const ops: any[] = Array.isArray(job.ops) ? job.ops : [];
    if (ops.length && !ops.some((op) => op?.args?.gpu === true)) warnings.push("No op sets args.gpu=true; the job will not request a GPU.");
    if (!job.meta?.system_requirements?.vram_total_mb) warnings.push("meta.system_requirements.vram_total_mb is not set.");
    if (/(PRIVATE KEY|nos_[A-Za-z0-9]{20,}|SECRET_ACCESS_KEY)/.test(JSON.stringify(job))) warnings.push("Job definition appears to contain a secret. Never pin secrets to public IPFS.");
  }
  return json({ valid: !!r.success, errors, warnings, validator: "@nosana/kit validateJobDefinition (official Nosana schema)" });
};

export const onRequestOptions = async () =>
  new Response(null, { headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" } });
