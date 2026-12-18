// Cambia el celular de un cliente en la DB del bot y lo vincula a un contacto de Chatwoot con ese celular.
// Por defecto SIMULA: muestra qué haría sin tocar nada. Con --aplicar escribe.
//
// Uso en el VPS:
//   docker compose exec -T bot node dist/sync/cambiarCelular.js CSI006 1169733505
//   docker compose exec -T bot node dist/sync/cambiarCelular.js CSI006 1169733505 --aplicar
//
// Por qué no alcanza con un UPDATE en la DB:
// - WhatsApp manda cada conversación de Chatwoot al celular con que se abrió, y las difusiones
//   reusan la conversación existente del contacto: con el contacto viejo seguirían yendo al celular viejo.
//   Por eso el cliente pasa a un contacto de Chatwoot con el celular nuevo (uno existente, si el
//   cliente ya escribió desde ahí, o uno nuevo). El contacto viejo queda con su historial,
//   renombrado "(cel anterior)" y sin código de Tango, porque el código no puede repetirse.
// - El sync de las 03:00 pisa el celular con el de Tango: hay que cambiarlo también en Tango.

import pool from "../db/pool.js";
import { config } from "../config.js";
import { normalizeArgentinePhone } from "./tangoClient.js";

const args = process.argv.slice(2);
const APPLY = args.includes("--aplicar");
const [codeArg, phoneArg] = args.filter((a) => !a.startsWith("--"));

const BASE = `${config.chatwoot.baseUrl}/api/v1/accounts/${config.chatwoot.accountId}`;
const HDR = { "Content-Type": "application/json", api_access_token: config.chatwoot.agentToken };

interface CWContact { id: number; name: string; phone_number: string | null; identifier: string | null }
interface BotContact { id: number; tango_id: string; name: string; phone_normalized: string; chatwoot_contact_id: number | null }

async function cw(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${BASE}${path}`, { ...init, headers: HDR });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const contactOf = (body: any): CWContact => body?.payload?.contact ?? body?.payload ?? body;

async function getContact(id: number): Promise<CWContact | null> {
  const res = await cw(`/contacts/${id}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`leer contacto ${id} → ${res.status}: ${await res.text()}`);
  return contactOf(await res.json());
}

// Chatwoot puede tener el celular como +54... o +549...: se busca por los últimos 10 dígitos.
async function findByPhone(phone: string): Promise<CWContact[]> {
  const q = phone.replace(/\D/g, "").slice(-10);
  const res = await cw(`/contacts/search?q=${encodeURIComponent(q)}&page=1`);
  if (!res.ok) throw new Error(`buscar ${q} → ${res.status}: ${await res.text()}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const list = ((await res.json()) as any)?.payload ?? [];
  return (list as CWContact[]).filter((x) => x.phone_number && normalizeArgentinePhone(x.phone_number) === phone);
}

async function patchContact(id: number, body: Record<string, unknown>) {
  const res = await cw(`/contacts/${id}`, { method: "PATCH", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`actualizar contacto ${id} → ${res.status}: ${await res.text()}`);
}

async function createContact(name: string, phone: string, identifier: string): Promise<number> {
  const res = await cw("/contacts", {
    method: "POST",
    body: JSON.stringify({ name, phone_number: phone, identifier, inbox_id: config.chatwoot.inboxId }),
  });
  if (!res.ok) throw new Error(`crear contacto → ${res.status}: ${await res.text()}`);
  const id = contactOf(await res.json())?.id;
  if (typeof id !== "number") throw new Error("crear contacto: respuesta sin id");
  return id;
}

async function run() {
  if (!codeArg || !phoneArg) {
    console.error("Uso: node dist/sync/cambiarCelular.js <codigo_tango> <celular> [--aplicar]");
    process.exit(1);
  }
  const code = codeArg.toUpperCase();
  const phone = normalizeArgentinePhone(phoneArg);
  if (!phone || phone.startsWith("+5415")) {
    console.error(`Celular inválido: "${phoneArg}". Tiene que incluir el código de área (ej. 1169733505).`);
    process.exit(1);
  }

  // Perfiles del cliente: el C (factura) y su X (remito) comparten celular.
  const base = code.slice(1);
  const { rows: profiles } = await pool.query<BotContact>(
    `SELECT id, tango_id, name, phone_normalized, chatwoot_contact_id FROM contacts
     WHERE tango_id = ANY($1) ORDER BY (tango_id LIKE 'C%') DESC, tango_id`,
    [[code, `C${base}`, `X${base}`]],
  );
  if (profiles.length === 0) {
    console.error(`No existe ${code} en la DB del bot.`);
    process.exit(1);
  }
  const main = profiles[0];

  console.log(`${APPLY ? "APLICANDO" : "SIMULACIÓN (agregá --aplicar para escribir)"}`);
  console.log(`Cliente : ${main.tango_id} ${main.name}`);
  for (const p of profiles) console.log(`  perfil ${p.tango_id.padEnd(8)} celular ${p.phone_normalized}  chatwoot ${p.chatwoot_contact_id ?? "-"}`);
  console.log(`Celular nuevo: ${phone}`);

  const { rows: others } = await pool.query<{ tango_id: string; name: string }>(
    `SELECT tango_id, name FROM contacts WHERE phone_normalized = $1 AND NOT (id = ANY($2))`,
    [phone, profiles.map((p) => p.id)],
  );
  if (others.length > 0) {
    console.error(`\nEse celular ya lo tiene otro cliente: ${others.map((o) => `${o.tango_id} ${o.name}`).join(", ")}. No se hizo nada.`);
    process.exit(1);
  }

  const oldId = profiles.find((p) => p.chatwoot_contact_id)?.chatwoot_contact_id ?? null;
  const old = oldId ? await getContact(oldId) : null;
  const matches = await findByPhone(phone);
  const existing = matches.find((m) => m.identifier === main.tango_id) ?? matches[0] ?? null;

  if (old && existing && old.id === existing.id) {
    console.log(`\nChatwoot: el contacto ${old.id} ya tiene el celular nuevo, se mantiene.`);
  } else {
    if (old) {
      console.log(`\nChatwoot: el contacto ${old.id} ("${old.name}", ${old.phone_number}) queda como historial, renombrado "(cel anterior)" y sin código.`);
      if (APPLY) await patchContact(old.id, { name: `${main.name} (cel anterior)`, identifier: null });
    }
    if (existing) console.log(`Chatwoot: se vincula al contacto ${existing.id} ("${existing.name}"), que ya tiene el celular nuevo.`);
    else console.log("Chatwoot: se crea un contacto nuevo con el celular nuevo.");
  }

  let targetId = existing?.id ?? null;
  if (APPLY) {
    if (targetId) await patchContact(targetId, { name: main.name, identifier: main.tango_id });
    else targetId = await createContact(main.name, phone, main.tango_id);

    // Solo el perfil principal queda vinculado a Chatwoot (igual que relinkChatwootContacts).
    await pool.query(
      `UPDATE contacts SET phone_normalized = $1,
         chatwoot_contact_id = CASE WHEN id = $2 THEN $3::int ELSE NULL END
       WHERE id = ANY($4)`,
      [phone, main.id, targetId, profiles.map((p) => p.id)],
    );
    console.log(`\nListo: ${profiles.map((p) => p.tango_id).join(" y ")} → ${phone}, Chatwoot ${targetId}.`);
  }
  console.log("Recordá cambiar el celular también en Tango: si no, el sync de las 03:00 vuelve a poner el viejo.");
}

run()
  .then(() => pool.end())
  .catch(async (err) => {
    console.error("Error:", err instanceof Error ? err.message : err);
    await pool.end();
    process.exit(1);
  });
