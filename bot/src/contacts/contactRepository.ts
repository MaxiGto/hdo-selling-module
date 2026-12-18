import pool from "../db/pool.js";

export type DeliveryDay =
  | "monday" | "tuesday" | "wednesday"
  | "thursday" | "friday" | "saturday" | "sunday";

export interface Contact {
  id: number;
  tangoId: string;
  name: string;
  phoneNormalized: string;
  sellerCode: string | null;
  chatwootContactId: number | null;
  optOut: boolean;
}

// Columna SQL para cada día (nombres controlados internamente, sin riesgo de inyección).
const DELIVERY_COL: Record<DeliveryDay, string> = {
  monday:    "delivers_monday",
  tuesday:   "delivers_tuesday",
  wednesday: "delivers_wednesday",
  thursday:  "delivers_thursday",
  friday:    "delivers_friday",
  saturday:  "delivers_saturday",
  sunday:    "delivers_sunday",
};

// Contactos que tienen delivery en el día indicado, aptos para recibir la difusión.
// Una sola difusión por celular: los perfiles C y X de un cliente comparten número; se elige el C.
export async function getAudienceByDeliveryDay(day: DeliveryDay): Promise<Contact[]> {
  const col = DELIVERY_COL[day];
  const { rows } = await pool.query<{
    id: number; tango_id: string; name: string; phone_normalized: string;
    seller_code: string | null; chatwoot_contact_id: number | null; opt_out: boolean;
  }>(
    `SELECT DISTINCT ON (phone_normalized)
            id, tango_id, name, phone_normalized, seller_code,
            chatwoot_contact_id, opt_out
     FROM contacts
     WHERE ${col} = TRUE
       AND opt_out = FALSE
       AND phone_normalized IS NOT NULL
       AND phone_normalized <> ''
       AND NOT EXISTS (SELECT 1 FROM contacts b
                       WHERE b.phone_normalized = contacts.phone_normalized AND b.broadcast_unsubscribed)
     ORDER BY phone_normalized, (tango_id LIKE 'C%') DESC, tango_id`,
  );
  return rows.map((r) => ({
    id: r.id,
    tangoId: r.tango_id,
    name: r.name,
    phoneNormalized: r.phone_normalized,
    sellerCode: r.seller_code,
    chatwootContactId: r.chatwoot_contact_id,
    optOut: r.opt_out,
  }));
}

// Upsert desde el sync con Tango. Nunca pisa opt_out si ya existe.
export interface ShippingAddress {
  code: string;
  address: string | null;
  provinceCode: string | null;
  city: string | null;
  postalCode: string | null;
  phoneNumber1: string | null;
  phoneNumber2: string | null;
  defaultAddress: boolean;
  enabled: boolean;
  deliveryHours: string | null;
  deliversMonday: boolean;
  deliversTuesday: boolean;
  deliversWednesday: boolean;
  deliversThursday: boolean;
  deliversFriday: boolean;
  deliversSaturday: boolean;
  deliversSunday: boolean;
}

export async function upsertShippingAddresses(contactId: number, addresses: ShippingAddress[]): Promise<void> {
  for (const a of addresses) {
    await pool.query(
      `INSERT INTO contact_shipping_addresses
         (contact_id, code, address, province_code, city, postal_code,
          phone_number_1, phone_number_2, default_address, enabled, delivery_hours,
          delivers_monday, delivers_tuesday, delivers_wednesday,
          delivers_thursday, delivers_friday, delivers_saturday, delivers_sunday)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (contact_id, code) DO UPDATE SET
         address            = EXCLUDED.address,
         province_code      = EXCLUDED.province_code,
         city               = EXCLUDED.city,
         postal_code        = EXCLUDED.postal_code,
         phone_number_1     = EXCLUDED.phone_number_1,
         phone_number_2     = EXCLUDED.phone_number_2,
         default_address    = EXCLUDED.default_address,
         enabled            = EXCLUDED.enabled,
         delivery_hours     = EXCLUDED.delivery_hours,
         delivers_monday    = EXCLUDED.delivers_monday,
         delivers_tuesday   = EXCLUDED.delivers_tuesday,
         delivers_wednesday = EXCLUDED.delivers_wednesday,
         delivers_thursday  = EXCLUDED.delivers_thursday,
         delivers_friday    = EXCLUDED.delivers_friday,
         delivers_saturday  = EXCLUDED.delivers_saturday,
         delivers_sunday    = EXCLUDED.delivers_sunday`,
      [
        contactId, a.code, a.address, a.provinceCode, a.city, a.postalCode,
        a.phoneNumber1, a.phoneNumber2, a.defaultAddress, a.enabled, a.deliveryHours,
        a.deliversMonday, a.deliversTuesday, a.deliversWednesday,
        a.deliversThursday, a.deliversFriday, a.deliversSaturday, a.deliversSunday,
      ],
    );
  }
}

export async function getShippingAddresses(chatwootContactId: number): Promise<ShippingAddress[]> {
  const { rows } = await pool.query<{
    code: string; address: string | null; province_code: string | null;
    city: string | null; postal_code: string | null;
    phone_number_1: string | null; phone_number_2: string | null;
    default_address: boolean; enabled: boolean; delivery_hours: string | null;
    delivers_monday: boolean; delivers_tuesday: boolean; delivers_wednesday: boolean;
    delivers_thursday: boolean; delivers_friday: boolean;
    delivers_saturday: boolean; delivers_sunday: boolean;
  }>(
    `SELECT csa.code, csa.address, csa.province_code, csa.city, csa.postal_code,
            csa.phone_number_1, csa.phone_number_2, csa.default_address, csa.enabled,
            csa.delivery_hours, csa.delivers_monday, csa.delivers_tuesday,
            csa.delivers_wednesday, csa.delivers_thursday, csa.delivers_friday,
            csa.delivers_saturday, csa.delivers_sunday
     FROM contact_shipping_addresses csa
     JOIN contacts c ON c.id = csa.contact_id
     WHERE c.chatwoot_contact_id = $1
     ORDER BY csa.default_address DESC, csa.code`,
    [chatwootContactId],
  );
  return rows.map((r) => ({
    code:              r.code,
    address:           r.address,
    provinceCode:      r.province_code,
    city:              r.city,
    postalCode:        r.postal_code,
    phoneNumber1:      r.phone_number_1,
    phoneNumber2:      r.phone_number_2,
    defaultAddress:    r.default_address,
    enabled:           r.enabled,
    deliveryHours:     r.delivery_hours,
    deliversMonday:    r.delivers_monday,
    deliversTuesday:   r.delivers_tuesday,
    deliversWednesday: r.delivers_wednesday,
    deliversThursday:  r.delivers_thursday,
    deliversFriday:    r.delivers_friday,
    deliversSaturday:  r.delivers_saturday,
    deliversSunday:    r.delivers_sunday,
  }));
}

export async function upsertContact(data: {
  tangoId: string;
  tangoInternalId?: number | null;
  name: string;
  phoneNormalized: string;
  provinceCode: string | null;
  sellerCode: string | null;
  priceListNumber: string | null;
  documentNumber?: string | null;
  email?: string | null;
  address?: string | null;
  city?: string | null;
  postalCode?: string | null;
  deliveryDays: {
    monday: boolean; tuesday: boolean; wednesday: boolean;
    thursday: boolean; friday: boolean; saturday: boolean; sunday: boolean;
  };
}): Promise<number> {
  const d = data.deliveryDays;
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO contacts
       (tango_id, tango_internal_id, name, phone_normalized, province_code, seller_code,
        price_list_number, cuit, email, address, city, postal_code,
        delivers_monday, delivers_tuesday, delivers_wednesday, delivers_thursday,
        delivers_friday, delivers_saturday, delivers_sunday, synced_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19, NOW())
     ON CONFLICT (tango_id) DO UPDATE SET
       tango_internal_id  = COALESCE(EXCLUDED.tango_internal_id, contacts.tango_internal_id),
       name               = EXCLUDED.name,
       phone_normalized   = EXCLUDED.phone_normalized,
       province_code      = EXCLUDED.province_code,
       seller_code        = EXCLUDED.seller_code,
       price_list_number  = EXCLUDED.price_list_number,
       cuit               = COALESCE(EXCLUDED.cuit, contacts.cuit),
       email              = EXCLUDED.email,
       address            = EXCLUDED.address,
       city               = EXCLUDED.city,
       postal_code        = EXCLUDED.postal_code,
       delivers_monday    = EXCLUDED.delivers_monday,
       delivers_tuesday   = EXCLUDED.delivers_tuesday,
       delivers_wednesday = EXCLUDED.delivers_wednesday,
       delivers_thursday  = EXCLUDED.delivers_thursday,
       delivers_friday    = EXCLUDED.delivers_friday,
       delivers_saturday  = EXCLUDED.delivers_saturday,
       delivers_sunday    = EXCLUDED.delivers_sunday,
       synced_at          = NOW()
     RETURNING id`,
    [
      data.tangoId, data.tangoInternalId ?? null,
      data.name, data.phoneNormalized, data.provinceCode, data.sellerCode,
      data.priceListNumber, data.documentNumber ?? null,
      data.email ?? null, data.address ?? null, data.city ?? null, data.postalCode ?? null,
      d.monday, d.tuesday, d.wednesday, d.thursday, d.friday, d.saturday, d.sunday,
    ],
  );
  return rows[0].id;
}

// Datos del contacto necesarios para crear un pedido en Tango.
export interface ContactOrderData {
  tangoId: string;
  tangoInternalId: number | null;
  cuit: string | null;
  ivaCategory: string | null;
  name: string;
  phone: string | null;
  sellerCode: string | null;
  provinceCode: string | null;
  priceListNumber: string | null;
  email: string | null;
  address: string | null;
  city: string | null;
  postalCode: string | null;
  billingCondition: string | null;
}

export async function getContactForOrder(chatwootContactId: number): Promise<ContactOrderData | null> {
  const { rows } = await pool.query<{
    tango_id: string;
    tango_internal_id: number | null;
    cuit: string | null;
    iva_category: string | null;
    name: string;
    phone_normalized: string | null;
    seller_code: string | null;
    province_code: string | null;
    price_list_number: string | null;
    email: string | null;
    address: string | null;
    city: string | null;
    postal_code: string | null;
    billing_condition: string | null;
  }>(
    `SELECT tango_id, tango_internal_id, cuit, iva_category, name, phone_normalized,
            seller_code, province_code, price_list_number, email, address, city, postal_code,
            billing_condition
     FROM contacts WHERE chatwoot_contact_id = $1 LIMIT 1`,
    [chatwootContactId],
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return {
    tangoId:          r.tango_id,
    tangoInternalId:  r.tango_internal_id,
    cuit:             r.cuit,
    ivaCategory:      r.iva_category ?? "RI",
    name:             r.name,
    phone:            r.phone_normalized,
    sellerCode:       r.seller_code,
    provinceCode:     r.province_code,
    priceListNumber:  r.price_list_number,
    email:            r.email,
    address:          r.address,
    city:             r.city,
    postalCode:       r.postal_code,
    billingCondition: r.billing_condition,
  };
}

// Chatwoot contact IDs habilitados para crear pedidos (beta).
// 14282 = Maxi GT (CPR030), 11390 y 14412 = Sabrina Barrionuevo (CBA104), 11494 = CAN039.
const ORDER_CREATION_BETA_IDS = new Set([11390, 14282, 11494, 14412]);

export function isOrderCreationEnabled(chatwootContactId: number): boolean {
  return ORDER_CREATION_BETA_IDS.has(chatwootContactId);
}

// Devuelve "C", "D", "D+" según el price_list_number del cliente en la DB del bot.
// Retorna null si el contacto no existe o no tiene categoría conocida.
export async function getCategoryByChatwootId(chatwootContactId: number): Promise<string | null> {
  const { rows } = await pool.query<{ price_list_number: string | null }>(
    `SELECT price_list_number FROM contacts WHERE chatwoot_contact_id = $1 LIMIT 1`,
    [chatwootContactId],
  );
  const pl = rows[0]?.price_list_number;
  if (!pl) return null;
  if (pl === "100" || pl === "101") return "C";
  if (pl === "300" || pl === "301") return "D";
  if (pl === "400" || pl === "401") return "D+";
  return null;
}

// Rate-limit para el template de cliente no registrado: máximo 1 vez por día.
export async function wasUnregisteredTemplateSentToday(chatwootContactId: number): Promise<boolean> {
  const { rows } = await pool.query<{ sent: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM unregistered_rate_limit
       WHERE chatwoot_contact_id = $1 AND last_sent_date = CURRENT_DATE
     ) AS sent`,
    [chatwootContactId],
  );
  return rows[0]?.sent ?? false;
}

export async function markUnregisteredTemplateSent(chatwootContactId: number): Promise<void> {
  await pool.query(
    `INSERT INTO unregistered_rate_limit (chatwoot_contact_id, last_sent_date)
     VALUES ($1, CURRENT_DATE)
     ON CONFLICT (chatwoot_contact_id) DO UPDATE SET last_sent_date = CURRENT_DATE`,
    [chatwootContactId],
  );
}

// Devuelve true si el contacto está registrado en la DB del bot (sync desde Tango).
export async function isRegisteredContact(chatwootContactId: number): Promise<boolean> {
  const { rows } = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM contacts WHERE chatwoot_contact_id = $1) AS exists`,
    [chatwootContactId],
  );
  return rows[0]?.exists ?? false;
}

export type LinkResult =
  | { status: "linked"; tangoId: string; previousId: number | null }
  | { status: "not_found" }
  | { status: "ambiguous"; tangoIds: string[] };

// Vincula un contacto de Chatwoot todavía sin vincular con su cliente del bot:
// primero por identificador (código de Tango), después por celular normalizado.
// Si el celular lo comparten varios clientes no vincula: el bot no sabría a cuál atiende.
export async function linkChatwootContact(
  chatwootContactId: number,
  identifier: string | null,
  phoneNormalized: string | null,
): Promise<LinkResult> {
  type Row = { id: number; tango_id: string; chatwoot_contact_id: number | null };
  let rows: Row[] = [];
  if (identifier) {
    ({ rows } = await pool.query<Row>(
      `SELECT id, tango_id, chatwoot_contact_id FROM contacts WHERE tango_id = $1`,
      [identifier],
    ));
  }
  if (rows.length === 0 && phoneNormalized) {
    ({ rows } = await pool.query<Row>(
      `SELECT id, tango_id, chatwoot_contact_id FROM contacts WHERE phone_normalized = $1`,
      [phoneNormalized],
    ));
  }
  if (rows.length === 0) return { status: "not_found" };
  // Un mismo cliente suele tener perfil C (factura) y X (remito) con el mismo celular: se atiende como C.
  const cProfiles = rows.filter((r) => r.tango_id.startsWith("C"));
  const match = rows.length === 1 ? rows[0] : cProfiles.length === 1 ? cProfiles[0] : null;
  if (!match) return { status: "ambiguous", tangoIds: rows.map((r) => r.tango_id) };

  await pool.query(`UPDATE contacts SET chatwoot_contact_id = $1 WHERE id = $2`, [chatwootContactId, match.id]);
  return { status: "linked", tangoId: match.tango_id, previousId: match.chatwoot_contact_id };
}

// Guarda el ID de Chatwoot una vez que se crea el contacto allá.
export async function setChatwootContactId(
  contactId: number,
  chatwootContactId: number,
): Promise<void> {
  await pool.query(
    `UPDATE contacts SET chatwoot_contact_id = $1 WHERE id = $2`,
    [chatwootContactId, contactId],
  );
}

// Incrementa el streak de no-respuesta al enviar una difusión.
// Si llega a 2, activa opt_out automáticamente.
export async function incrementNoResponseStreak(contactId: number): Promise<void> {
  await pool.query(
    `UPDATE contacts
     SET no_response_streak = no_response_streak + 1,
         opt_out = CASE WHEN no_response_streak + 1 >= 2 THEN TRUE ELSE opt_out END
     WHERE id = $1`,
    [contactId],
  );
}

// Resetea el streak cuando el cliente manda cualquier mensaje.
// Busca por chatwoot_contact_id (disponible en el payload del webhook).
export async function resetNoResponseStreak(chatwootContactId: number): Promise<void> {
  await pool.query(
    `UPDATE contacts SET no_response_streak = 0 WHERE chatwoot_contact_id = $1`,
    [chatwootContactId],
  );
}

// Cuántos contactos quedaron sin ningún día de entrega configurado.
export async function countWithoutDeliveryDays(): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM contacts
     WHERE delivers_monday = FALSE AND delivers_tuesday = FALSE
       AND delivers_wednesday = FALSE AND delivers_thursday = FALSE
       AND delivers_friday = FALSE AND delivers_saturday = FALSE
       AND delivers_sunday = FALSE`,
  );
  return parseInt(rows[0].count, 10);
}
