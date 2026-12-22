import pool from "../db/pool.js";

export interface StockResult {
  skuCode: string;
  tangoId: number | null;
  description: string;
  additionalDescription: string | null;
  available: number;
}

// Búsqueda amplia por palabras sueltas (OR): devuelve hasta 15 candidatos
// ordenados por cantidad de palabras coincidentes. El modelo evalúa cuál
// es el match correcto y, si hay ambigüedad, presenta lista numerada al cliente.
export async function searchStock(query: string): Promise<StockResult[]> {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  // Params: palabras como %word% para ILIKE, query completo al final para similarity.
  const params: string[] = words.map((w) => `%${w}%`);
  params.push(query);
  const simParam = `$${params.length}`;

  // unaccent() normaliza tildes. pg_trgm similarity() tolera typos (umbral 0.3).
  // Prioridad: más palabras coincidentes primero, luego mayor similitud.
  const wordConditions = words.map((_, i) => `unaccent(description) ILIKE unaccent($${i + 1})`);
  const scoreExpr = wordConditions.map((c) => `CASE WHEN ${c} THEN 1 ELSE 0 END`).join(" + ");
  const whereClause = [
    ...wordConditions,
    `sku_code ILIKE $1`,
    `word_similarity(unaccent(${simParam}), unaccent(description)) > 0.3`,
  ].join(" OR ");

  const { rows } = await pool.query<{
    sku_code: string;
    tango_id: number | null;
    description: string;
    additional_description: string | null;
    quantity: string;
    engaged_quantity: string;
  }>(
    `SELECT sku_code, tango_id, description, additional_description, quantity, engaged_quantity
     FROM product_stock_cache
     WHERE ${whereClause}
     ORDER BY (${scoreExpr}) DESC,
              similarity(unaccent(description), unaccent(${simParam})) DESC,
              description
     LIMIT 15`,
    params,
  );

  return rows.map((r) => ({
    skuCode: r.sku_code,
    tangoId: r.tango_id,
    description: r.description,
    additionalDescription: r.additional_description,
    available: Number(r.quantity) - Number(r.engaged_quantity),
  }));
}

// Resuelve SKUs contra el catálogo (ignora mayúsculas/espacios). Devuelve el SKU, el
// tango_id y el stock reales de la base: nunca confiamos en los que arma el modelo.
export async function findProductsBySku(
  skuCodes: string[],
): Promise<Map<string, { skuCode: string; tangoId: number | null; description: string; available: number }>> {
  const normalized = skuCodes.map((s) => s.trim().toUpperCase());
  const { rows } = await pool.query<{
    sku_code: string; tango_id: number | null; description: string; quantity: string; engaged_quantity: string;
  }>(
    `SELECT sku_code, tango_id, description, quantity, engaged_quantity FROM product_stock_cache WHERE UPPER(sku_code) = ANY($1)`,
    [normalized],
  );
  return new Map(
    rows.map((r) => [r.sku_code.toUpperCase(), {
      skuCode: r.sku_code,
      tangoId: r.tango_id,
      description: r.description,
      available: Number(r.quantity) - Number(r.engaged_quantity),
    }]),
  );
}

// Formatea candidatos para que el modelo los evalúe.
// Nunca expone cantidades exactas: solo indica si hay stock suficiente para
// la cantidad pedida, o si hay/no hay stock en caso de consulta libre.
export function formatStockResults(
  query: string,
  results: StockResult[],
  cantidadPedida?: number,
): string {
  if (results.length === 0) {
    return `No encontré ningún producto que coincida con "${query}" en el catálogo. Informáselo al cliente y usá derivar_a_asesor, sin ofrecer otro producto.`;
  }
  const lines = results.map((r, i) => {
    const format = r.additionalDescription ? ` (${r.additionalDescription})` : "";
    const stockLabel =
      cantidadPedida !== undefined
        ? r.available >= cantidadPedida
          ? "stock suficiente"
          : "stock insuficiente"
        : r.available > 0
          ? "hay stock"
          : "sin stock";
    return `${i + 1}. ${r.description}${format} [${r.skuCode}]: ${stockLabel}`;
  });
  return (
    `Candidatos para "${query}":\n${lines.join("\n")}\n` +
    "Si el producto que pidió el cliente figura sin stock o con stock insuficiente, no le ofrezcas otro de esta lista: usá derivar_a_asesor."
  );
}
