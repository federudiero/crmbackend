function allowedPhoneIds(rawValue) {
  return new Set(
    String(rawValue || "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
  );
}

export function filterChatbotWebhook(body, rawAllowedPhoneIds) {
  const allowed = allowedPhoneIds(rawAllowedPhoneIds);
  if (allowed.size === 0) return { ...body, entry: [] };

  const entries = (Array.isArray(body?.entry) ? body.entry : [])
    .map((entry) => ({
      ...entry,
      changes: (Array.isArray(entry?.changes) ? entry.changes : []).filter((change) =>
        allowed.has(String(change?.value?.metadata?.phone_number_id || "").trim())
      ),
    }))
    .filter((entry) => entry.changes.length > 0);

  return { ...body, entry: entries };
}

export const chatbotWebhookFilterInternals = Object.freeze({ allowedPhoneIds });
