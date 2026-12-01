import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://foodtrack.valeyastudio.it",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

function respond(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return respond(405, { error: "Metodo non consentito." });

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? Deno.env.get("SUPABASE_SECRET_KEY");
  if (!supabaseUrl || !serviceKey) return respond(500, { error: "Configurazione server incompleta." });

  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!token) return respond(401, { error: "Accesso richiesto." });

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  if (userError || !userData.user) return respond(401, { error: "Sessione non valida." });

  const { data: adminMembership, error: membershipCheckError } = await admin
    .from("memberships")
    .select("organization_id, organizations!inner(kind)")
    .eq("user_id", userData.user.id)
    .eq("role", "admin")
    .eq("organizations.kind", "platform")
    .limit(1)
    .maybeSingle();

  if (membershipCheckError || !adminMembership) {
    return respond(403, { error: "Solo un amministratore della piattaforma può invitare utenti." });
  }

  let body: { type?: string; name?: string; email?: string; contact?: string; city?: string; supplier?: string; supplier_ids?: string[]; organization_id?: string };
  try { body = await req.json(); } catch { return respond(400, { error: "Richiesta non valida." }); }

  const type = body.type;
  const name = String(body.name ?? "").trim();
  const email = String(body.email ?? "").trim().toLowerCase();
  const supplierIds = Array.isArray(body.supplier_ids) ? [...new Set(body.supplier_ids.map((id) => String(id).trim()).filter(Boolean))] : [];
  const supplierName = String(body.supplier ?? "").trim();

  if (!["supplier", "customer"].includes(type ?? "")) return respond(400, { error: "Tipo account non valido." });
  if (name.length < 2 || name.length > 160) return respond(400, { error: "Inserisci un nome attività valido." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return respond(400, { error: "Inserisci un indirizzo email valido." });

  let existingAuthUser: { id: string; email_confirmed_at?: string | null } | null = null;
  for (let page = 1; page <= 100; page++) {
    const { data: userPage, error: userListError } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (userListError) return respond(500, { error: "Non è stato possibile verificare l'indirizzo email." });
    const match = userPage.users.find((user) => user.email?.toLowerCase() === email);
    if (match) {
      existingAuthUser = { id: match.id, email_confirmed_at: match.email_confirmed_at };
      break;
    }
    if (userPage.users.length < 1000) break;
  }
  if (existingAuthUser) {
    const { data: currentMemberships, error: currentMembershipError } = await admin
      .from("memberships").select("organization_id,role").eq("user_id", existingAuthUser.id);
    if (currentMembershipError) return respond(500, { error: "Non è stato possibile verificare le organizzazioni associate all'account." });
    if (currentMemberships?.length) {
      return respond(409, { error: "Questo indirizzo è già associato a un account FoodTrack. Non sposto automaticamente un account tra aziende." });
    }
    if (!existingAuthUser.email_confirmed_at) {
      return respond(409, { error: "Questo indirizzo è già registrato ma non verificato. Completa prima la verifica email oppure usa un altro indirizzo." });
    }
  }

  let supplierOrganizationIds: string[] = [];
  if (type === "customer") {
    if (!supplierIds.length && supplierName) {
      const { data: legacySupplier, error: legacyError } = await admin
        .from("organizations").select("id").eq("kind", "supplier").eq("name", supplierName).maybeSingle();
      if (legacyError || !legacySupplier) {
        return respond(400, { error: "Il fornitore selezionato non ha un account FoodTrack. Crea prima il fornitore e riprova." });
      }
      supplierIds.push(legacySupplier.id);
    }
    if (!supplierIds.length) return respond(400, { error: "Seleziona almeno un fornitore." });
    const { data: selectedSuppliers, error: supplierError } = await admin
      .from("organizations").select("id").eq("kind", "supplier").in("id", supplierIds);
    if (supplierError || !selectedSuppliers || selectedSuppliers.length !== supplierIds.length) {
      return respond(400, { error: "Uno o più fornitori selezionati non esistono o non sono validi." });
    }
    supplierOrganizationIds = selectedSuppliers.map((supplier) => supplier.id);
  }

  const kind = type === "supplier" ? "supplier" : "customer";
  const role = kind;
  const existingOrganizationId = type === "supplier" ? String(body.organization_id ?? "").trim() : "";
  let organization: { id: string; name: string } | null = null;
  let createdOrganization = false;

  if (existingOrganizationId) {
    const { data: existing, error: existingError } = await admin
      .from("organizations").select("id,name,kind").eq("id", existingOrganizationId).eq("kind", "supplier").maybeSingle();
    if (existingError || !existing) return respond(404, { error: "Il fornitore selezionato non esiste." });
    const { data: existingMembership, error: existingMembershipError } = await admin
      .from("memberships").select("id").eq("organization_id", existing.id).eq("role", "supplier").maybeSingle();
    if (existingMembershipError) return respond(500, { error: "Non è stato possibile verificare gli accessi esistenti." });
    if (existingMembership) return respond(409, { error: "Questo fornitore ha già un account associato." });
    organization = { id: existing.id, name: existing.name };
  } else {
    const { data: created, error: orgError } = await admin
      .from("organizations")
      .insert({ name, kind, email, city: kind === "customer" ? (String(body.city ?? "").trim() || null) : null, contact_name: kind === "supplier" ? (String(body.contact ?? "").trim() || null) : null })
      .select("id,name")
      .single();
    if (orgError || !created) {
      return respond(400, { error: orgError?.code === "23505" ? "Esiste già un'attività con questi dati." : (orgError?.message ?? "Impossibile creare l'attività.") });
    }
    organization = created;
    createdOrganization = true;
  }
  let invitedUserId: string;
  const emailSent = !existingAuthUser;
  if (existingAuthUser) {
    invitedUserId = existingAuthUser.id;
  } else {
    const { data: invited, error: inviteError } = await admin.auth.admin.inviteUserByEmail(email, {
      redirectTo: "https://foodtrack.valeyastudio.it/",
      data: { organization_name: name, account_type: kind, contact_name: String(body.contact ?? "").trim() },
    });
    if (inviteError || !invited.user) {
      if (createdOrganization) await admin.from("organizations").delete().eq("id", organization.id);
      return respond(400, { error: inviteError?.message ?? "Non è stato possibile inviare l'invito." });
    }
    invitedUserId = invited.user.id;
  }
  const { error: insertMembershipError } = await admin.from("memberships").insert({
    organization_id: organization.id,
    user_id: invitedUserId,
    role,
  });

  if (insertMembershipError) {
    if (!existingAuthUser) await admin.auth.admin.deleteUser(invitedUserId);
    if (createdOrganization) await admin.from("organizations").delete().eq("id", organization.id);
    return respond(500, { error: "Invito generato ma non è stato possibile assegnare il ruolo. L'operazione è stata annullata; controlla la configurazione del database." });
  }

  if (type === "customer") {
    const links = supplierOrganizationIds.map((supplier_organization_id) => ({
      customer_organization_id: organization.id,
      supplier_organization_id,
      active: true,
    }));
    const { error: linkError } = await admin.from("customer_suppliers").insert(links);
    if (linkError) {
      await admin.from("memberships").delete().eq("organization_id", organization.id);
      if (!existingAuthUser) await admin.auth.admin.deleteUser(invitedUserId);
      if (createdOrganization) await admin.from("organizations").delete().eq("id", organization.id);
      return respond(500, { error: "Non è stato possibile associare tutti i fornitori. L'operazione è stata annullata." });
    }
  }

  return respond(200, {
    ok: true,
    organization_id: organization.id,
    email,
    type,
    existing_organization: !createdOrganization,
    existing_auth_user: Boolean(existingAuthUser),
    email_sent: emailSent,
    message: existingAuthUser ? "Account esistente associato all'organizzazione." : "Account creato e invito inviato.",
  });
});