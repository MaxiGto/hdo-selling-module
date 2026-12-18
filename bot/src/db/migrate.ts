import pool from "./pool.js";

// Corre en el arranque del bot. Todas las sentencias usan IF NOT EXISTS
// para ser idempotentes: seguro correr en cada deploy.
const SQL = `
CREATE TABLE IF NOT EXISTS contacts (
  id                  SERIAL PRIMARY KEY,
  tango_id            TEXT UNIQUE NOT NULL,
  name                TEXT NOT NULL,
  phone_normalized    TEXT NOT NULL,
  province_code       TEXT,
  seller_code         TEXT,
  -- Días de entrega leídos desde Tango (ShippingAddresses de la dirección principal).
  -- La difusión se envía 2 días hábiles antes: delivers_wednesday → difusión el lunes.
  delivers_monday     BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_tuesday    BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_wednesday  BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_thursday   BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_friday     BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_saturday   BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_sunday     BOOLEAN NOT NULL DEFAULT FALSE,
  chatwoot_contact_id INTEGER,
  opt_out             BOOLEAN NOT NULL DEFAULT FALSE,
  synced_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS campaign_runs (
  id             SERIAL PRIMARY KEY,
  campaign_name  TEXT NOT NULL,
  contacts_count INTEGER NOT NULL DEFAULT 0,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at    TIMESTAMPTZ,
  status         TEXT NOT NULL DEFAULT 'running'
);

CREATE TABLE IF NOT EXISTS campaign_contacts (
  campaign_run_id  INTEGER NOT NULL REFERENCES campaign_runs(id),
  contact_id       INTEGER NOT NULL REFERENCES contacts(id),
  sent_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status           TEXT NOT NULL DEFAULT 'sent',
  PRIMARY KEY (campaign_run_id, contact_id)
);

-- Conversaciones derivadas a un asesor humano. El bot ignora mensajes entrantes
-- de estas conversaciones hasta que el cliente abra una nueva (Opción A del diseño).
CREATE TABLE IF NOT EXISTS handoffs (
  conversation_id  INTEGER PRIMARY KEY,
  motivo           TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Caché de productos y stock de Tango, actualizada cada 30 minutos por cron.
-- El bot consulta esta tabla (en lugar de llamar a Tango directamente) para
-- responder consultas de stock sin latencia ni carga sobre la API externa.
CREATE TABLE IF NOT EXISTS product_stock_cache (
  sku_code               TEXT PRIMARY KEY,
  tango_id               INTEGER,
  description            TEXT NOT NULL,
  additional_description TEXT,
  bar_code               TEXT,
  quantity               NUMERIC NOT NULL DEFAULT 0,
  engaged_quantity       NUMERIC NOT NULL DEFAULT 0,
  last_synced_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

// Migraciones incrementales (ALTER): seguras de correr en cada deploy.
const MIGRATIONS = `
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS no_response_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS billing_condition TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS price_list_number TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS delivery_zone TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS tango_internal_id INTEGER;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS cuit TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS iva_category TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS postal_code TEXT;
-- Baja pedida por el cliente (ej. negocio cerrado): no recibe ninguna difusión ni lista de precios.
-- Distinto de opt_out, que el bot activa solo cuando no responde a difusion_1. El sync no lo pisa.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS broadcast_unsubscribed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS broadcast_unsubscribed_reason TEXT;
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS price_cache (
  sku_code          TEXT    NOT NULL,
  price_list_number INTEGER NOT NULL,
  price             NUMERIC NOT NULL,
  date_price        TIMESTAMPTZ,
  last_synced_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sku_code, price_list_number)
);

CREATE TABLE IF NOT EXISTS contact_shipping_addresses (
  id                 SERIAL PRIMARY KEY,
  contact_id         INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  code               TEXT NOT NULL,
  address            TEXT,
  province_code      TEXT,
  city               TEXT,
  postal_code        TEXT,
  phone_number_1     TEXT,
  phone_number_2     TEXT,
  default_address    BOOLEAN NOT NULL DEFAULT FALSE,
  enabled            BOOLEAN NOT NULL DEFAULT TRUE,
  delivery_hours     TEXT,
  delivers_monday    BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_tuesday   BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_wednesday BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_thursday  BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_friday    BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_saturday  BOOLEAN NOT NULL DEFAULT FALSE,
  delivers_sunday    BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (contact_id, code)
);

CREATE TABLE IF NOT EXISTS unregistered_rate_limit (
  chatwoot_contact_id INTEGER PRIMARY KEY,
  last_sent_date      DATE NOT NULL
);

-- Rate-limit semanal por plantilla: evita enviar la misma difusión más de 1 vez
-- por semana por contacto. iso_week = "YYYY-WNN" (semana ISO, ART).
CREATE TABLE IF NOT EXISTS campaign_weekly_limit (
  contact_id    INTEGER NOT NULL REFERENCES contacts(id),
  template_name TEXT NOT NULL,
  iso_week      TEXT NOT NULL,
  PRIMARY KEY (contact_id, template_name, iso_week)
);

-- Log histórico de eventos del bot para métricas (la tabla handoffs se vacía cada noche).
CREATE TABLE IF NOT EXISTS bot_events (
  id                  SERIAL PRIMARY KEY,
  event_type          TEXT NOT NULL,
  conversation_id     INTEGER,
  chatwoot_contact_id INTEGER,
  detail              TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bot_events_type_created_idx ON bot_events (event_type, created_at);

-- Cada intento de envío de la difusión de listas de precios. Solo cuenta como enviado
-- (enviado / entregado / leido) cuando WhatsApp confirmó el mensaje, no cuando Chatwoot lo creó.
CREATE TABLE IF NOT EXISTS price_list_sends (
  id                  SERIAL PRIMARY KEY,
  contact_id          INTEGER NOT NULL REFERENCES contacts(id),
  categoria           TEXT NOT NULL,
  template_name       TEXT NOT NULL,
  conversation_id     INTEGER,
  chatwoot_message_id INTEGER,
  status              TEXT NOT NULL,
  error               TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  verified_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS price_list_sends_contact_idx ON price_list_sends (contact_id, categoria, created_at);
`;

export async function runMigrations(): Promise<void> {
  const { rows } = await pool.query("SELECT current_database() AS db, current_user AS usr");
  console.log(`[db] conexión OK -> base "${rows[0].db}" como "${rows[0].usr}"`);

  await pool.query(SQL);
  await pool.query(MIGRATIONS);
  console.log("[db] migraciones OK");
}
