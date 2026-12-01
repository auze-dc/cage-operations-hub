import { assertStaffMfa } from "../_shared/staff-mfa.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...cors, "Content-Type": "application/json" },
});
const error = (message: string, status: number) => json({ ok: false, error: message }, status);
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const line = (value: string) => value.replace(/\s+/g, " ").trim();

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return error("Method not allowed.", 405);
  const authorization = req.headers.get("Authorization") || "";
  if (!/^Bearer \S+$/i.test(authorization)) return error("Sign in first.", 401);
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: authorization } },
    });
    const { data: auth } = await userClient.auth.getUser();
    if (!auth.user) return error("Sign in first.", 401);
    const mfaError = await assertStaffMfa(userClient);
    if (mfaError) return error(mfaError, 403);

    const service = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const caller = await service.from("profiles").select("role, active, organization_id").eq("id", auth.user.id).maybeSingle();
    if (caller.error) return error("Administrator access could not be verified.", 503);
    if (!caller.data?.active || caller.data.role !== "admin" || !caller.data.organization_id) {
      return error("Administrator access is required.", 403);
    }
    const org = caller.data.organization_id;
    const payload = await req.json().catch(() => null);
    if (!payload || typeof payload.applicationId !== "string" || !uuid.test(payload.applicationId)
      || !["preview", "send"].includes(payload.action)) return error("Invalid application request.", 400);
    const { applicationId, action } = payload;

    const app = await service.from("job_applications").select("id, stage, full_name, email, job_opening_id")
      .eq("id", applicationId).eq("organization_id", org).maybeSingle();
    if (app.error) return error("The application could not be checked.", 503);
    if (!app.data) return error("Application not found.", 404);
    if (app.data.stage !== "Rejected") return error("Only Not Shortlisted applicants can receive this email.", 409);

    const [job, record] = await Promise.all([
      service.from("job_openings").select("title").eq("id", app.data.job_opening_id).eq("organization_id", org).maybeSingle(),
      service.from("recruitment_rejection_emails").select("status, sent_at").eq("application_id", applicationId)
        .eq("organization_id", org).maybeSingle(),
    ]);
    if (job.error || record.error) return error("The vacancy or email history could not be checked.", 503);
    if (!job.data) return error("Vacancy not found.", 404);

    const recipient = app.data.email.trim();
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(recipient)) return error("This application has no valid email address.", 422);
    const name = line(app.data.full_name);
    const title = line(job.data.title);
    if (!name || !title) return error("The application is missing a name or job title.", 422);
    const from = Deno.env.get("RECRUITMENT_EMAIL_FROM") || Deno.env.get("EMAIL_FROM") || "CAGE HR <hr@cagemw.com>";
    const subject = `Update on your CAGE application: ${title}`;
    const text = `Dear ${name},\n\nThank you for applying for the ${title} position at CAGE and for the time you put into your application.\n\nWe’ve reviewed your application and won’t be taking it forward for this role. We appreciate your interest in CAGE and wish you all the best in your job search.\n\nKind regards,\nCAGE Recruitment`;
    // This is a comparison of the confirmed preview with the current email, not an authentication token.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([applicationId, app.data.job_opening_id, from, recipient, subject, text])));
    const revision = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    const status = record.data?.status || "unsent";
    if (action === "preview") return json({ ok: true, name, title, from, recipient, subject, text, revision, status, sentAt: record.data?.sent_at || null });
    if (payload.revision !== revision) return error("The email changed. Close and reopen the preview before sending.", 409);
    if (!["unsent", "failed"].includes(status)) return error("A send is already recorded. Reopen the preview to see its status.", 409);
    const key = Deno.env.get("RESEND_API_KEY");
    if (!key) return error("Recruitment email is not configured. Nothing was sent.", 503);

    const claim = await service.rpc("recruitment_rejection_claim", {
      p_actor: auth.user.id, p_org: org, p_application: applicationId, p_job: app.data.job_opening_id,
      p_name: app.data.full_name, p_email: app.data.email, p_title: job.data.title,
    });
    if (claim.error) return error("The email could not be reserved. Nothing was sent.", 503);
    if (!claim.data) return error("The application changed or somebody already acted. Close and reopen the preview.", 409);

    let outcome = "uncertain", providerId: string | null = null;
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST", signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `cage-rejection-${claim.data}` },
        body: JSON.stringify({ from, to: [recipient], subject, text }),
      });
      if (response.ok) {
        const result = await response.json();
        if (typeof result?.id === "string" && result.id) {
          providerId = result.id;
          outcome = "sent";
        }
      } else if ([400, 401, 403, 422, 429].includes(response.status)) {
        outcome = "failed"; // Provider definitively rejected this request.
      }
    } catch { /* A timeout or malformed success response is not safe to retry. */ }

    const sentAt = outcome === "sent" ? new Date().toISOString() : null;
    const saveOutcome = () => service.from("recruitment_rejection_emails")
      .update({ status: outcome, provider_id: providerId, sent_at: sentAt })
      .eq("application_id", applicationId).eq("organization_id", org).eq("attempt_id", claim.data)
      .select("status").maybeSingle();
    let saved = await saveOutcome();
    if (saved.error || !saved.data) saved = await saveOutcome();
    if (saved.error || !saved.data) return error("The send status could not be saved. Do not resend; ask an administrator to verify the provider log.", 503);
    if (outcome === "sent") return json({ ok: true, status: outcome, sentAt });
    if (outcome === "failed") return error("The mail provider rejected the message. Check email configuration before retrying.", 502);
    return error("Sending could not be confirmed. Do not resend; verify the provider log first.", 503);
  } catch {
    return error("The email action could not be completed. Reopen the preview to check its status.", 503);
  }
});
