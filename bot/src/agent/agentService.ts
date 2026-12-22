import { SchemaType, type FunctionDeclaration } from "@google/generative-ai";
import { buildSystemPrompt } from "./guidelines.js";
import { fetchConversationMessages, type ChatwootMessage } from "../chatwoot/chatwootClient.js";
import { searchStock, formatStockResults, findProductsBySku } from "./productStockRepository.js";
import { createTangoOrder, type OrderItem } from "../tango/tangoOrderService.js";
import { getShippingAddresses } from "../contacts/contactRepository.js";
import { logBotEvent } from "../metrics/botEventsRepository.js";
import { createModelStepper, LlmUnavailableError, type Turn } from "./llmClient.js";

export type AgentResult =
  | { type: "reply"; content: string }
  | { type: "handoff"; mensaje: string; motivo: string };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const TOOL_DERIVAR: any = {
  name: "derivar_a_asesor",
  description:
    "Deriva la conversación a un asesor humano. Usá esta herramienta (no solo lo menciones en el texto) cuando el cliente pide algo fuera del scope del bot: formas de pago, envíos, estado de pedido anterior, reclamos, devoluciones, dudas sobre propiedades de productos, o cuando el cliente está molesto. También usala cuando el cliente confirmó su pedido y ya no quiere agregar más ítems, cuando un producto no aparece en el catálogo, o cuando un producto pedido no tiene stock suficiente (sin ofrecer otro en su lugar).",
  parameters: {
    type: SchemaType.OBJECT,
    properties: {
      motivo: {
        type: SchemaType.STRING,
        description: "Nota interna de una línea (ej.: 'pedido completo', 'cliente molesto', 'producto no encontrado', 'falta de stock: romero x 500g')",
      },
      mensaje: {
        type: SchemaType.STRING,
        description: "Mensaje de despedida para el cliente, formal, tratándolo de usted, y cordial (máx. 2 oraciones). Si es por falta de stock, tiene que decir qué producto pedido no tiene stock suficiente, sin mencionar otros productos.",
      },
    },
    required: ["motivo", "mensaje"],
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const TOOL_CREAR_PEDIDO: any = {
  name: "crear_pedido",
  description:
    "Crea el pedido en Tango cuando el cliente confirmó todos los ítems. Usá esta herramienta SOLO después de haber validado que hay stock suficiente de cada producto con consultar_stock y de que el cliente confirmó el pedido explícitamente. Después de crear el pedido exitoso, derivá al asesor para coordinar entrega y pago.",
  parameters: {
    type: SchemaType.OBJECT,
    properties: {
      items: {
        type: SchemaType.ARRAY,
        description: "Lista de productos confirmados por el cliente",
        items: {
          type: SchemaType.OBJECT,
          properties: {
            sku_code:    { type: SchemaType.STRING, description: "Código SKU exacto que aparece entre corchetes en el resultado de consultar_stock (ej: '08INF042'). Nunca la descripción." },
            description: { type: SchemaType.STRING, description: "Descripción del producto" },
            cantidad:    { type: SchemaType.NUMBER, description: "Cantidad pedida" },
          },
          required: ["sku_code", "description", "cantidad"],
        },
      },
      shipping_address_code: {
        type: SchemaType.STRING,
        description: "Código de la dirección de envío elegida por el cliente (obtenido de obtener_direcciones_envio)",
      },
      observaciones: {
        type: SchemaType.STRING,
        description: "Observaciones adicionales del cliente (opcional)",
      },
    },
    required: ["items", "shipping_address_code"],
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const TOOL_DIRECCIONES: any = {
  name: "obtener_direcciones_envio",
  description:
    "Obtiene las direcciones de envío registradas para el cliente. Llamá esta herramienta antes de crear el pedido para mostrarle al cliente sus opciones de entrega y pedirle que confirme o elija una.",
  parameters: {
    type: SchemaType.OBJECT,
    properties: {},
    required: [],
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const TOOL_STOCK: any = {
  name: "consultar_stock",
  description:
    "Consulta el stock disponible de un producto en el catálogo. Usá esta herramienta cuando el cliente pregunta por disponibilidad de un producto específico, o al final de un pedido para validar cada ítem antes de derivar al asesor. El stock se actualiza cada 30 minutos desde Tango.",
  parameters: {
    type: SchemaType.OBJECT,
    properties: {
      query: {
        type: SchemaType.STRING,
        description: "Nombre o código del producto a buscar (ej: 'romero', 'té verde jengibre', '08INF093')",
      },
      cantidad: {
        type: SchemaType.NUMBER,
        description: "Cantidad que el cliente pidió (opcional). Si se indica, la respuesta dirá si hay stock suficiente para esa cantidad.",
      },
    },
    required: ["query"],
  },
};

function buildTools(orderCreationEnabled: boolean): FunctionDeclaration[] {
  const declarations = [TOOL_DERIVAR];
  if (orderCreationEnabled) {
    declarations.push(TOOL_DIRECCIONES);
    declarations.push(TOOL_CREAR_PEDIDO);
  }
  declarations.push(TOOL_STOCK);
  return declarations;
}

// Convierte el historial de Chatwoot a turnos neutrales (ver llmClient.ts).
// Colapsa mensajes consecutivos del mismo rol (WhatsApp permite ráfagas multi-mensaje).
function buildTurns(history: ChatwootMessage[]): Turn[] {
  const collapsed: Turn[] = [];
  for (const m of history) {
    const role = m.message_type === 0 ? "user" : "assistant";
    const text = m.content!.trim();
    const last = collapsed[collapsed.length - 1];
    if (last && last.role !== "tool" && last.role === role) {
      last.text = `${last.text}\n${text}`;
    } else {
      collapsed.push(role === "user" ? { role, text } : { role, text, calls: [] });
    }
  }

  // Gemini y Claude requieren que el primer mensaje sea del usuario
  while (collapsed.length > 0 && collapsed[0].role !== "user") {
    collapsed.shift();
  }

  return collapsed;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), ms),
    ),
  ]);
}

// Frases en las que la IA da por hecho que el pedido quedó cargado ("su pedido ya fue registrado",
// "quedó ingresado su pedido", "ya cargué su pedido"). No toma futuros, condicionales ni subjuntivos
// ("queda registrado cuando confirme", "¿desea que registre su pedido?"), que son parte normal de la conversación.
const ORDER_CLAIM_PATTERNS = [
  /\bpedido\b[^.!?\n]{0,60}?\b(ya\s+)?(fue|qued[oó]|est[aá]|ha\s+sido)\s+(correctamente\s+|exitosamente\s+|bien\s+)?(registrad|ingresad|cargad|cread|generad|procesad)[oa]s?\b/i,
  /\b(fue|qued[oó]|est[aá])\s+(correctamente\s+|exitosamente\s+)?(registrad|ingresad|cargad|cread|generad)[oa]\s+(tu|su|el)\s+pedido\b/i,
  /\b(registré|ingresé|cargué|creé|generé)\s+(tu|su|el)\s+pedido\b/i,
  /\bse\s+(registró|ingresó|cargó|creó|generó)\s+(correctamente\s+|exitosamente\s+)?(tu|su|el)\s+pedido\b/i,
  /\b(he|hemos)\s+(registrado|ingresado|cargado|creado|generado)\s+(correctamente\s+|exitosamente\s+)?(tu|su|el)\s+pedido\b/i,
];

export function claimsOrderRegistered(text: string): boolean {
  return ORDER_CLAIM_PATTERNS.some((re) => re.test(text));
}

// Aviso interno (el cliente no lo ve) cuando la IA afirma un pedido que no creó.
const ORDER_CLAIM_CORRECTION =
  "Aviso del sistema (el cliente no ve este mensaje): tu último mensaje decía que el pedido quedó registrado, " +
  "pero no llamaste a crear_pedido, así que el pedido NO existe en Tango y ese mensaje no se le envió al cliente. " +
  "Si el cliente ya confirmó los productos y la dirección de envío, llamá ahora a crear_pedido " +
  "(antes llamá a obtener_direcciones_envio si no tenés el shipping_address_code). " +
  "Si falta confirmar algo, preguntáselo al cliente sin decir que el pedido está registrado.";

// Genera la respuesta del agente con historial completo de la conversación.
// Loop agentic: el modelo puede llamar consultar_stock N veces antes de responder.
export async function generateReply(
  conversationId: number,
  currentMessage: string,
  clientCategory?: string | null,
  chatwootContactId?: number | null,
  orderCreationEnabled?: boolean,
): Promise<AgentResult> {
  const orderEnabled = orderCreationEnabled ?? false;
  const systemPrompt = buildSystemPrompt(clientCategory ?? null, orderEnabled);
  const tools = buildTools(orderEnabled);

  const step = createModelStepper(systemPrompt, tools, (reason) => {
    void logBotEvent("fallback_ia", {
      conversationId,
      chatwootContactId: chatwootContactId ?? null,
      detail: reason,
    });
  });

  const history = await fetchConversationMessages(conversationId, 30);
  let turns = buildTurns(history);

  if (turns.length === 0 || turns[turns.length - 1].role !== "user") {
    turns = [{ role: "user", text: currentMessage }];
  }

  // Si el pedido ya se creó y después falla la IA, el asesor tiene que saberlo.
  let createdOrderId: string | null = null;
  let orderClaimCorrected = false;

  // Máximo 10 iteraciones para evitar loops infinitos
  for (let i = 0; i < 10; i++) {
    let modelStep;
    try {
      modelStep = await step(turns);
    } catch (err) {
      if (!(err instanceof LlmUnavailableError)) throw err;
      console.error(`[agent] conv. ${conversationId}: ${err.message}`);
      return {
        type: "handoff",
        motivo: createdOrderId
          ? `IA no disponible después de crear el pedido ${createdOrderId}`
          : "IA no disponible (Gemini y Claude)",
        mensaje: "En este momento tenemos una demora técnica. Lo comunico con un asesor para que pueda ayudarlo.",
      };
    }

    const { calls } = modelStep;
    const assistantTurn: Turn = {
      role: "assistant",
      text: modelStep.text,
      calls,
      geminiParts: modelStep.geminiParts,
    };

    // Derivación tiene prioridad
    const handoffCall = calls.find((c) => c.name === "derivar_a_asesor");
    if (handoffCall) {
      const args = handoffCall.args as { motivo?: string; mensaje?: string };
      return {
        type: "handoff",
        motivo: args.motivo ?? "sin motivo",
        mensaje: args.mensaje ?? "Lo comunico con un asesor, que continuará con su consulta.",
      };
    }

    // Direcciones de envío del cliente
    const addressCall = calls.find((c) => c.name === "obtener_direcciones_envio");
    if (addressCall && chatwootContactId) {
      const addresses = await getShippingAddresses(chatwootContactId);
      let addressText: string;
      if (addresses.length === 0) {
        addressText = "Este cliente no tiene direcciones de envío registradas.";
      } else {
        const lines = addresses.map((a, i) => {
          const parts = [a.address, a.city, a.postalCode].filter(Boolean).join(", ");
          const tag = a.defaultAddress ? " (predeterminada)" : "";
          return `${i + 1}. [${a.code}]${tag} ${parts}`;
        });
        addressText = `Direcciones de envío disponibles:\n${lines.join("\n")}`;
      }
      turns = [
        ...turns,
        assistantTurn,
        { role: "tool", results: [{ id: addressCall.id, name: addressCall.name, result: addressText }] },
      ];
      continue;
    }

    // Creación de pedido en Tango
    const orderCall = calls.find((c) => c.name === "crear_pedido");
    if (orderCall) {
      const args = orderCall.args as {
        items: { sku_code: string; description: string; cantidad: number }[];
        shipping_address_code: string;
        observaciones?: string;
      };

      if (!chatwootContactId) {
        return {
          type: "handoff",
          motivo: "error al crear pedido: sin ID de contacto",
          mensaje: "Tuvimos un inconveniente técnico al registrar su pedido. Lo comunico con un asesor para que lo ayude.",
        };
      }

      // El historial de Chatwoot no guarda los resultados de consultar_stock, así que el
      // modelo puede mandar SKUs inventados o la descripción. Si alguno no existe, le
      // devolvemos el error para que consulte stock y reintente (no derivamos todavía).
      const catalog = await findProductsBySku(args.items.map((i) => i.sku_code));
      const unknown = args.items.filter((i) => !catalog.get(i.sku_code.trim().toUpperCase())?.tangoId);
      if (unknown.length > 0) {
        console.warn(`[agent] crear_pedido con SKUs desconocidos: ${unknown.map((i) => i.sku_code).join(", ")}`);
        turns = [
          ...turns,
          assistantTurn,
          {
            role: "tool",
            results: [{
              id: orderCall.id,
              name: orderCall.name,
              result:
                `Pedido NO creado. Estos sku_code no existen en el catálogo: ${unknown.map((i) => `"${i.sku_code}" (${i.description})`).join(", ")}. ` +
                "Llamá consultar_stock para cada uno, usá el código exacto entre corchetes y volvé a llamar crear_pedido.",
            }],
          },
        ];
        continue;
      }

      // Sin stock suficiente no se crea el pedido aunque la IA lo intente: el asesor ve con el cliente
      // cómo completarlo.
      const short = args.items.filter((i) => catalog.get(i.sku_code.trim().toUpperCase())!.available < i.cantidad);
      if (short.length > 0) {
        const faltantes = short.map((i) => catalog.get(i.sku_code.trim().toUpperCase())!.description).join(", ");
        const resumen = args.items.map((i) => `${i.cantidad} x ${i.description}`).join(", ");
        console.warn(`[agent] conv. ${conversationId}: crear_pedido sin stock suficiente de ${faltantes}, se deriva`);
        return {
          type: "handoff",
          motivo: `falta de stock: ${faltantes}. Pedido NO creado. Ítems: ${resumen}`,
          mensaje: `Le informo que en este momento no contamos con stock suficiente de ${faltantes}. Lo comunico con un asesor, que lo ayudará a completar su pedido.`,
        };
      }

      const orderItems: OrderItem[] = args.items.map((i) => {
        const product = catalog.get(i.sku_code.trim().toUpperCase())!;
        return {
          skuCode:     product.skuCode,
          tangoId:     product.tangoId!,
          description: i.description,
          quantity:    i.cantidad,
        };
      });

      try {
        const orderResult = await withTimeout(
          createTangoOrder(chatwootContactId, orderItems, args.observaciones, args.shipping_address_code),
          30_000,
        );
        // Si Tango rechaza el pedido se deriva acá: no se deja a la IA decidir qué contestar,
        // porque puede responder que salió bien.
        if (!orderResult.success) {
          const resumen = orderItems.map((i) => `${i.quantity} x ${i.description}`).join(", ");
          console.error(`[agent] conv. ${conversationId}: crear_pedido falló: ${orderResult.error}`);
          return {
            type: "handoff",
            motivo: `Pedido NO creado en Tango (${orderResult.error}). Ítems: ${resumen}`,
            mensaje: "Tuvimos un inconveniente al cargar su pedido en el sistema. Lo comunico con un asesor para que lo ingrese y se lo confirme.",
          };
        }
        createdOrderId = String(orderResult.orderId);
        const responseText = `Pedido registrado exitosamente (ID: ${orderResult.orderId})`;

        turns = [
          ...turns,
          assistantTurn,
          { role: "tool", results: [{ id: orderCall.id, name: orderCall.name, result: responseText }] },
        ];
        continue;
      } catch (err) {
        console.error("[agent] error en crear_pedido:", err);
        return {
          type: "handoff",
          motivo: "error técnico al crear pedido en Tango",
          mensaje: "Tuvimos un inconveniente al registrar su pedido. Lo comunico con un asesor para confirmarlo.",
        };
      }
    }

    // Consultas de stock (pueden ser varias en paralelo)
    const stockCalls = calls.filter((c) => c.name === "consultar_stock");
    if (stockCalls.length > 0) {
      let results: { id: string; name: string; result: string }[];
      try {
        results = await Promise.all(
          stockCalls.map(async (c) => {
            const { query, cantidad } = c.args as { query: string; cantidad?: number };
            const found = await withTimeout(searchStock(query), 60_000);
            return { id: c.id, name: c.name, result: formatStockResults(query, found, cantidad) };
          }),
        );
      } catch (err) {
        console.error("[agent] error en consultar_stock:", err);
        return {
          type: "handoff",
          motivo: "error en validación de stock",
          mensaje: "Lo comunico con un asesor para que le confirme la disponibilidad de los productos.",
        };
      }

      turns = [...turns, assistantTurn, { role: "tool", results }];
      continue;
    }

    // Sin herramientas → respuesta de texto final.
    // La IA puede afirmar que registró un pedido sin haber llamado a crear_pedido. Ese texto no se manda:
    // si puede crear pedidos, se le avisa una vez para que lo cree; si insiste o no puede, se deriva.
    if (!createdOrderId && claimsOrderRegistered(modelStep.text)) {
      const claimed = modelStep.text.slice(0, 200);
      if (orderEnabled && !orderClaimCorrected) {
        orderClaimCorrected = true;
        console.warn(`[agent] conv. ${conversationId}: la IA (${modelStep.provider}) afirmó un pedido que no se creó, se le da una segunda oportunidad. Texto: ${claimed}`);
        turns = [...turns, assistantTurn, { role: "user", text: ORDER_CLAIM_CORRECTION }];
        continue;
      }
      console.warn(`[agent] conv. ${conversationId}: la IA (${modelStep.provider}) afirmó un pedido que no se creó, se deriva. Texto: ${claimed}`);
      return {
        type: "handoff",
        motivo: orderEnabled
          ? "La IA dijo que el pedido quedó registrado pero no se creó en Tango: cargarlo manualmente"
          : "Pedido tomado por chat: cargarlo manualmente",
        mensaje: "Muchas gracias. Ya tomé nota de su pedido. Lo comunico con un asesor para que lo cargue y se lo confirme.",
      };
    }
    return {
      type: "reply",
      content: modelStep.text || "Disculpe, no pude generar una respuesta. Lo comunico con un asesor.",
    };
  }

  return {
    type: "reply",
    content: "Disculpe, no pude procesar su consulta. Lo comunico con un asesor.",
  };
}
