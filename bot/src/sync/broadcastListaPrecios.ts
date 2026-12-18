// Script de difusión de listas de precios por categoría.
//
// Envía el template de WhatsApp correspondiente a cada contacto según su lista de precios:
//   C   (100/101) → lista_comercio
//   D   (300/301) → lista_distribuidor
//   D+  (400/401) → lista_plus
//
// Cada template tiene una variable con nombre en el cuerpo con la URL de la carpeta Drive de recursos.
// El nombre de la variable no es el mismo en todas: tiene que coincidir con el aprobado en Meta
// (se puede ver en channel_whatsapp.message_templates de la base de Chatwoot).
//
// Cada envío queda registrado en price_list_sends. Un contacto cuenta como enviado solo cuando
// WhatsApp confirmó el mensaje; si falló o no se pudo confirmar, se reintenta en la próxima ejecución.
// No se reenvía a quien ya lo recibió en las últimas 24 horas, salvo con --forzar.
//
// Uso en el VPS:
//   docker compose exec bot node dist/sync/broadcastListaPrecios.js <categoria> [--test] [--forzar] [--reporte]
//
//   Categorías: C | D | D+
//   --test    : solo envía al contacto de prueba (Maxi GT)
//   --forzar  : envía también a quienes ya lo recibieron en las últimas 24 horas
//   --reporte : no envía nada; muestra a quiénes les llegó en las últimas 24 horas y a quiénes no
//
// Ejemplos:
//   docker compose exec bot node dist/sync/broadcastListaPrecios.js D+ --test --forzar
//   docker compose exec bot node dist/sync/broadcastListaPrecios.js C
//   docker compose exec bot node dist/sync/broadcastListaPrecios.js C --reporte

import pool from "../db/pool.js";
import { config } from "../config.js";
import { runMigrations } from "../db/migrate.js";
import { createConversation } from "../chatwoot/chatwootClient.js";

// ── Configuración por categoría ─────────────────────────────────────────────

const CATEGORIA_CONFIG: Record<string, {
  priceLists: string[];
  templateName: string;
  paramName: string;
  folderUrl: string;
}> = {
  C: {
    priceLists: ["100", "101"],
    templateName: "lista_comercio",
    paramName: "url_folder",
    folderUrl: "https://drive.google.com/drive/folders/1_l320AkF5WBF40B6LqyxNTpluzvcAZMG",
  },
  D: {
    priceLists: ["300", "301"],
    templateName: "lista_distribuidor",
    paramName: "url_folder",
    folderUrl: "https://drive.google.com/drive/u/0/folders/1QOw93h-VNRE2Wlr5OzhQtOg_QnKl0STL",
  },
  "D+": {
    priceLists: ["400", "401"],
    templateName: "lista_plus",
    paramName: "folder_url",
    folderUrl: "https://drive.google.com/drive/u/0/folders/1A2menTExdH0L-CcEVSBG--KrPT2KQnic",
  },
};

// Teléfono de prueba (Maxi GT, D+)
const TEST_PHONE = "+541123996330";

// Estados que cuentan como "le llegó": WhatsApp aceptó el mensaje.
const SENT_STATUSES = ["enviado", "entregado", "leido"];

// Esperas antes de cada ronda de verificación: WhatsApp suele confirmar en segundos.
const VERIFY_WAITS_MS = [10_000, 15_000, 20_000];

type SendStatus = "enviado" | "entregado" | "leido" | "sin_confirmar" | "fallido" | "error";

interface Target {
  id: number;
  tango_id: string;
  name: string;
  phone_normalized: string;
  chatwoot_contact_id: number | null;
}

interface CWMessage {
  id: number;
  status: string;
  source_id: string | null;
  content_attributes?: { external_error?: string } | null;
}

interface Attempt {
  id: number;
  contact: Target;
  conversationId: number;
  messageId: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const fmtDate = (d: Date) =>
  d.toLocaleString("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
  });

// ── Helpers de Chatwoot ──────────────────────────────────────────────────────

function agentHeaders() {
  return { "Content-Type": "application/json", api_access_token: config.chatwoot.agentToken };
}

function accountUrl(path: string): string {
  return `${config.chatwoot.baseUrl}/api/v1/accounts/${config.chatwoot.accountId}${path}`;
}

async function getOrCreateConversation(chatwootContactId: number): Promise<number> {
  // Busca conversaciones abiertas/pendientes existentes para este contacto en el inbox
  const res = await fetch(
    accountUrl(`/contacts/${chatwootContactId}/conversations`),
    { headers: agentHeaders() },
  );
  if (res.ok) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = (await res.json()) as any;
    const convs: { id: number; inbox_id: number }[] = body?.payload ?? [];
    const existing = convs.find((c) => c.inbox_id === config.chatwoot.inboxId);
    if (existing) return existing.id;
  }
  // Si no hay conversación, crear una nueva
  return createConversation(chatwootContactId, config.chatwoot.inboxId);
}

async function sendTemplate(
  conversationId: number,
  templateName: string,
  paramName: string,
  folderUrl: string,
): Promise<CWMessage> {
  // Formato por componentes de Chatwoot: la variable va en el cuerpo con el nombre aprobado en Meta.
  const body = JSON.stringify({
    message_type: "outgoing",
    template_params: {
      name: templateName,
      category: "MARKETING",
      language: "es",
      processed_params: { body: { [paramName]: folderUrl } },
    },
  });
  const res = await fetch(accountUrl(`/conversations/${conversationId}/messages`), {
    method: "POST",
    headers: agentHeaders(),
    body,
  });
  const responseText = await res.text();
  if (!res.ok) {
    throw new Error(`Chatwoot rechazó el mensaje (${res.status}): ${responseText.slice(0, 200)}`);
  }
  const message = JSON.parse(responseText) as CWMessage;
  if (typeof message.id !== "number") {
    throw new Error(`Chatwoot no devolvió el id del mensaje: ${responseText.slice(0, 200)}`);
  }
  return message;
}

async function fetchMessage(conversationId: number, messageId: number): Promise<CWMessage | null> {
  const res = await fetch(accountUrl(`/conversations/${conversationId}/messages`), { headers: agentHeaders() });
  if (!res.ok) throw new Error(`no se pudo leer la conversación ${conversationId} (${res.status})`);
  const body = (await res.json()) as { payload?: CWMessage[] };
  return body.payload?.find((m) => m.id === messageId) ?? null;
}

// El mensaje "salió" cuando WhatsApp lo aceptó: Chatwoot guarda entonces su identificador (source_id).
function whatsappStatus(m: CWMessage): { status: SendStatus; error: string | null } {
  if (m.status === "failed") {
    return { status: "fallido", error: m.content_attributes?.external_error ?? "WhatsApp rechazó el mensaje" };
  }
  if (m.status === "read") return { status: "leido", error: null };
  if (m.status === "delivered") return { status: "entregado", error: null };
  if (m.source_id) return { status: "enviado", error: null };
  return { status: "sin_confirmar", error: "WhatsApp todavía no confirmó el envío" };
}

// ── Registro de envíos ───────────────────────────────────────────────────────

async function recordAttempt(
  contactId: number, categoria: string, templateName: string,
  conversationId: number | null, messageId: number | null,
  status: SendStatus, error: string | null,
): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO price_list_sends
       (contact_id, categoria, template_name, conversation_id, chatwoot_message_id, status, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [contactId, categoria, templateName, conversationId, messageId, status, error],
  );
  return rows[0].id;
}

async function updateAttempt(id: number, status: SendStatus, error: string | null): Promise<void> {
  await pool.query(
    `UPDATE price_list_sends SET status = $1, error = $2, verified_at = NOW() WHERE id = $3`,
    [status, error, id],
  );
}

// Vuelve a consultar en Chatwoot los envíos sin confirmar. Devuelve cuántos siguen sin confirmar.
async function verify(attempts: { id: number; conversation_id: number; chatwoot_message_id: number }[]): Promise<number> {
  let pending = 0;
  for (const a of attempts) {
    try {
      const message = await fetchMessage(a.conversation_id, a.chatwoot_message_id);
      if (!message) {
        await updateAttempt(a.id, "sin_confirmar", "no se encontró el mensaje en Chatwoot");
        pending++;
        continue;
      }
      const { status, error } = whatsappStatus(message);
      await updateAttempt(a.id, status, error);
      if (status === "sin_confirmar") pending++;
    } catch (err) {
      await updateAttempt(a.id, "sin_confirmar", err instanceof Error ? err.message : String(err));
      pending++;
    }
    await sleep(100);
  }
  return pending;
}

async function pendingAttempts(categoria: string, ids?: number[]) {
  const { rows } = await pool.query<{ id: number; conversation_id: number; chatwoot_message_id: number }>(
    `SELECT id, conversation_id, chatwoot_message_id FROM price_list_sends
     WHERE categoria = $1 AND status = 'sin_confirmar'
       AND chatwoot_message_id IS NOT NULL AND created_at > NOW() - INTERVAL '24 hours'
       ${ids ? "AND id = ANY($2)" : ""}`,
    ids ? [categoria, ids] : [categoria],
  );
  return rows;
}

// ── Audiencia ────────────────────────────────────────────────────────────────

// Un envío por celular: los perfiles C y X de un mismo cliente comparten número, se elige el C.
async function getAudience(priceLists: string[], isTest: boolean): Promise<Target[]> {
  if (isTest) {
    const { rows } = await pool.query<Target>(
      `SELECT id, tango_id, name, phone_normalized, chatwoot_contact_id
       FROM contacts WHERE phone_normalized = $1
       ORDER BY (tango_id LIKE 'C%') DESC LIMIT 1`,
      [TEST_PHONE],
    );
    return rows;
  }
  const { rows } = await pool.query<Target>(
    `SELECT * FROM (
       SELECT DISTINCT ON (phone_normalized) id, tango_id, name, phone_normalized, chatwoot_contact_id
       FROM contacts
       WHERE price_list_number = ANY($1::text[])
         AND phone_normalized IS NOT NULL AND phone_normalized <> ''
         -- Baja pedida por el cliente en cualquiera de sus perfiles (C o X).
         AND NOT EXISTS (SELECT 1 FROM contacts b
                         WHERE b.phone_normalized = contacts.phone_normalized AND b.broadcast_unsubscribed)
       ORDER BY phone_normalized, (tango_id LIKE 'C%') DESC, tango_id
     ) a ORDER BY name`,
    [priceLists],
  );
  return rows;
}

// Último intento de cada contacto en las últimas 24 horas (prioriza uno exitoso si lo hay).
async function lastAttempts(categoria: string, contactIds: number[]) {
  const { rows } = await pool.query<{ contact_id: number; status: SendStatus; error: string | null; created_at: Date }>(
    `SELECT DISTINCT ON (contact_id) contact_id, status, error, created_at
     FROM price_list_sends
     WHERE categoria = $1 AND contact_id = ANY($2) AND created_at > NOW() - INTERVAL '24 hours'
     ORDER BY contact_id, (status = ANY($3)) DESC, created_at DESC`,
    [categoria, contactIds, SENT_STATUSES],
  );
  return new Map(rows.map((r) => [r.contact_id, r]));
}

function printNotSent(list: { contact: Target; motivo: string }[]) {
  if (list.length === 0) return;
  console.log(`\n  No les llegó (${list.length}):`);
  for (const { contact, motivo } of list) {
    console.log(`    - ${contact.tango_id.padEnd(8)} ${contact.name.slice(0, 40).padEnd(40)} ${contact.phone_normalized}  → ${motivo}`);
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const categoria = args[0] as string | undefined;
  const isTest = args.includes("--test");
  const force = args.includes("--forzar");
  const reportOnly = args.includes("--reporte");

  if (!categoria || !(categoria in CATEGORIA_CONFIG)) {
    console.error(`Uso: broadcastListaPrecios.js <C|D|D+> [--test] [--forzar] [--reporte]`);
    process.exit(1);
  }

  await runMigrations();
  const { priceLists, templateName, paramName, folderUrl } = CATEGORIA_CONFIG[categoria];

  console.log(`\n[broadcast] categoría  : ${categoria}`);
  console.log(`[broadcast] template   : ${templateName}`);
  console.log(`[broadcast] variable   : ${paramName} = ${folderUrl}`);
  console.log(`[broadcast] modo       : ${reportOnly ? "REPORTE (no envía)" : isTest ? "TEST (solo Maxi GT)" : "PRODUCCIÓN"}${force ? " + FORZAR" : ""}\n`);

  // Envíos de ejecuciones anteriores que quedaron sin confirmar: WhatsApp puede haberlos confirmado después.
  const previousPending = await pendingAttempts(categoria);
  if (previousPending.length > 0) {
    console.log(`[broadcast] reverificando ${previousPending.length} envío(s) anteriores sin confirmar...`);
    await verify(previousPending);
  }

  const audience = await getAudience(priceLists, isTest);
  if (audience.length === 0) {
    console.warn("[broadcast] No se encontraron contactos. Verificá la DB.");
    await pool.end();
    return;
  }

  const last = await lastAttempts(categoria, audience.map((c) => c.id));
  const sentIds = new Set(audience.filter((c) => SENT_STATUSES.includes(last.get(c.id)?.status ?? "")).map((c) => c.id));

  if (reportOnly) {
    const notSent = audience
      .filter((c) => !sentIds.has(c.id))
      .map((c) => {
        const a = last.get(c.id);
        const motivo = a ? `${a.status} (${fmtDate(a.created_at)}): ${a.error ?? ""}` : "sin intentos en las últimas 24 horas";
        return { contact: c, motivo };
      });
    console.log(`[broadcast] ── REPORTE ÚLTIMAS 24 HORAS ──────────────`);
    console.log(`  Contactos de la categoría: ${audience.length}`);
    console.log(`  Les llegó                : ${sentIds.size}`);
    console.log(`  No les llegó             : ${notSent.length}`);
    printNotSent(notSent);
    await pool.end();
    return;
  }

  const targets = force ? audience : audience.filter((c) => !sentIds.has(c.id));
  const skipped = audience.length - targets.length;
  console.log(`[broadcast] ${audience.length} contacto(s) en la categoría · ${skipped} ya lo recibieron en las últimas 24 horas · ${targets.length} a enviar\n`);

  // 1. Envío
  const attempts: Attempt[] = [];
  const notSent: { contact: Target; motivo: string }[] = [];

  for (const contact of targets) {
    if (!contact.chatwoot_contact_id) {
      const motivo = "sin contacto en Chatwoot (correr relinkChatwootContacts)";
      await recordAttempt(contact.id, categoria, templateName, null, null, "error", motivo);
      notSent.push({ contact, motivo });
      console.warn(`[broadcast] ✗ ${contact.tango_id} ${contact.name}: ${motivo}`);
      continue;
    }
    let conversationId: number | null = null;
    try {
      conversationId = await getOrCreateConversation(contact.chatwoot_contact_id);
      const message = await sendTemplate(conversationId, templateName, paramName, folderUrl);
      const { status, error } = whatsappStatus(message);
      const id = await recordAttempt(contact.id, categoria, templateName, conversationId, message.id, status, error);
      if (status === "fallido") {
        notSent.push({ contact, motivo: `WhatsApp lo rechazó: ${error}` });
        console.warn(`[broadcast] ✗ ${contact.tango_id} ${contact.name}: ${error}`);
      } else {
        attempts.push({ id, contact, conversationId, messageId: message.id });
        console.log(`[broadcast] → ${contact.tango_id} ${contact.name} (conv ${conversationId}, mensaje ${message.id})`);
      }
    } catch (err) {
      const motivo = err instanceof Error ? err.message : String(err);
      await recordAttempt(contact.id, categoria, templateName, conversationId, null, "error", motivo);
      notSent.push({ contact, motivo });
      console.error(`[broadcast] ✗ ${contact.tango_id} ${contact.name}: ${motivo}`);
    }
    // Pausa breve para no saturar la API de Chatwoot
    await sleep(300);
  }

  // 2. Verificación: solo cuenta como enviado lo que WhatsApp confirmó.
  for (const wait of VERIFY_WAITS_MS) {
    const pending = await pendingAttempts(categoria, attempts.map((a) => a.id));
    if (pending.length === 0) break;
    console.log(`[broadcast] esperando ${wait / 1000}s para verificar ${pending.length} mensaje(s) con WhatsApp...`);
    await sleep(wait);
    await verify(pending);
  }

  // 3. Resultado
  const { rows: final } = await pool.query<{ id: number; status: SendStatus; error: string | null }>(
    `SELECT id, status, error FROM price_list_sends WHERE id = ANY($1)`,
    [attempts.map((a) => a.id)],
  );
  const finalById = new Map(final.map((r) => [r.id, r]));
  let sent = 0;
  for (const a of attempts) {
    const r = finalById.get(a.id);
    if (r && SENT_STATUSES.includes(r.status)) {
      sent++;
    } else {
      notSent.push({ contact: a.contact, motivo: `${r?.status ?? "sin_confirmar"}: ${r?.error ?? ""}` });
    }
  }

  console.log(`\n[broadcast] ── RESULTADO ─────────────────────`);
  console.log(`  ya lo tenían (últimas 24 h) : ${skipped}`);
  console.log(`  enviados y confirmados      : ${sent}`);
  console.log(`  no les llegó                : ${notSent.length}`);
  printNotSent(notSent);
  if (notSent.length > 0) {
    console.log(`\n  Al volver a ejecutar el script, se reintenta solo con estos contactos.`);
  }
  console.log(`────────────────────────────────────────────`);

  await pool.end();
  process.exit(notSent.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("[broadcast] error fatal:", err);
  process.exit(1);
});
