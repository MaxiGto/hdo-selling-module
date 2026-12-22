import type { Request, Response } from "express";
import { generateReply } from "../agent/agentService.js";
import { isHandedOff, markHandedOff } from "../agent/handoffRepository.js";
import { sendMessage, openConversation } from "../chatwoot/chatwootClient.js";
import { resetNoResponseStreak, getCategoryByChatwootId, isOrderCreationEnabled, isRegisteredContact, wasUnregisteredTemplateSentToday, markUnregisteredTemplateSent, linkChatwootContact } from "../contacts/contactRepository.js";
import { normalizeArgentinePhone } from "../sync/tangoClient.js";
import { TEMPLATE_CLIENTE_NUEVO } from "../agent/templates.js";
import { logBotEvent } from "../metrics/botEventsRepository.js";

// Idempotencia básica: evita procesar el mismo message.id dos veces en el mismo proceso.
const processedMessageIds = new Set<number>();

// Adjuntos (file_type de Chatwoot) que el bot no puede interpretar y pasa a un asesor.
const HANDOFF_ATTACHMENTS: Record<string, { motivo: string; recibido: string } | undefined> = {
  image: { motivo: "el cliente envió una foto", recibido: "su imagen" },
  file:  { motivo: "el cliente envió un archivo", recibido: "su archivo" },
  audio: { motivo: "el cliente envió un audio", recibido: "su audio" },
};

// Webhook del Agent Bot de Chatwoot.
// ACK rápido (200) + procesamiento async, sin colas.
export function handleChatwootWebhook(req: Request, res: Response): void {
  res.sendStatus(200);
  void processEvent(req.body);
}

// Un cliente de Tango que escribe sin estar vinculado a su contacto de Chatwoot
// (nunca recibió una difusión) se vincula acá por código o celular.
async function tryLinkContact(
  chatwootContactId: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sender: any,
  conversationId: number,
): Promise<boolean> {
  const identifier = typeof sender?.identifier === "string" && sender.identifier ? sender.identifier : null;
  const phone = typeof sender?.phone_number === "string" ? normalizeArgentinePhone(sender.phone_number) : null;
  const result = await linkChatwootContact(chatwootContactId, identifier, phone);
  if (result.status === "linked") {
    const prev = result.previousId ? ` (antes ${result.previousId})` : "";
    console.log(`[bot] conv. ${conversationId} — contacto ${chatwootContactId} vinculado a ${result.tangoId}${prev}`);
    return true;
  }
  if (result.status === "ambiguous") {
    console.warn(`[bot] conv. ${conversationId} — celular ${phone} compartido por ${result.tangoIds.join(", ")}, no se vincula`);
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function processEvent(payload: any): Promise<void> {
  try {
    if (payload?.event !== "message_created") return;

    // Solo respondemos a mensajes entrantes del cliente.
    // Mensajes salientes: si los envía un asesor humano, marcar la conversación como derivada.
    const isIncoming =
      payload?.message_type === "incoming" || payload?.message_type === 0;
    if (!isIncoming) {
      const isOutgoing =
        payload?.message_type === "outgoing" || payload?.message_type === 1;
      if (isOutgoing) {
        const outgoingConvId: unknown = payload?.conversation?.id;
        if (typeof outgoingConvId === "number") {
          console.log(`[bot] mensaje outgoing en conv. ${outgoingConvId} — sender:`, JSON.stringify(payload?.sender));
          const senderType: unknown = payload?.sender?.type;
          // Las plantillas (difusiones) salen con el token de un usuario pero no son un asesor atendiendo.
          const isTemplate = Boolean(payload?.additional_attributes?.template_params);
          if (isTemplate) {
            console.log(`[bot] conv. ${outgoingConvId} — plantilla saliente, no se marca como derivada`);
          } else if (senderType === "user" || senderType === "agent") {
            if (!await isHandedOff(outgoingConvId)) {
              await markHandedOff(outgoingConvId, "asesor tomó la conversación");
              void logBotEvent("derivacion_asesor", {
                conversationId: outgoingConvId,
                chatwootContactId: payload?.conversation?.meta?.sender?.id ?? null,
                detail: typeof payload?.sender?.name === "string" ? payload.sender.name : null,
              });
              console.log(`[bot] conv. ${outgoingConvId} — asesor envió mensaje, marcando como derivada`);
            }
          }
        }
      }
      return;
    }

    const messageId: unknown = payload?.id;
    if (typeof messageId === "number") {
      if (processedMessageIds.has(messageId)) return;
      processedMessageIds.add(messageId);
    }

    const conversationId: unknown = payload?.conversation?.id;
    if (typeof conversationId !== "number") return;

    const content: string = String(payload?.content ?? "").trim();
    const attachmentTypes: string[] = Array.isArray(payload?.attachments)
      ? payload.attachments.map((a: { file_type?: unknown }) => String(a?.file_type ?? ""))
      : [];

    // Asegura que la conversación esté "open" para todos los mensajes entrantes
    openConversation(conversationId);

    // El cliente respondió → resetear streak de no-respuesta + identificar categoría
    const sender = payload?.conversation?.meta?.sender;
    const chatwootContactId = sender?.id;
    let clientCategory: string | null = null;
    let orderCreationEnabled = false;
    let registered = false;
    if (typeof chatwootContactId === "number") {
      registered = await isRegisteredContact(chatwootContactId)
        || await tryLinkContact(chatwootContactId, sender, conversationId);
      void resetNoResponseStreak(chatwootContactId);
      clientCategory = await getCategoryByChatwootId(chatwootContactId);
      orderCreationEnabled = isOrderCreationEnabled(chatwootContactId);
    }

    // Conversación derivada a un asesor → el bot no interviene más
    if (await isHandedOff(conversationId)) {
      console.log(`[bot] conv. ${conversationId} derivada a asesor, ignorando`);
      return;
    }

    // Foto, audio o archivo (Excel, PDF, etc.), con o sin texto: el bot no puede leerlo, lo toma un asesor.
    // Se marca antes de responder: varias fotos juntas llegan como mensajes separados y solo la
    // primera tiene que avisarle al cliente.
    const attachment = attachmentTypes.map((t) => HANDOFF_ATTACHMENTS[t]).find(Boolean);
    if (attachment) {
      const { motivo, recibido } = attachment;
      if (!await markHandedOff(conversationId, motivo)) return;
      void logBotEvent("derivacion_bot", {
        conversationId,
        chatwootContactId: typeof chatwootContactId === "number" ? chatwootContactId : null,
        detail: motivo,
      });
      console.log(`[bot] conv. ${conversationId} derivada: ${motivo}`);
      await sendMessage(
        conversationId,
        `Muchas gracias. Recibimos ${recibido} correctamente. Lo comunico con un asesor, que lo revisará y continuará con su atención.`,
      );
      return;
    }

    // Otros mensajes sin texto (video, ubicación, contacto, etc.)
    if (!content && attachmentTypes.length > 0) {
      await sendMessage(
        conversationId,
        "Le agradecemos su mensaje. Por este medio no me es posible ver ese tipo de contenido. ¿Podría indicarme su consulta o su pedido por escrito, por favor?",
      );
      return;
    }

    if (!content) return;

    // Cliente no registrado en la DB del bot (no está en Tango) → mensaje de alta, sin AI
    // Rate-limit: se envía como máximo 1 vez por día para no ser molesto.
    if (typeof chatwootContactId === "number") {
      if (!registered) {
        const alreadySentToday = await wasUnregisteredTemplateSentToday(chatwootContactId);
        void logBotEvent("no_registrado", {
          conversationId,
          chatwootContactId,
          detail: alreadySentToday ? "ignorado" : "template_enviado",
        });
        if (!alreadySentToday) {
          console.log(`[bot] conv. ${conversationId} — cliente no registrado (chatwootId=${chatwootContactId}), enviando template de alta`);
          await sendMessage(conversationId, TEMPLATE_CLIENTE_NUEVO);
          await markUnregisteredTemplateSent(chatwootContactId);
        } else {
          console.log(`[bot] conv. ${conversationId} — cliente no registrado (chatwootId=${chatwootContactId}), template ya enviado hoy, ignorando`);
        }
        return;
      }
    }

    const result = await generateReply(conversationId, content, clientCategory, chatwootContactId ?? null, orderCreationEnabled);

    // Mientras la IA pensaba, la conversación se pudo derivar (ej. "le paso el pedido" y enseguida una foto).
    if (result.type === "reply" && await isHandedOff(conversationId)) {
      console.log(`[bot] conv. ${conversationId} derivada mientras se generaba la respuesta, no se envía`);
      return;
    }

    if (result.type === "handoff") {
      await sendMessage(conversationId, result.mensaje);
      await markHandedOff(conversationId, result.motivo);
      void logBotEvent("derivacion_bot", {
        conversationId,
        chatwootContactId: typeof chatwootContactId === "number" ? chatwootContactId : null,
        detail: result.motivo,
      });
      console.log(`[bot] conv. ${conversationId} derivada: ${result.motivo}`);
    } else {
      await sendMessage(conversationId, result.content);
      console.log(`[bot] respondió a conv. ${conversationId}`);
    }
  } catch (err) {
    console.error("[bot] error procesando evento:", err);
    const convId: unknown = payload?.conversation?.id;
    const contactId: unknown = payload?.conversation?.meta?.sender?.id;
    void logBotEvent("error", {
      conversationId: typeof convId === "number" ? convId : null,
      chatwootContactId: typeof contactId === "number" ? contactId : null,
      detail: (err instanceof Error ? err.message : String(err)).slice(0, 500),
    });
  }
}
