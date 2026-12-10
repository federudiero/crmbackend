import test from "node:test";
import assert from "node:assert/strict";
import { filterChatbotWebhook } from "../lib/chatbotWebhookFilter.js";

function change(phoneId, messageId) {
  return {
    field: "messages",
    value: {
      metadata: { phone_number_id: phoneId },
      messages: [{ id: messageId }],
    },
  };
}

test("entrega al chatbot solamente los Phone Number ID permitidos", () => {
  const testing = change("1406585679206211", "testing-message");
  const commercial = change("987669861103912", "commercial-message");
  const body = { object: "whatsapp_business_account", entry: [{ id: "waba", changes: [testing, commercial] }] };

  const filtered = filterChatbotWebhook(body, "1406585679206211");

  assert.deepEqual(filtered.entry[0].changes, [testing]);
  assert.deepEqual(body.entry[0].changes, [testing, commercial]);
});

test("conserva otros números en el webhook original aunque no ejecuten el chatbot", () => {
  const commercial = change("987669861103912", "commercial-message");
  const body = { entry: [{ id: "waba", changes: [commercial] }] };

  const filtered = filterChatbotWebhook(body, "1406585679206211");

  assert.deepEqual(filtered.entry, []);
  assert.deepEqual(body.entry[0].changes, [commercial]);
});

test("sin allowlist el chatbot queda cerrado y el webhook original no se modifica", () => {
  const testing = change("1406585679206211", "testing-message");
  const body = { entry: [{ id: "waba", changes: [testing] }] };

  assert.deepEqual(filterChatbotWebhook(body, "").entry, []);
  assert.deepEqual(body.entry[0].changes, [testing]);
});

test("la allowlist admite varios IDs separados por coma sin coincidencias parciales", () => {
  const first = change("1406585679206211", "first");
  const second = change("123456789012345", "second");
  const partial = change("140658567920621", "partial");
  const body = { entry: [{ id: "waba", changes: [first, second, partial] }] };

  const filtered = filterChatbotWebhook(body, " 1406585679206211, 123456789012345 ");

  assert.deepEqual(filtered.entry[0].changes, [first, second]);
});
