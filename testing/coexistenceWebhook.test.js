import test from "node:test";
import assert from "node:assert/strict";
import { coexistenceWebhookInternals } from "../lib/coexistenceWebhook.js";

const { lifecycleDescriptor } = coexistenceWebhookInternals;

test("un webhook individual genera identidad idempotente sin contenido", () => {
  const change = { field: "messages", value: { metadata: { phone_number_id: "22222222" }, messages: [{ id: "wamid.IN", timestamp: "1795528800", text: { body: "contenido privado" } }] } };
  const first = lifecycleDescriptor({ id: "11111111", time: 1795528801 }, change);
  const retry = lifecycleDescriptor({ id: "11111111", time: 1795529999 }, change);
  assert.equal(first.eventId, retry.eventId);
  assert.equal(first.phoneId, "22222222");
  assert.equal(JSON.stringify(first).includes("contenido privado"), false);
});

test("ecos fuera de orden conservan identidades independientes por mensaje", () => {
  const newer = lifecycleDescriptor({ id: "11111111" }, { field: "smb_message_echoes", value: { metadata: { phone_number_id: "22222222" }, message_echoes: [{ id: "wamid.2", timestamp: "200" }] } });
  const older = lifecycleDescriptor({ id: "11111111" }, { field: "smb_message_echoes", value: { metadata: { phone_number_id: "22222222" }, message_echoes: [{ id: "wamid.1", timestamp: "100" }] } });
  assert.notEqual(newer.eventId, older.eventId);
  assert.equal(newer.field, "smb_message_echoes");
});

test("history solo conserva progreso y omite threads y mensajes", () => {
  const descriptor = lifecycleDescriptor({ id: "11111111" }, { field: "history", value: { metadata: { phone_number_id: "22222222" }, history: [{ metadata: { phase: 2, chunk_order: 4, progress: 100 }, threads: [{ messages: [{ text: { body: "privado" } }] }] }] } });
  assert.equal(descriptor.eventType, "history_sync_completed");
  assert.equal(descriptor.patch.sync.progress, 100);
  assert.equal(JSON.stringify(descriptor).includes("privado"), false);
  assert.equal(Object.hasOwn(descriptor.patch, "threads"), false);
});

test("PARTNER_REMOVED marca baja real sin eliminar la asociación", () => {
  const descriptor = lifecycleDescriptor({ id: "11111111", time: 1795528800 }, { field: "account_update", value: { event: "PARTNER_REMOVED", disconnection_info: { reason: "CUSTOMER_REQUEST", initiated_by: "CUSTOMER" } } });
  assert.equal(descriptor.patch.status, "disconnected");
  assert.equal(descriptor.patch.active, false);
  assert.equal(descriptor.wabaId, "11111111");
  assert.equal(Object.hasOwn(descriptor.patch, "ownerUid"), false);
});
